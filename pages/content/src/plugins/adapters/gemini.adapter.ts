import { BaseAdapterPlugin } from './base.adapter';
import type { AdapterCapability, PluginContext, ChipAnchors, ComposerSnapshot, AttachmentAttachResult, AttachmentReadyOptions } from '../plugin-types';
import { adapterConfigManager, type AdapterConfig } from './defaultConfigs';
import { createLogger } from '@extension/shared/lib/logger';
import { inputChips } from '../../services/input-chips';
import {
  isGeminiEnterpriseChatPath,
  notifyGeminiSubmission,
} from '../../render_prescript/src/provenance/geminiTurnGate';
import {
  findGeminiCapsuleButtonInsertionPoint,
  findGeminiEnterpriseButtonInsertionPoint,
  findGeminiChatInputElement,
  findUsableGeminiSendControl,
  findVisibleGeminiStopControl,
  hasGeminiSendLikeControl,
  isGeminiCapsuleComposer,
  isGeminiControlDisabled,
  isGeminiElementVisible,
  isGeminiLexicalEditor,
  looksLikeGeminiSendControl,
  readEditableText,
  resolveActiveGeminiComposer,
  resolveGeminiComposerRoot,
  type GeminiComposerContext,
} from '../../render_prescript/src/provenance/geminiControls';
import {
  clearGeminiPendingWrite,
  computeCapsuleChipFlushReconcileTimeoutMs,
  trimEdgeNewlines,
  writeGeminiEditorText,
} from '../../render_prescript/src/provenance/geminiEditor';
import { isFirstTurnIdMigration, isSameConversationHref } from '../../render_prescript/src/provenance/conversationRoute';

/**
 * Gemini Adapter for Google Gemini (gemini.google.com)
 *
 * This adapter provides specialized functionality for interacting with Google Gemini's
 * chat interface, including text insertion, form submission, and file attachment capabilities.
 *
 * Migrated from the legacy adapter system to the new plugin architecture.
 * Maintains compatibility with existing functionality while integrating with Zustand stores.
 */

const logger = createLogger('GeminiAdapter');

/** Bound for waiting on Gemini to render/enable the send control after a chip flush. */
const SUBMIT_READY_TIMEOUT_MS = 4000;
/** Bound for waiting on Gemini's Stop control to clear when a tool finishes before streaming ends. */
const STOP_CLEAR_TIMEOUT_MS = 15000;
/** Re-evaluation cadence while waiting for the composer to settle. */
const SUBMIT_POLL_INTERVAL_MS = 120;

type GeminiComposerSnapshot = ComposerSnapshot;

export class GeminiAdapter extends BaseAdapterPlugin {
  readonly name = 'GeminiAdapter';
  readonly version = '2.0.0'; // Incremented for new architecture
  readonly hostnames = ['gemini.google.com'];
  readonly capabilities: AdapterCapability[] = [
    'text-insertion',
    'form-submission',
    'file-attachment',
    'dom-manipulation'
  ];

  // CSS selectors for Gemini's UI elements - loaded from configuration
  private config: AdapterConfig | null = null;
  private dropListenerInjected = false;

  // Legacy selectors as fallbacks (will be removed once config system is stable)
  private readonly fallbackSelectors = {
    CHAT_INPUT: 'div[data-test-id="prompt-input"][data-lexical-editor="true"], div.ql-editor.textarea.new-input-ui p, .ql-editor p, app-composer-input [contenteditable="true"][role="textbox"], app-composer-input [contenteditable="true"], div[contenteditable="true"]',
    SUBMIT_BUTTON: 'button.send-button, button.mat-mdc-icon-button.send-button, button[aria-label*="Send"], button[data-test-id="send-button"], button[data-testid="send-button"]',
    FILE_UPLOAD_BUTTON: 'button[aria-label="Add files"], button[aria-label*="attach"]',
    FILE_INPUT: 'input[type="file"]',
    MAIN_PANEL: '.chat-web, .main-content, .conversation-container',
    DROP_ZONE: 'div[xapfileselectordropzone], .text-input-field, .input-area, .ql-editor, .chat-input-container, app-composer, app-composer-input',
    FILE_PREVIEW: '.file-preview, .xap-filed-upload-preview, .attachment-preview',
    BUTTON_INSERTION_CONTAINER: '.leading-actions-wrapper, .input-area .actions, .chat-input-actions',
    FALLBACK_INSERTION: '.input-area, .chat-input-container, .conversation-input'
  };

  // URL patterns for navigation tracking
  private lastUrl: string = '';
  private urlCheckInterval: NodeJS.Timeout | null = null;

  // State management integration
  private mcpPopoverContainer: HTMLElement | null = null;
  private mutationObserver: MutationObserver | null = null;
  private popoverCheckInterval: NodeJS.Timeout | null = null;
  
  // Setup state tracking
  private storeEventListenersSetup: boolean = false;
  private domObserversSetup: boolean = false;
  private uiIntegrationSetup: boolean = false;
  
  // Instance tracking for debugging
  private static instanceCount = 0;
  // Scoped flush binding claimed synchronously by the single insertText() call triggered by
  // flushBeforeSubmit(), preventing concurrent insertText calls from hijacking async Lexical flushes.
  private pendingFlush: {
    token: number;
    targetInput: HTMLElement | null;
    href: string;
    callback: (snapshot: ComposerSnapshot | null) => void;
  } | null = null;
  private flushSequence = 0;
  private instanceId: number;
  
  // Styling state tracking
  private geminiStylesInjected: boolean = false;

  // Guards against overlapping submit attempts (auto-submit + chip interceptor) clicking twice.
  private submitInFlight: boolean = false;

  constructor() {
    super();
    GeminiAdapter.instanceCount++;
    this.instanceId = GeminiAdapter.instanceCount;
    logger.debug(`Instance #${this.instanceId} created. Total instances: ${GeminiAdapter.instanceCount}`);
  }

  async initialize(context: PluginContext): Promise<void> {
    // Guard against multiple initialization
    if (this.currentStatus === 'initializing' || this.currentStatus === 'active') {
      this.context?.logger.warn(`Gemini adapter instance #${this.instanceId} already initialized or active, skipping re-initialization`);
      return;
    }

    await super.initialize(context);
    this.context.logger.debug(`Initializing Gemini adapter instance #${this.instanceId}...`);

    // Initialize URL tracking
    this.lastUrl = window.location.href;
    this.setupUrlTracking();

    // Set up event listeners for the new architecture
    this.setupStoreEventListeners();

    // Initialize configuration
    await this.initializeConfig();

    // Listen for remote config updates
    this.setupConfigUpdateListener();
  }

  async activate(): Promise<void> {
    // Guard against multiple activation
    if (this.currentStatus === 'active') {
      this.context?.logger.warn(`Gemini adapter instance #${this.instanceId} already active, skipping re-activation`);
      return;
    }

    await super.activate();
    this.context.logger.debug(`Activating Gemini adapter instance #${this.instanceId}...`);

    // Inject Gemini-specific button styles
    this.injectGeminiButtonStyles();

    // Set up DOM observers and UI integration
    this.setupDOMObservers();
    this.setupUIIntegration();

    // Emit activation event for store synchronization
    this.context.eventBus.emit('adapter:activated', {
      pluginName: this.name,
      timestamp: Date.now()
    });
  }

  async deactivate(): Promise<void> {
    // Guard against double deactivation
    if (this.currentStatus === 'inactive' || this.currentStatus === 'disabled') {
      this.context?.logger.warn('Gemini adapter already inactive, skipping deactivation');
      return;
    }

    await super.deactivate();
    this.context.logger.debug('Deactivating Gemini adapter...');

    // Clean up UI integration
    this.cleanupUIIntegration();
    this.cleanupDOMObservers();
    inputChips.teardown();

    // Reset setup flags
    this.storeEventListenersSetup = false;
    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;

    // Emit deactivation event
    this.context.eventBus.emit('adapter:deactivated', {
      pluginName: this.name,
      timestamp: Date.now()
    });
  }

  async cleanup(): Promise<void> {
    await super.cleanup();
    this.context.logger.debug('Cleaning up Gemini adapter...');

    // Clear URL tracking interval
    if (this.urlCheckInterval) {
      clearInterval(this.urlCheckInterval);
      this.urlCheckInterval = null;
    }

    // Clear popover check interval
    if (this.popoverCheckInterval) {
      clearInterval(this.popoverCheckInterval);
      this.popoverCheckInterval = null;
    }

    // Final cleanup
    this.cleanupUIIntegration();
    this.cleanupDOMObservers();
    inputChips.teardown();

    // Remove injected Gemini styles
    const styleElement = document.getElementById('mcp-gemini-button-styles');
    if (styleElement) {
      styleElement.remove();
      this.geminiStylesInjected = false;
    }
    
    // Reset all setup flags
    this.storeEventListenersSetup = false;
    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;
    this.geminiStylesInjected = false;
  }

  /**
   * Insert text into the Gemini chat input field
   * Enhanced with better selector handling and event integration
   */
  async insertText(text: string, options?: { targetElement?: HTMLElement; source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown'; label?: string; chipKey?: string }): Promise<boolean> {
    if (inputChips.tryCapture(this, text, {
      targetElement: options?.targetElement,
      source: options?.source,
      label: options?.label,
      key: options?.chipKey,
    })) {
      this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'chip-capture' });
      return true;
    }

    this.context.logger.debug(`Attempting to insert text into Gemini chat input: ${text.substring(0, 50)}${text.length > 50 ? '...' : ''}`);

    const explicitTarget = options?.targetElement ?? null;
    // Match only the exact insertText(payload) call triggered by flushBeforeSubmit so concurrent
    // insertText calls cannot hijack or overwrite this submit's bound flush snapshot callback.
    const flushMode = !explicitTarget ? inputChips.getActiveFlushCallMode(this, text) : null;
    const activeFlush = flushMode !== null ? this.pendingFlush : null;

    const targetElement = explicitTarget ?? this.findChatInputElement();
    if (!explicitTarget && targetElement) {
      this.context.logger.debug('Found chat input for Gemini insert');
    }

    if (!targetElement) {
      this.context.logger.error('Could not find Gemini chat input element');
      this.emitExecutionFailed('insertText', 'Chat input element not found');
      return false;
    }

    try {
      const resolvedEditor = !explicitTarget
        ? ((targetElement.closest('.ql-editor, [data-lexical-editor="true"], [contenteditable="true"]') as HTMLElement | null) ?? targetElement)
        : targetElement;
      const isCapsuleChipFlush = flushMode !== null && isGeminiCapsuleComposer(resolvedEditor);

      if (activeFlush?.targetInput && resolvedEditor !== activeFlush.targetInput) {
        const msg = 'Aborted Gemini chip flush: target editor changed before write';
        if (isCapsuleChipFlush || isGeminiCapsuleComposer(activeFlush.targetInput)) {
          this.context.logger.error(`${msg} (flushMode=${flushMode})`);
        } else {
          this.context.logger.warn(msg);
        }
        this.emitExecutionFailed('insertText', 'Target editor changed before chip flush');
        return false;
      }

      const originHref = activeFlush?.href ?? (typeof window !== 'undefined' ? window.location.href : '');
      const lexicalReconcileTimeoutMs = isCapsuleChipFlush
        ? computeCapsuleChipFlushReconcileTimeoutMs(text)
        : undefined;
      const writeResult = await writeGeminiEditorText({
        targetElement,
        explicitTarget: Boolean(explicitTarget),
        text,
        originHref,
        isSameConversation: (from, to) => isSameConversationHref(from, to),
        lexicalReconcileTimeoutMs,
        confirmOnly: flushMode === 'confirm',
        collectFailureDiagnostics: isCapsuleChipFlush,
        onDiagnostic: (msg) => this.context.logger.debug(`[GeminiEditor] ${msg}`),
      });

      if (!writeResult.ok) {
        const reason = writeResult.reason || 'Gemini editor write verification failed';
        if (isCapsuleChipFlush) {
          const diag = writeResult.diagnostics;
          const summary = diag
            ? ` flushMode=${flushMode} elapsedMs=${diag.elapsedMs} timeoutMs=${diag.timeoutMs} defaultPrevented=${String(writeResult.defaultPrevented)} beforeLen=${diag.beforeLen} expectedLen=${diag.expectedLen} actualLen=${diag.actualLen} expectedLines=${diag.expectedLines} actualLines=${diag.actualLines} childCount=${diag.childCount} firstDiffOffset=${diag.firstDiffOffset} mismatchKind=${diag.mismatchKind}`
            : ` flushMode=${flushMode}`;
          this.context.logger.error(
            `Gemini capsule chip flush failed (${writeResult.method}): ${reason}${summary}`,
          );
        } else {
          this.context.logger.warn(`Gemini insertText failed (${writeResult.method}): ${reason}`);
        }
        this.emitExecutionFailed('insertText', reason);
        return false;
      }

      // Notify submitForm / AutomationService after our bound chip flush has reconciled in
      // the target editor so post-flush checks compare against the exact landed draft.
      if (activeFlush && this.pendingFlush?.token === activeFlush.token) {
        const snapshot = this.captureComposerSnapshot();
        if (
          !snapshot ||
          (activeFlush.targetInput && snapshot.input !== activeFlush.targetInput) ||
          !isSameConversationHref(activeFlush.href, snapshot.href)
        ) {
          const msg = 'Aborted Gemini chip flush snapshot: composer or conversation changed after write';
          if (isCapsuleChipFlush) {
            this.context.logger.error(`${msg} (flushMode=${flushMode})`);
          } else {
            this.context.logger.warn(msg);
          }
          this.emitExecutionFailed('insertText', 'Composer changed after chip flush');
          return false;
        }
        activeFlush.callback(snapshot);
      }

      // Emit success event to the new event system
      this.emitExecutionCompleted('insertText', { text }, {
        success: true,
        method: writeResult.method,
        originalLength: writeResult.originalValue.length,
        newLength: text.length,
        totalLength: writeResult.finalValue.length
      });

      this.context.logger.debug(`Text inserted successfully (${writeResult.method}). Original: ${writeResult.originalValue.length}, Added: ${text.length}, Total: ${writeResult.finalValue.length}`);
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error inserting text into Gemini chat input: ${errorMessage}`);
      this.emitExecutionFailed('insertText', errorMessage);
      return false;
    }
  }

  getChipAnchors(): ChipAnchors | null {
    const found = this.findChatInputElement();
    if (!found) return null;
    // Keep anchoring on the editor wrapper (legacy & Lexical) while resolving the visible editor.
    const input = ((found.closest('.ql-editor, [data-lexical-editor="true"]') as HTMLElement | null) ?? found);
    const container = this.resolveChipContainer(input);
    if (!container) return null;
    return { input, container, submitButtonSelector: this.getSelector('submitButton') };
  }

  /**
   * Chip-click interception: is this event target the active composer's real Send control?
   * The generic `submitButtonSelector` + container heuristic can miss Gemini's current control
   * when it is replaced, sits beside other icon buttons, or the click lands on a nested SVG.
   * Reuse the same compositor-scoped send recognition that submitForm relies on, and reject
   * Stop/Mic/Attach and any control belonging to a different composer.
   */
  matchesNativeSendControl(target: EventTarget | null): boolean {
    const element = target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
    if (!element) return false;

    const control = element.closest('button');
    if (!(control instanceof HTMLButtonElement)) return false;

    const composer = this.resolveComposerContext();
    if (!composer || !composer.root.contains(control)) return false;
    if (!this.looksLikeSendControl(control)) return false;
    return !this.isControlDisabled(control);
  }

  /** True while Gemini's active composer displays a visible Stop/Pause control. */
  isGenerating(): boolean {
    const composer = this.resolveComposerContext();
    if (!composer) return false;
    return this.findVisibleStopControl(composer.root) !== null;
  }

  /** Capture URL, connected editor node, and draft text for edit/navigation detection. */
  captureComposerSnapshot(): ComposerSnapshot | null {
    const composer = this.resolveComposerContext();
    if (!composer) return null;
    return {
      href: window.location.href,
      input: composer.input,
      draft: this.readDraft(composer.input),
    };
  }

  /**
   * Submit the current text in the Gemini chat input.
   *
   * Auto-submit runs right after a chip flush, while Gemini may still be re-rendering the
   * composer. So instead of trusting the first global selector match:
   *  - only search inside the composer that owns the visible editor;
   *  - re-evaluate for a few bounded seconds (late render / late enable);
   *  - click at most one visible, enabled send control and never a stop/mic/attach control;
   *  - abort if the URL, editor node or draft text changed while waiting, so a delayed submit
   *    cannot land in another conversation or send text the user edited.
   * There is deliberately no Enter-key fallback: it can double-send.
   */
  async submitForm(options?: {
    formElement?: HTMLFormElement;
    readinessTimeoutMs?: number;
    canProceed?: () => boolean;
    composerSnapshot?: ComposerSnapshot;
    onChipsFlushed?: (snapshot: ComposerSnapshot | null) => void;
    submissionKind?: 'user' | 'tool-result' | 'recovery';
  }): Promise<boolean> {
    if (this.submitInFlight) {
      this.context.logger.debug('Gemini submit already in flight; ignoring re-entrant call');
      return false;
    }
    this.submitInFlight = true;

    try {
      if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Original composer is unavailable');
      if (options?.composerSnapshot) {
        const preChange = this.getComposerChange(options.composerSnapshot);
        if (preChange) return this.abortSubmit(`Composer changed before submit (${preChange})`);
      }

      // Wait for an active Stop control to clear *before* flushing chips so a tool result that
      // finishes while Gemini is still closing its turn does not get expanded and abandoned.
      const preFlushComposer = this.resolveComposerContext();
      if (preFlushComposer && this.findVisibleStopControl(preFlushComposer.root)) {
        const preSnapshot: GeminiComposerSnapshot = options?.composerSnapshot ?? {
          href: window.location.href,
          input: preFlushComposer.input,
          draft: this.readDraft(preFlushComposer.input),
        };
        const stopWaitMs = options?.readinessTimeoutMs !== undefined
          ? Math.max(0, options.readinessTimeoutMs)
          : STOP_CLEAR_TIMEOUT_MS;
        const stopDeadline = Date.now() + stopWaitMs;
        while (true) {
          if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Original composer changed while waiting for Gemini to finish');
          const changed = this.getComposerChange(preSnapshot);
          if (changed) return this.abortSubmit(`Composer changed while waiting for Gemini to finish (${changed})`);
          const root = this.resolveComposerRoot(preSnapshot.input);
          if (!root.isConnected || !root.contains(preSnapshot.input)) {
            return this.abortSubmit('Composer wrapper was replaced while waiting for Gemini to finish');
          }
          if (!this.findVisibleStopControl(root)) break;
          const remaining = stopDeadline - Date.now();
          if (remaining <= 0) return this.abortSubmit('Gemini is generating (stop control present)');
          await new Promise(resolve => setTimeout(resolve, Math.min(SUBMIT_POLL_INTERVAL_MS, remaining)));
        }
      }

      if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Submit preempted before chip flush');
      if (options?.composerSnapshot) {
        const preFlushChange = this.getComposerChange(options.composerSnapshot);
        if (preFlushChange) return this.abortSubmit(`Composer changed before chip flush (${preFlushChange})`);
      }

      const flushTargetComposer = this.resolveComposerContext();
      const flushToken = ++this.flushSequence;
      let flushedSnapshot: GeminiComposerSnapshot | null = null;
      this.pendingFlush = {
        token: flushToken,
        targetInput: options?.composerSnapshot?.input ?? flushTargetComposer?.input ?? null,
        href: window.location.href,
        callback: (snap) => {
          flushedSnapshot = snap;
          options?.onChipsFlushed?.(snap);
        },
      };
      let flushed = false;
      try {
        flushed = await inputChips.flushBeforeSubmit(this);
      } finally {
        if (this.pendingFlush?.token === flushToken) {
          this.pendingFlush = null;
        }
      }
      if (!flushed) {
        // flushBeforeSubmit restores the chips on failure. Sending now could submit a partial draft.
        return this.abortSubmit('Chip flush failed');
      }

      this.context.logger.debug('Attempting to submit Gemini chat input');

      if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Original composer changed during chip flush');
      const composer = this.resolveComposerContext();
      if (!composer) return this.abortSubmit('Chat composer not found');
      if (options?.composerSnapshot) {
        if (!isSameConversationHref(options.composerSnapshot.href, window.location.href)) {
          return this.abortSubmit('Composer changed during chip flush (navigation)');
        }
        if (isFirstTurnIdMigration(options.composerSnapshot.href, window.location.href)) {
          options.composerSnapshot.href = window.location.href;
        }
        if (!options.composerSnapshot.input.isConnected) {
          return this.abortSubmit('Composer changed during chip flush (editor node replaced)');
        }
      }

      // Preserve the snapshot captured synchronously at chip flush (before the 300ms settle)
      // instead of re-reading the editor, so user edits during those 300ms abort instead of sending.
      const expectedSnapshot: GeminiComposerSnapshot = flushedSnapshot
        ?? options?.composerSnapshot
        ?? {
          href: window.location.href,
          input: composer.input,
          draft: this.readDraft(composer.input),
        };
      const postFlushChange = this.getComposerChange(expectedSnapshot);
      if (postFlushChange) {
        return this.abortSubmit(`Composer changed during chip flush (${postFlushChange})`);
      }

      const snapshot: GeminiComposerSnapshot = expectedSnapshot;
      const deadline = Date.now() + Math.max(0, options?.readinessTimeoutMs ?? SUBMIT_READY_TIMEOUT_MS);
      let sawStopControl = false;

      while (true) {
        if (options?.canProceed && !options.canProceed()) {
          return this.abortSubmit('Submit preempted while waiting to submit');
        }
        const changed = this.getComposerChange(snapshot);
        if (changed) return this.abortSubmit(`Composer changed while waiting to submit (${changed})`);

        // The wrapper can be replaced while the editor node survives (late render), and a late
        // send control can appear in a wider known wrapper. Re-anchor around the same editor.
        const root = this.resolveComposerRoot(snapshot.input);
        if (!root.isConnected || !root.contains(snapshot.input)) {
          return this.abortSubmit('Composer wrapper was replaced while waiting to submit');
        }

        if (this.findVisibleStopControl(root)) {
          sawStopControl = true;
        } else {
          sawStopControl = false;
          const submitButton = this.findUsableSendControl(root);
          if (submitButton) {
            // Re-check synchronously immediately before the single click.
            const lateChange = this.getComposerChange(snapshot);
            if (lateChange) return this.abortSubmit(`Composer changed before click (${lateChange})`);
            if (options?.canProceed && !options.canProceed()) return this.abortSubmit('Original composer changed before click');

            notifyGeminiSubmission(undefined, options?.submissionKind ?? 'user');
            clearGeminiPendingWrite(snapshot.input);
            submitButton.click();
            this.emitExecutionCompleted('submitForm', {
              formElement: options?.formElement?.tagName || 'unknown'
            }, {
              success: true,
              method: 'send-control.click',
              control: this.describeControl(submitButton)
            });

            this.context.logger.debug('Gemini send control clicked');
            return true;
          }
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(SUBMIT_POLL_INTERVAL_MS, remaining)));
      }

      return this.abortSubmit(
        sawStopControl ? 'Gemini is generating (stop control present)' : 'No usable Gemini send control found',
      );
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error submitting Gemini chat input: ${errorMessage}`);
      this.emitExecutionFailed('submitForm', errorMessage);
      return false;
    } finally {
      this.submitInFlight = false;
    }
  }

  /**
   * Resolve the first visible editor, preserving the configured selector priority and falling
   * back to the first connected match (late render / zero-size empty editor).
   */
  private findChatInputElement(): HTMLElement | null {
    return findGeminiChatInputElement(this.getSelector('chatInput'));
  }

  /**
   * Nearest known composer wrapper around the editor. Shares the exact composer resolution with
   * geminiTurnGate so adapter and turn gate always agree on Send/Stop scope.
   */
  private resolveComposerRoot(input: HTMLElement): Element {
    return resolveGeminiComposerRoot(input, this.getSelector('submitButton'));
  }

  /**
   * Resolve a vertical-stacking ancestor above `.text-input-field` for mounting `#mcp-input-chips-host`.
   * Prepending directly inside `.text-input-field` puts the chip host into Gemini's internal CSS Grid
   * or horizontal flex row, shifting `.ql-editor` sideways and crushing it when 3+ chips are added.
   */
  private resolveChipContainer(input: HTMLElement): HTMLElement | null {
    const composerRoot = this.resolveComposerRoot(input) as HTMLElement | null;
    if (!composerRoot) return null;

    const stopSelector = 'main, [role="main"], .chat-web, .main-content, .conversation-container, app-chat-page, app-chat-transcript';
    const isSafeVerticalContainer = (el: HTMLElement): boolean => {
      if (el.matches('.text-input-field')) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'block' || cs.display === 'flow-root') return true;
      if ((cs.display === 'flex' || cs.display === 'inline-flex') && cs.flexDirection === 'column') return true;
      return false;
    };

    let node: HTMLElement | null = composerRoot;
    for (
      let depth = 0;
      node && depth < 8 && node !== document.body && node !== document.documentElement && !node.matches(stopSelector);
      depth++, node = node.parentElement
    ) {
      if (isSafeVerticalContainer(node)) return node;
    }

    return composerRoot;
  }

  private resolveComposerContext(): GeminiComposerContext | null {
    return resolveActiveGeminiComposer({
      chatInputSelector: this.getSelector('chatInput'),
      extraSubmitSelector: this.getSelector('submitButton'),
    });
  }

  private readDraft(input: HTMLElement): string {
    return readEditableText(input);
  }

  private normalizeDraft(text: string, editor?: HTMLElement): string {
    if (editor && isGeminiLexicalEditor(editor)) {
      return trimEdgeNewlines(text);
    }
    return text.replace(/\s+/g, ' ').trim();
  }

  getComposerChange(snapshot: GeminiComposerSnapshot): string | null {
    if (window.location.href !== snapshot.href) {
      if (isFirstTurnIdMigration(snapshot.href, window.location.href)) {
        snapshot.href = window.location.href;
      } else {
        return 'navigation';
      }
    }
    if (!snapshot.input.isConnected) return 'editor node replaced';
    if (this.normalizeDraft(this.readDraft(snapshot.input), snapshot.input) !== this.normalizeDraft(snapshot.draft, snapshot.input)) {
      return 'draft text changed';
    }
    return null;
  }

  private isElementVisible(element: HTMLElement): boolean {
    return isGeminiElementVisible(element);
  }

  private isControlDisabled(button: HTMLButtonElement): boolean {
    return isGeminiControlDisabled(button);
  }

  private looksLikeSendControl(control: Element): boolean {
    return looksLikeGeminiSendControl(control, {
      extraSelector: this.getSelector('submitButton'),
      insideComposer: true,
    });
  }

  /** First usable send control in document order; hidden/disabled candidates are skipped. */
  private findUsableSendControl(root: Element): HTMLButtonElement | null {
    return findUsableGeminiSendControl(root, this.getSelector('submitButton'));
  }

  private findVisibleStopControl(root: Element): HTMLButtonElement | null {
    return findVisibleGeminiStopControl(root);
  }

  private hasSendLikeControl(root: Element): boolean {
    return hasGeminiSendLikeControl(root, this.getSelector('submitButton'));
  }

  private describeControl(control: HTMLButtonElement): string {
    const aria = control.getAttribute('aria-label');
    const testId = control.getAttribute('data-test-id') ?? control.getAttribute('data-testid');
    return [aria, testId, control.className]
      .filter(value => typeof value === 'string' && value.length > 0)
      .join(' | ') || 'send-control';
  }

  private abortSubmit(reason: string): false {
    this.context.logger.warn(`Gemini submit aborted: ${reason}`);
    this.emitExecutionFailed('submitForm', reason);
    return false;
  }

  /**
   * Attach a file to the Gemini chat input
   * Enhanced with better error handling and integration with new architecture
   */
  private countComposerAttachments(root: Element): number {
    const selectors = [
      '.file-preview',
      '.xap-filed-upload-preview',
      '.attachment-preview',
      'uploader-file-preview',
      'file-preview-container',
      '[data-test-id*="file-preview"]',
      '[data-testid*="file-preview"]',
      '[data-test-id*="attachment-preview"]',
      '[data-testid*="attachment-preview"]',
      '[data-test-id*="attachment-chip"]',
      '[data-testid*="attachment-chip"]',
      'img[src^="blob:"]',
      'img[src^="data:image/"]',
    ].join(', ');

    const rawMatches = Array.from(root.querySelectorAll<HTMLElement>(selectors)).filter(el => {
      if (!el.isConnected || el.hidden || el.closest('[hidden]')) return false;
      if (el.closest('#mcp-input-chips-host')) return false;
      if (el.matches('[data-mcp-extension-image="1"]') || el.closest('[data-mcp-extension-image="1"]')) return false;
      return true;
    });

    const matchSet = new Set<Element>(rawMatches);
    let count = 0;
    for (const el of rawMatches) {
      let parent: Element | null = el.parentElement;
      let nested = false;
      while (parent && parent !== root) {
        if (matchSet.has(parent)) {
          nested = true;
          break;
        }
        parent = parent.parentElement;
      }
      if (!nested) count++;
    }
    return count;
  }

  private getComposerAttachmentNames(root: Element): string[] {
    const selectors = [
      '.file-preview',
      '.xap-filed-upload-preview',
      '.attachment-preview',
      'uploader-file-preview',
      'file-preview-container',
      '[data-test-id*="file-preview"]',
      '[data-testid*="file-preview"]',
      '[data-test-id*="attachment-preview"]',
      '[data-testid*="attachment-preview"]',
      '[data-test-id*="attachment-chip"]',
      '[data-testid*="attachment-chip"]',
      'img[src^="blob:"]',
      'img[src^="data:image/"]',
    ].join(', ');
    const rawMatches = Array.from(root.querySelectorAll<HTMLElement>(selectors)).filter(el => {
      if (!el.isConnected || el.hidden || el.closest('[hidden]')) return false;
      if (el.closest('#mcp-input-chips-host')) return false;
      if (el.matches('[data-mcp-extension-image="1"]') || el.closest('[data-mcp-extension-image="1"]')) return false;
      return true;
    });
    const matchSet = new Set<Element>(rawMatches);
    const names: string[] = [];
    for (const el of rawMatches) {
      let parent: Element | null = el.parentElement;
      let nested = false;
      while (parent && parent !== root) {
        if (matchSet.has(parent)) {
          nested = true;
          break;
        }
        parent = parent.parentElement;
      }
      if (nested) continue;
      const candidate =
        el.getAttribute('data-file-name') ||
        el.getAttribute('data-filename') ||
        el.getAttribute('title') ||
        el.getAttribute('alt') ||
        el.getAttribute('aria-label') ||
        el.querySelector<HTMLImageElement>('img[alt]')?.getAttribute('alt') ||
        (el.textContent || '').trim();
      if (candidate && candidate.length <= 200) {
        names.push(candidate.trim());
      }
    }
    return names;
  }

  getAttachedFileNames(): string[] {
    const ctx = this.resolveComposerContext();
    if (!ctx) return [];
    return this.getComposerAttachmentNames(ctx.root);
  }

  private matchesAttachmentFileName(hostLabel: string, fileName: string): boolean {
    const h = hostLabel.trim().toLowerCase();
    const f = fileName.trim().toLowerCase();
    if (!h || !f) return false;
    if (h === f) return true;
    const escaped = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9._-])${escaped}(?:$|[^a-z0-9._-])`).test(h);
  }

  private countMatchingAttachmentNames(names: string[], fileName: string): number {
    let count = 0;
    for (const n of names) {
      if (this.matchesAttachmentFileName(n, fileName)) count++;
    }
    return count;
  }

  private hasComposerAttachmentLoading(root: Element): boolean {
    const loadingSelectors = [
      '[aria-busy="true"]',
      '[role="progressbar"]',
      'mat-progress-spinner',
      'mat-progress-bar',
      '.uploading',
      '.upload-progress',
      '.loading-spinner',
    ].join(', ');
    for (const el of root.querySelectorAll<HTMLElement>(loadingSelectors)) {
      if (!el.isConnected || el.hidden || el.closest('[hidden]')) continue;
      if (el.closest('#mcp-input-chips-host')) continue;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') continue;
      return true;
    }
    return false;
  }

  getAttachmentCount(): number {
    const ctx = this.resolveComposerContext();
    if (!ctx) return 0;
    return this.countComposerAttachments(ctx.root);
  }

  private async waitForHiddenInputReaction(
    root: Element,
    beforeCount: number,
    fileInput: HTMLInputElement,
    inputAssigned: boolean,
    signal?: AbortSignal,
    allowLoadingSignal = true,
    windowMs = 1500,
  ): Promise<boolean> {
    const check = () =>
      this.countComposerAttachments(root) > beforeCount ||
      (allowLoadingSignal && this.hasComposerAttachmentLoading(root)) ||
      (inputAssigned && (fileInput.files?.length ?? 0) === 0);
    if (check()) return true;
    const deadline = Date.now() + windowMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) return false;
      await new Promise(resolve => setTimeout(resolve, 30));
      if (check()) return true;
    }
    return check();
  }

  private clearHiddenFileInput(fileInput: HTMLInputElement): void {
    try {
      if (typeof DataTransfer === 'function') {
        fileInput.files = new DataTransfer().files;
      }
      fileInput.value = '';
    } catch {
      // Ignore read-only value errors
    }
  }

  private findScopedFileInput(root: Element, explicitInput?: HTMLInputElement): HTMLInputElement | null {
    if (explicitInput && !explicitInput.disabled) return explicitInput;
    const selector = this.getSelector('fileInput');
    const insideRoot = root.querySelector<HTMLInputElement>(selector);
    if (insideRoot && !insideRoot.disabled) return insideRoot;
    const wrapper = root.closest('input-area-v2, .input-area-container, .prompt-input-container, form, app-composer, app-chat-input-area');
    const insideWrapper = wrapper?.querySelector<HTMLInputElement>(selector) ?? null;
    return insideWrapper && !insideWrapper.disabled ? insideWrapper : null;
  }

  private async tryAttachViaHiddenFileInput(
    files: File[],
    root: Element,
    signal?: AbortSignal,
    explicitInput?: HTMLInputElement,
  ): Promise<number> {
    const fileInput = this.findScopedFileInput(root, explicitInput);
    if (!fileInput || typeof DataTransfer !== 'function') {
      return 0;
    }
    try {
      if (files.length === 1 || fileInput.multiple) {
        const beforeCount = this.countComposerAttachments(root);
        const hadLoadingBefore = this.hasComposerAttachmentLoading(root);
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(f);
        fileInput.files = dt.files;
        const inputAssigned = (fileInput.files?.length ?? 0) > 0;
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        const reacted = await this.waitForHiddenInputReaction(root, beforeCount, fileInput, inputAssigned, signal, !hadLoadingBefore);
        if (!reacted) {
          this.clearHiddenFileInput(fileInput);
          return 0;
        }
        return files.length;
      }
      let attached = 0;
      for (const f of files) {
        if (signal?.aborted) break;
        const beforeCount = this.countComposerAttachments(root);
        const hadLoadingBefore = this.hasComposerAttachmentLoading(root);
        const dt = new DataTransfer();
        dt.items.add(f);
        fileInput.files = dt.files;
        const inputAssigned = (fileInput.files?.length ?? 0) > 0;
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        const allowLoading = attached === 0 && !hadLoadingBefore;
        const reacted = await this.waitForHiddenInputReaction(root, beforeCount, fileInput, inputAssigned, signal, allowLoading);
        if (!reacted) {
          this.clearHiddenFileInput(fileInput);
          break;
        }
        attached++;
      }
      return attached;
    } catch {
      return 0;
    }
  }

  private async postDropWithAck(
    file: File,
    dropSelector: string | undefined,
    signal?: AbortSignal,
    timeoutMs = 5000,
  ): Promise<{ accepted: boolean; reason?: string }> {
    if (signal?.aborted) {
      return { accepted: false, reason: 'aborted' };
    }

    const injected = await this.injectFileDropListener();
    if (!injected) {
      return { accepted: false, reason: 'failed_to_inject_drop_listener' };
    }
    if (signal?.aborted) {
      return { accepted: false, reason: 'aborted' };
    }

    const buffer = await file.arrayBuffer();
    if (signal?.aborted) {
      return { accepted: false, reason: 'aborted' };
    }

    const requestId = `mcp-drop-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const expectedOrigin = window.location.origin;

    return new Promise(resolve => {
      let settled = false;
      const finish = (res: { accepted: boolean; reason?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        signal?.removeEventListener('abort', onAbort);
        resolve(res);
      };

      const onAbort = () => finish({ accepted: false, reason: 'aborted' });
      const onMessage = (event: MessageEvent) => {
        if (event.source !== window || event.origin !== expectedOrigin) return;
        const data = event.data;
        if (!data || data.type !== 'MCP_DROP_FILE_ACK' || data.requestId !== requestId) return;
        if (data.status === 'accepted') {
          finish({ accepted: true });
        } else {
          finish({ accepted: false, reason: typeof data.reason === 'string' ? data.reason : 'drop_rejected' });
        }
      };

      const timer = setTimeout(() => finish({ accepted: false, reason: 'drop_ack_timeout' }), timeoutMs);
      window.addEventListener('message', onMessage);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        window.postMessage(
          {
            type: 'MCP_DROP_FILE',
            requestId,
            fileName: file.name,
            fileType: file.type,
            lastModified: file.lastModified,
            fileBuffer: buffer,
            dropSelector,
          },
          expectedOrigin,
          [buffer],
        );
      } catch (error) {
        finish({ accepted: false, reason: error instanceof Error ? error.message : String(error) });
      }
    });
  }

  private tryAttachViaControlledPaste(file: File, input: HTMLElement, root: Element): boolean {
    if (typeof DataTransfer !== 'function' || typeof ClipboardEvent !== 'function') {
      return false;
    }
    try {
      const beforeCount = this.countComposerAttachments(root);
      const dt = new DataTransfer();
      dt.items.add(file);
      const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      if (!pasteEvent.clipboardData) {
        Object.defineProperty(pasteEvent, 'clipboardData', { value: dt, configurable: true });
      }
      input.dispatchEvent(pasteEvent);
      return pasteEvent.defaultPrevented || this.countComposerAttachments(root) > beforeCount;
    } catch {
      return false;
    }
  }

  async attachFiles(
    files: File[],
    options?: { baselineCount?: number; signal?: AbortSignal; inputElement?: HTMLInputElement },
  ): Promise<AttachmentAttachResult> {
    if (options?.signal?.aborted) {
      return { success: false, baselineCount: options.baselineCount ?? 0, attachedCount: 0, error: 'aborted' };
    }
    if (!Array.isArray(files) || files.length === 0) {
      return { success: false, baselineCount: options?.baselineCount ?? 0, attachedCount: 0, error: 'No files provided' };
    }

    const ctx = this.resolveComposerContext();
    if (!ctx) {
      return {
        success: false,
        baselineCount: options?.baselineCount ?? 0,
        attachedCount: 0,
        error: 'Active Gemini composer not found',
      };
    }

    const baselineCount = options?.baselineCount ?? this.countComposerAttachments(ctx.root);
    let attachedCount = 0;

    const dropTargetEl =
      ctx.root.querySelector<HTMLElement>('div[xapfileselectordropzone]') ??
      (isGeminiLexicalEditor(ctx.input)
        ? ctx.input
        : ctx.root.querySelector<HTMLElement>('.text-input-field, .ql-editor') ?? ctx.input);

    for (const file of files) {
      if (!file || file.size === 0) {
        return { success: false, baselineCount, attachedCount, error: 'Invalid file: file is empty or null' };
      }
    }

    const hadLoadingBeforeBatch = this.hasComposerAttachmentLoading(ctx.root);
    const baselineNames = this.getComposerAttachmentNames(ctx.root);
    const attachedInCallNameCounts = new Map<string, number>();
    const hiddenAttached = await this.tryAttachViaHiddenFileInput(files, ctx.root, options?.signal, options?.inputElement);
    for (let i = 0; i < hiddenAttached; i++) {
      const f = files[i];
      attachedCount++;
      const key = f.name.trim().toLowerCase();
      attachedInCallNameCounts.set(key, (attachedInCallNameCounts.get(key) ?? 0) + 1);
      this.emitExecutionCompleted(
        'attachFile',
        { fileName: f.name, fileType: f.type, fileSize: f.size },
        { success: true, attachedCount },
      );
    }

    for (const file of files.slice(hiddenAttached)) {
      if (options?.signal?.aborted) {
        return { success: false, baselineCount, attachedCount, error: 'aborted' };
      }

      let ok = false;
      let lastReason = 'hidden_input_unresponsive';

      // Final race guard: only treat loading as landed for the first file when no spinner pre-existed;
      // for name matching, require a strict increase over pre-call baseline + files already counted in this call.
      const countIncreased = this.countComposerAttachments(ctx.root) > baselineCount + attachedCount;
      const freshFirstLoading = attachedCount === 0 && !hadLoadingBeforeBatch && this.hasComposerAttachmentLoading(ctx.root);
      const lowerName = file.name.trim().toLowerCase();
      const baselineNameCount = this.countMatchingAttachmentNames(baselineNames, file.name);
      const countedInCall = attachedInCallNameCounts.get(lowerName) ?? 0;
      const newlyNamed =
        this.countMatchingAttachmentNames(this.getComposerAttachmentNames(ctx.root), file.name) >
        baselineNameCount + countedInCall;
      if (countIncreased || freshFirstLoading || newlyNamed) {
        ok = true;
      }

      if (!ok) {
        const dropToken = `mcp-dz-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        dropTargetEl.setAttribute('data-mcp-drop-target', dropToken);
        const scopedDropSelector = `[data-mcp-drop-target="${dropToken}"]`;
        try {
          const dropRes = await this.postDropWithAck(file, scopedDropSelector, options?.signal);
          ok = dropRes.accepted;
          if (!ok && dropRes.reason) lastReason = dropRes.reason;
        } finally {
          dropTargetEl.removeAttribute('data-mcp-drop-target');
        }
      }

      if (!ok && !options?.signal?.aborted) {
        ok = this.tryAttachViaControlledPaste(file, ctx.input, ctx.root);
        if (!ok) lastReason = `${lastReason}; paste_unhandled`;
      }

      if (!ok) {
        this.emitExecutionFailed('attachFile', `Failed to attach ${file.name}: ${lastReason}`);
        return { success: false, baselineCount, attachedCount, error: lastReason };
      }

      attachedCount++;
      attachedInCallNameCounts.set(lowerName, (attachedInCallNameCounts.get(lowerName) ?? 0) + 1);
      this.emitExecutionCompleted(
        'attachFile',
        { fileName: file.name, fileType: file.type, fileSize: file.size },
        { success: true, attachedCount },
      );
    }

    return { success: true, baselineCount, attachedCount };
  }

  async waitForAttachmentsReady(options: AttachmentReadyOptions): Promise<boolean> {
    const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 15000, 100), 30000);
    const targetCount = options.baselineCount + options.expectedAddedCount;
    const signal = options.signal;
    const startHref = window.location.href;

    const isReady = (): boolean => {
      if (signal?.aborted) return false;
      if (window.location.href !== startHref && !isFirstTurnIdMigration(startHref, window.location.href)) {
        return false;
      }
      const ctx = this.resolveComposerContext();
      if (!ctx) return false;
      if (this.countComposerAttachments(ctx.root) < targetCount) return false;
      if (this.hasComposerAttachmentLoading(ctx.root)) return false;
      const sendControl = this.findUsableSendControl(ctx.root);
      if (!sendControl || this.isControlDisabled(sendControl)) return false;
      return true;
    };

    if (signal?.aborted) return false;
    if (isReady()) return true;

    return new Promise<boolean>(resolve => {
      let settled = false;
      let observer: MutationObserver | null = null;

      const finish = (result: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        clearInterval(intervalId);
        observer?.disconnect();
        signal?.removeEventListener('abort', onAbort);
        resolve(result);
      };

      const check = () => {
        if (signal?.aborted) {
          finish(false);
          return;
        }
        if (window.location.href !== startHref && !isFirstTurnIdMigration(startHref, window.location.href)) {
          finish(false);
          return;
        }
        if (isReady()) finish(true);
      };

      const onAbort = () => finish(false);
      const timeoutId = setTimeout(() => finish(false), timeoutMs);
      const intervalId = setInterval(check, 100);
      signal?.addEventListener('abort', onAbort, { once: true });

      const ctx = this.resolveComposerContext();
      if (ctx?.root && typeof MutationObserver === 'function') {
        observer = new MutationObserver(check);
        observer.observe(ctx.root, { childList: true, subtree: true, attributes: true });
      }
    });
  }

  async attachFile(file: File, options?: { inputElement?: HTMLInputElement }): Promise<boolean> {
    this.context.logger.debug(`Attempting to attach file: ${file.name} (${file.size} bytes, ${file.type})`);
    if (!file || file.size === 0) {
      this.emitExecutionFailed('attachFile', 'Invalid file: file is empty or null');
      return false;
    }
    if (!this.supportsFileUpload()) {
      this.emitExecutionFailed('attachFile', 'File upload not supported on current page');
      return false;
    }
    const res = await this.attachFiles([file], { inputElement: options?.inputElement });
    return res.success;
  }

  /**
   * Check if the current page/URL is supported by this adapter
   * Enhanced with better pattern matching and logging
   */
  isSupported(): boolean | Promise<boolean> {
    const currentHost = window.location.hostname;
    const currentUrl = window.location.href;

    this.context.logger.debug(`Checking if Gemini adapter supports: ${currentUrl}`);

    // Check hostname first
    const isGeminiHost = this.hostnames.some(hostname => {
      if (typeof hostname === 'string') {
        return currentHost.includes(hostname);
      }
      // hostname is RegExp if it's not a string
      return (hostname as RegExp).test(currentHost);
    });

    if (!isGeminiHost) {
      this.context.logger.debug(`Host ${currentHost} not supported by Gemini adapter`);
      return false;
    }

    if (currentHost.toLowerCase() === 'enterprise.gemini.google.com') {
      const pathname = window.location.pathname;
      const isSupported =
        /^https:\/\/enterprise\.gemini\.google\.com(?:\/|\?|#|$)/i.test(currentUrl) &&
        (pathname === '/' || isGeminiEnterpriseChatPath(pathname));
      if (isSupported) {
        this.context.logger.debug(`Gemini adapter supports current page: ${currentUrl}`);
      } else {
        this.context.logger.debug(`URL pattern not supported: ${currentUrl}`);
      }
      return isSupported;
    }

    // Check if we're on a supported Gemini page (not just the homepage)
    const supportedPatterns = [
      /^https:\/\/gemini\.google\.com\/u\/\d+\/app\/.*/,  // User-specific app pages
      /^https:\/\/gemini\.google\.com\/.*/,          // General app pages
      /^https:\/\/gemini\.google\.com\/chat\/.*/,         // Chat pages
      /^https:\/\/gemini\.google\.com\/u\/\d+\/chat\/.*/  // User-specific chat pages
    ];

    const isSupported = supportedPatterns.some(pattern => pattern.test(currentUrl));

    if (isSupported) {
      this.context.logger.debug(`Gemini adapter supports current page: ${currentUrl}`);
    } else {
      this.context.logger.debug(`URL pattern not supported: ${currentUrl}`);
    }

    return isSupported;
  }

  /**
   * Check if file upload is supported on the current page
   * Enhanced with multiple selector checking and better detection
   */
  supportsFileUpload(): boolean {
    this.context.logger.debug('Checking file upload support for Gemini');

    // Check for drop zones
    const dropZoneSelectors = this.getSelector('dropZone').split(', ');
    for (const selector of dropZoneSelectors) {
      const dropZone = document.querySelector(selector.trim());
      if (dropZone) {
        this.context.logger.debug(`Found drop zone with selector: ${selector.trim()}`);
        return true;
      }
    }

    // Check for file upload buttons
    const uploadButtonSelectors = this.getSelector('fileUploadButton').split(', ');
    for (const selector of uploadButtonSelectors) {
      const uploadButton = document.querySelector(selector.trim());
      if (uploadButton) {
        this.context.logger.debug(`Found upload button with selector: ${selector.trim()}`);
        return true;
      }
    }

    // Check for file input elements
    const fileInput = document.querySelector(this.getSelector('fileInput'));
    if (fileInput) {
      this.context.logger.debug('Found file input element');
      return true;
    }

    this.context.logger.debug('No file upload support detected');
    return false;
  }

  // Private helper methods

  /**
   * Get Gemini-specific button styles that match the toolbox drawer items
   * Based on the Material Design Components used in Gemini's interface
   */
  private getGeminiButtonStyles(): string {
    return `
      /* Gemini MCP Button Styles - Matching toolbox-drawer-item style */
      .mcp-gemini-button-base {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        position: relative;
        box-sizing: border-box;
        min-width: 40px;
        height: 40px;
        padding: 8px 12px;
        margin: 0 2px;
        border: none;
        border-radius: 20px;
        background: transparent;
        color: #3c4043;
        font-family: 'Google Sans', Roboto, Arial, sans-serif;
        font-size: 14px;
        font-weight: 500;
        line-height: 20px;
        text-decoration: none;
        cursor: pointer;
        transition: all 0.2s cubic-bezier(0.2, 0.0, 0.2, 1);
        overflow: hidden;
        user-select: none;
        -webkit-tap-highlight-color: transparent;
        outline: none;
        /* Match toolbox drawer item appearance */
        letter-spacing: 0.0178571429em;
      }

      /* Hover state - matches Material Design ripple */
      .mcp-gemini-button-base:hover {
        background-color: rgba(60, 64, 67, 0.04);
      }

      /* Active/pressed state */
      .mcp-gemini-button-base:active {
        background-color: rgba(60, 64, 67, 0.08);
        transform: scale(0.98);
      }

      /* Focus state for accessibility */
      .mcp-gemini-button-base:focus-visible {
        outline: 2px solid #1a73e8;
        outline-offset: 2px;
      }

      /* Active toggle state - matches Gemini's toolbox drawer pressed state */
      .mcp-gemini-button-base.mcp-button-active {
        background-color: rgba(138, 180, 248, 0.2);
        color: #1557c0;
      }

      .mcp-gemini-button-base.mcp-button-active:hover {
        background-color: rgba(138, 180, 248, 0.24);
      }

      /* Button content container */
      .mcp-gemini-button-content {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 6px;
        position: relative;
        z-index: 1;
      }

      /* Text styling to match GDS label */
      .mcp-gemini-button-text {
        font-size: 14px;
        font-weight: 500;
        line-height: 20px;
        letter-spacing: 0.0178571429em;
        white-space: nowrap;
      }

      /* Material ripple effect overlay */
      .mcp-gemini-button-base::before {
        content: '';
        position: absolute;
        top: 0;
        left: 0;
        right: 0;
        bottom: 0;
        background: currentColor;
        opacity: 0;
        border-radius: inherit;
        transition: opacity 0.15s cubic-bezier(0.2, 0.0, 0.2, 1);
        pointer-events: none;
      }

      .mcp-gemini-button-base:hover::before {
        opacity: 0.04;
      }

      .mcp-gemini-button-base:active::before {
        opacity: 0.08;
      }

      /* Icon styling matching Google Material Symbols */
      .mcp-gemini-button-base .mcp-button-icon {
        width: 20px;
        height: 20px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        font-size: 20px;
        line-height: 1;
        font-family: 'Material Symbols Outlined', 'Google Material Icons';
      }

      /* Dark mode support */
      @media (prefers-color-scheme: dark) {
        .mcp-gemini-button-base {
          color: #e8eaed;
        }

        .mcp-gemini-button-base:hover {
          background-color: rgba(232, 234, 237, 0.04);
        }

        .mcp-gemini-button-base:active {
          background-color: rgba(232, 234, 237, 0.08);
        }

        .mcp-gemini-button-base.mcp-button-active {
          background-color: rgba(138, 180, 248, 0.12);
          color: #8ab4f8;
        }

        .mcp-gemini-button-base.mcp-button-active:hover {
          background-color: rgba(138, 180, 248, 0.16);
        }
      }

      /* High contrast mode support */
      @media (prefers-contrast: high) {
        .mcp-gemini-button-base {
          border: 1px solid currentColor;
        }

        .mcp-gemini-button-base:focus-visible {
          outline-width: 3px;
        }
      }

      /* Reduced motion support */
      @media (prefers-reduced-motion: reduce) {
        .mcp-gemini-button-base {
          transition: none;
        }

        .mcp-gemini-button-base:active {
          transform: none;
        }

        .mcp-gemini-button-base::before {
          transition: none;
        }
      }

      /* Integration with Gemini's toolbox drawer layout */
      .leading-actions-wrapper .mcp-gemini-button-base,
      .input-area .mcp-gemini-button-base,
      .chat-input-actions .mcp-gemini-button-base {
        margin: 0 2px;
      }

      /* Ensure proper stacking with Gemini's UI elements */
      .mcp-gemini-button-base {
        position: relative;
        z-index: 1;
      }

      /* Compact 32px pill integration for Gemini's rolled-out single-row capsule composer */
      #mcp-popover-container[data-mcp-gemini-capsule="true"] {
        display: inline-flex;
        align-items: center;
        flex-shrink: 0;
        margin: 0 2px 0 4px;
      }

      #mcp-popover-container[data-mcp-gemini-capsule="true"] .mcp-gemini-button-base {
        min-width: 32px;
        height: 32px;
        padding: 0 10px;
        margin: 0;
        border-radius: 16px;
        font-size: 13px;
        line-height: 18px;
      }

      #mcp-popover-container[data-mcp-gemini-capsule="true"] .mcp-gemini-button-text {
        font-size: 13px;
        line-height: 18px;
      }

      #mcp-popover-container[data-mcp-gemini-capsule="true"] .mcp-button-icon {
        width: 18px;
        height: 18px;
        font-size: 18px;
      }

      /* Keep pending chips clear of the single-row capsule border and message action bar */
      form:has([data-lexical-editor="true"]) > #mcp-input-chips-host {
        margin-bottom: 6px;
        position: relative;
        z-index: 2;
      }

      /* Match the exact styling of toolbox drawer items when in sidebar */
      .toolbox-drawer-item-button .mcp-gemini-button-base,
      .mcp-gemini-button-base.toolbox-style {
        width: 100%;
        height: 48px;
        padding: 12px 16px;
        margin: 0;
        border-radius: 0;
        justify-content: flex-start;
        gap: 12px;
        font-size: 14px;
        line-height: 20px;
      }

      .toolbox-drawer-item-button .mcp-gemini-button-base .mcp-button-icon,
      .mcp-gemini-button-base.toolbox-style .mcp-button-icon {
        width: 24px;
        height: 24px;
        font-size: 24px;
        margin-right: 12px;
      }

      .toolbox-drawer-item-button .mcp-gemini-button-base .mcp-gemini-button-text,
      .mcp-gemini-button-base.toolbox-style .mcp-gemini-button-text {
        text-align: left;
        flex: 1;
      }
    `;
  }

  /**
   * Inject Gemini-specific button styles into the page
   */
  private injectGeminiButtonStyles(): void {
    if (this.geminiStylesInjected) {
      this.context.logger.debug('Gemini button styles already injected, skipping');
      return;
    }

    try {
      const styleId = 'mcp-gemini-button-styles';
      const existingStyles = document.getElementById(styleId);
      if (existingStyles) {
        existingStyles.remove();
      }

      const styleElement = document.createElement('style');
      styleElement.id = styleId;
      styleElement.textContent = this.getGeminiButtonStyles();
      document.head.appendChild(styleElement);

      this.geminiStylesInjected = true;
      this.context.logger.debug('Gemini button styles injected successfully');
    } catch (error) {
      this.context.logger.error('Failed to inject Gemini button styles:', error);
    }
  }

  private setupUrlTracking(): void {
    if (!this.urlCheckInterval) {
      this.urlCheckInterval = setInterval(() => {
        const currentUrl = window.location.href;
        if (currentUrl !== this.lastUrl) {
          this.context.logger.debug(`URL changed from ${this.lastUrl} to ${currentUrl}`);

          // Emit page changed event
          if (this.onPageChanged) {
            this.onPageChanged(currentUrl, this.lastUrl);
          }

          this.lastUrl = currentUrl;
        }
      }, 1000); // Check every second
    }
  }

  // New architecture integration methods

  private setupStoreEventListeners(): void {
    if (this.storeEventListenersSetup) {
      this.context.logger.warn(`Store event listeners already set up for instance #${this.instanceId}, skipping`);
      return;
    }

    this.context.logger.debug(`Setting up store event listeners for Gemini adapter instance #${this.instanceId}`);

    // Listen for tool execution events from the store
    this.context.eventBus.on('tool:execution-completed', (data) => {
      this.context.logger.debug('Tool execution completed:', data);
      // Handle auto-actions based on store state
      this.handleToolExecutionCompleted(data);
    });

    // Listen for UI state changes
    this.context.eventBus.on('ui:sidebar-toggle', (data) => {
      this.context.logger.debug('Sidebar toggled:', data);
    });

    this.storeEventListenersSetup = true;
  }

  private setupDOMObservers(): void {
    if (this.domObserversSetup) {
      this.context.logger.warn(`DOM observers already set up for instance #${this.instanceId}, skipping`);
      return;
    }

    this.context.logger.debug(`Setting up DOM observers for Gemini adapter instance #${this.instanceId}`);

    // Set up mutation observer to detect page changes and re-inject UI if needed
    this.mutationObserver = new MutationObserver((mutations) => {
      let shouldReinject = false;

      mutations.forEach((mutation) => {
        if (mutation.type === 'childList') {
          // Check if our MCP popover was removed
          if (!document.getElementById('mcp-popover-container')) {
            shouldReinject = true;
          }
        }
      });

      if (shouldReinject) {
        // Only attempt re-injection if we can find an insertion point
        const insertionPoint = this.findButtonInsertionPoint();
        if (insertionPoint) {
          this.context.logger.debug('MCP popover removed, attempting to re-inject');
          this.setupUIIntegration();
        }
      }
    });

    // Start observing
    this.mutationObserver.observe(document.body, {
      childList: true,
      subtree: true
    });
    
    this.domObserversSetup = true;
  }

  private setupUIIntegration(): void {
    // Allow multiple calls for UI integration (for re-injection after page changes)
    // but log it for debugging
    if (this.uiIntegrationSetup) {
      this.context.logger.debug(`UI integration already set up for instance #${this.instanceId}, re-injecting for page changes`);
    } else {
      this.context.logger.debug(`Setting up UI integration for Gemini adapter instance #${this.instanceId}`);
      this.uiIntegrationSetup = true;
    }

    // Wait for page to be ready, then inject MCP popover
    this.waitForPageReady().then(() => {
      this.injectMCPPopoverWithRetry();
    }).catch((error) => {
      this.context.logger.error('Failed to wait for page ready for MCP popover injection:', error);
      // Don't set up periodic check if we can't find insertion point
      return;
    });

    // Set up periodic check to ensure popover stays injected
    // this.setupPeriodicPopoverCheck();
  }

  private async waitForPageReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      let attempts = 0;
      const maxAttempts = 15;
      
      const checkReady = () => {
        attempts++;
        
        // Check if the page has the necessary elements
        const insertionPoint = this.findButtonInsertionPoint();
        if (insertionPoint) {
          this.context.logger.debug(`Page ready for MCP popover injection (attempt ${attempts}/${maxAttempts})`);
          resolve();
        } else if (attempts >= maxAttempts) {
          this.context.logger.warn(`Failed to find button insertion point after ${maxAttempts} attempts, giving up`);
          reject(new Error(`Could not find insertion point after ${maxAttempts} attempts`));
        } else {
          // Retry after a short delay
          this.context.logger.debug(`Button insertion point not found, retrying... (attempt ${attempts}/${maxAttempts})`);
          setTimeout(checkReady, 500);
        }
      };

      // Start checking immediately, but with a small initial delay
      setTimeout(checkReady, 100);
    });
  }

  private injectMCPPopoverWithRetry(maxRetries: number = 5): void {
    const attemptInjection = (attempt: number) => {
      this.context.logger.debug(`Attempting MCP popover injection (attempt ${attempt}/${maxRetries})`);

      // Check if popover already exists
      if (document.getElementById('mcp-popover-container')) {
        this.context.logger.debug('MCP popover already exists');
        return;
      }

      // Find insertion point
      const insertionPoint = this.findButtonInsertionPoint();
      if (insertionPoint) {
        this.injectMCPPopover(insertionPoint);
      } else if (attempt < maxRetries) {
        // Retry after delay
        this.context.logger.debug(`Insertion point not found, retrying in 1 second (attempt ${attempt}/${maxRetries})`);
        setTimeout(() => attemptInjection(attempt + 1), 1000);
      } else {
        this.context.logger.warn('Failed to inject MCP popover after maximum retries');
      }
    };

    attemptInjection(1);
  }

  private setupPeriodicPopoverCheck(): void {
    // Check every 5 seconds if the popover is still there
    if (!this.popoverCheckInterval) {
      this.popoverCheckInterval = setInterval(() => {
        if (!document.getElementById('mcp-popover-container')) {
          // Only attempt re-injection if we can find an insertion point
          const insertionPoint = this.findButtonInsertionPoint();
          if (insertionPoint) {
            this.context.logger.debug('MCP popover missing, attempting to re-inject');
            this.injectMCPPopoverWithRetry(3); // Fewer retries for periodic checks
          }
        }
      }, 5000);
    }
  }

  private cleanupDOMObservers(): void {
    this.context.logger.debug('Cleaning up DOM observers for Gemini adapter');

    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
  }

  private cleanupUIIntegration(): void {
    this.context.logger.debug('Cleaning up UI integration for Gemini adapter');

    // Remove MCP popover if it exists
    const popoverContainer = document.getElementById('mcp-popover-container');
    if (popoverContainer) {
      popoverContainer.remove();
    }

    this.mcpPopoverContainer = null;
  }

  private handleToolExecutionCompleted(data: any): void {
    this.context.logger.debug('Handling tool execution completion in Gemini adapter:', data);

    // Use the base class method to check if we should handle events
    if (!this.shouldHandleEvents()) {
      this.context.logger.debug('Gemini adapter should not handle events, ignoring tool execution event');
      return;
    }

    // Get current UI state from stores to determine auto-actions
    const uiState = this.context.stores.ui;
    if (uiState && data.execution) {
      // Handle auto-insert, auto-submit based on store state
      // This integrates with the new architecture's state management
      this.context.logger.debug('Tool execution handled with new architecture integration');
    }
  }

  private findButtonInsertionPoint(): { container: Element; insertAfter: Element | null; isCapsule?: boolean } | null {
    this.context.logger.debug('Finding button insertion point for MCP popover');

    // Try primary selector first using getSelector method
    const buttonInsertionSelector = this.getSelector('buttonInsertionContainer');
    const selectors = buttonInsertionSelector.split(', ');
    
    for (const selector of selectors) {
      const wrapper = document.querySelector(selector.trim());
      if (wrapper) {
        this.context.logger.debug(`Found insertion point: ${selector.trim()}`);
        const btns = wrapper.querySelectorAll('button');
        const after = btns.length > 1 ? btns[1] : btns.length > 0 ? btns[0] : null;
        return { container: wrapper, insertAfter: after };
      }
    }

    // Try fallback selectors
    const fallbackSelectors = [
      '.input-area .actions',
      '.chat-input-actions',
      '.conversation-input .actions'
    ];

    for (const selector of fallbackSelectors) {
      const container = document.querySelector(selector);
      if (container) {
        this.context.logger.debug(`Found fallback insertion point: ${selector}`);
        return { container, insertAfter: null };
      }
    }

    // Rolled-out floating capsule composer: mount in the leading horizontal column next to `+`
    const capsulePoint = findGeminiCapsuleButtonInsertionPoint(this.getSelector('chatInput'));
    if (capsulePoint) {
      this.context.logger.debug('Found capsule composer button insertion point');
      return capsulePoint;
    }

    // Gemini Business / Enterprise (<app-composer>): mount next to the leading `+` (`add_2`) menu button
    const enterprisePoint = findGeminiEnterpriseButtonInsertionPoint(this.getSelector('chatInput'));
    if (enterprisePoint) {
      this.context.logger.debug('Found enterprise composer button insertion point');
      return enterprisePoint;
    }

    this.context.logger.debug('Could not find suitable insertion point for MCP popover');
    return null;
  }

  private injectMCPPopover(insertionPoint: { container: Element; insertAfter: Element | null; isCapsule?: boolean }): void {
    this.context.logger.debug('Injecting MCP popover into Gemini interface');

    try {
      // Check if popover already exists
      if (document.getElementById('mcp-popover-container')) {
        this.context.logger.debug('MCP popover already exists, skipping injection');
        return;
      }

      // Create container for the popover
      const reactContainer = document.createElement('div');
      reactContainer.id = 'mcp-popover-container';
      if (insertionPoint.isCapsule) {
        reactContainer.setAttribute('data-mcp-gemini-capsule', 'true');
        reactContainer.style.display = 'inline-flex';
        reactContainer.style.alignItems = 'center';
        reactContainer.style.flexShrink = '0';
        reactContainer.style.margin = '0 2px 0 4px';
      } else {
        reactContainer.style.display = 'inline-block';
        reactContainer.style.margin = '0 4px';
      }

      // Insert at appropriate location
      const { container, insertAfter } = insertionPoint;
      if (insertAfter && insertAfter.parentNode === container) {
        container.insertBefore(reactContainer, insertAfter.nextSibling);
        this.context.logger.debug('Inserted popover container after specified element');
      } else {
        container.appendChild(reactContainer);
        this.context.logger.debug('Appended popover container to container element');
      }

      // Store reference
      this.mcpPopoverContainer = reactContainer;

      // Render the React MCP Popover using the new architecture
      this.renderMCPPopover(reactContainer);

      this.context.logger.debug('MCP popover injected and rendered successfully');
    } catch (error) {
      this.context.logger.error('Failed to inject MCP popover:', error);
    }
  }

  private renderMCPPopover(container: HTMLElement): void {
    this.context.logger.debug('Rendering MCP popover with new architecture integration');

    try {
      // Import React and ReactDOM dynamically to avoid bundling issues
      import('react').then(React => {
        import('react-dom/client').then(ReactDOM => {
          import('../../components/mcpPopover/mcpPopover').then(({ MCPPopover }) => {
            // Create toggle state manager that integrates with new stores
            const toggleStateManager = this.createToggleStateManager();

            // Create adapter button configuration for Gemini styling
            const adapterButtonConfig = {
              className: 'mcp-gemini-button-base',
              contentClassName: 'mcp-gemini-button-content',
              textClassName: 'mcp-gemini-button-text',
              activeClassName: 'mcp-button-active'
            };

            // Create React root and render
            const root = ReactDOM.createRoot(container);
            root.render(
              React.createElement(MCPPopover, {
                toggleStateManager: toggleStateManager,
                adapterButtonConfig: adapterButtonConfig,
                adapterName: this.name
              })
            );

            this.context.logger.debug('MCP popover rendered successfully with new architecture');
          }).catch(error => {
            this.context.logger.error('Failed to import MCPPopover component:', error);
          });
        }).catch(error => {
          this.context.logger.error('Failed to import ReactDOM:', error);
        });
      }).catch(error => {
        this.context.logger.error('Failed to import React:', error);
      });
    } catch (error) {
      this.context.logger.error('Failed to render MCP popover:', error);
    }
  }

  private createToggleStateManager() {
    const context = this.context;

    // Create the state manager object
    const stateManager = {
      getState: () => {
        try {
          // Get state from UI store - MCP enabled state should be the persistent MCP toggle state
          const uiState = context.stores.ui;
          
          // Get the persistent MCP enabled state and other preferences
          const mcpEnabled = uiState?.mcpEnabled ?? false;
          const autoSubmitEnabled = uiState?.preferences?.autoSubmit ?? false;

          context.logger.debug(`Getting MCP toggle state: mcpEnabled=${mcpEnabled}, autoSubmit=${autoSubmitEnabled}`);

          return {
            mcpEnabled: mcpEnabled, // Use the persistent MCP state
            autoInsert: autoSubmitEnabled,
            autoSubmit: autoSubmitEnabled,
            autoExecute: false // Default for now, can be extended
          };
        } catch (error) {
          context.logger.error('Error getting toggle state:', error);
          // Return safe defaults in case of error
          return {
            mcpEnabled: false,
            autoInsert: false,
            autoSubmit: false,
            autoExecute: false
          };
        }
      },

      setMCPEnabled: (enabled: boolean) => {
        context.logger.debug(`Setting MCP ${enabled ? 'enabled' : 'disabled'} - controlling sidebar visibility via MCP state`);

        try {
          // Primary method: Control MCP state through UI store (which will automatically control sidebar)
          if (context.stores.ui?.setMCPEnabled) {
            context.stores.ui.setMCPEnabled(enabled, 'mcp-popover-toggle');
            context.logger.debug(`MCP state set to: ${enabled} via UI store`);
          } else {
            context.logger.warn('UI store setMCPEnabled method not available');
            
            // Fallback: Control sidebar visibility directly if MCP state setter not available
            if (context.stores.ui?.setSidebarVisibility) {
              context.stores.ui.setSidebarVisibility(enabled, 'mcp-popover-toggle-fallback');
              context.logger.debug(`Sidebar visibility set to: ${enabled} via UI store fallback`);
            }
          }

          // Secondary method: Control through global sidebar manager as additional safeguard
          const sidebarManager = (window as any).activeSidebarManager;
          if (sidebarManager) {
            if (enabled) {
              context.logger.debug('Showing sidebar via activeSidebarManager');
              sidebarManager.show().catch((error: any) => {
                context.logger.error('Error showing sidebar:', error);
              });
            } else {
              context.logger.debug('Hiding sidebar via activeSidebarManager');
              sidebarManager.hide().catch((error: any) => {
                context.logger.error('Error hiding sidebar:', error);
              });
            }
          } else {
            context.logger.warn('activeSidebarManager not available on window - will rely on UI store only');
          }

          context.logger.debug(`MCP toggle completed: MCP ${enabled ? 'enabled' : 'disabled'}, sidebar ${enabled ? 'shown' : 'hidden'}`);
        } catch (error) {
          context.logger.error('Error in setMCPEnabled:', error);
        }

        stateManager.updateUI();
      },

      setAutoInsert: (enabled: boolean) => {
        context.logger.debug(`Setting Auto Insert ${enabled ? 'enabled' : 'disabled'}`);

        // Update preferences through store
        if (context.stores.ui?.updatePreferences) {
          context.stores.ui.updatePreferences({ autoSubmit: enabled });
        }

        stateManager.updateUI();
      },

      setAutoSubmit: (enabled: boolean) => {
        context.logger.debug(`Setting Auto Submit ${enabled ? 'enabled' : 'disabled'}`);

        // Update preferences through store
        if (context.stores.ui?.updatePreferences) {
          context.stores.ui.updatePreferences({ autoSubmit: enabled });
        }

        stateManager.updateUI();
      },

      setAutoExecute: (enabled: boolean) => {
        context.logger.debug(`Setting Auto Execute ${enabled ? 'enabled' : 'disabled'}`);
        // Can be extended to handle auto execute functionality
        stateManager.updateUI();
      },

      updateUI: () => {
        context.logger.debug('Updating MCP popover UI');

        // Dispatch custom event to update the popover
        const popoverContainer = document.getElementById('mcp-popover-container');
        if (popoverContainer) {
          const currentState = stateManager.getState();
          const event = new CustomEvent('mcp:update-toggle-state', {
            detail: { toggleState: currentState }
          });
          popoverContainer.dispatchEvent(event);
        }
      }
    };

    return stateManager;
  }

  /**
   * Public method to manually inject MCP popover (for debugging or external calls)
   */
  public injectMCPPopoverManually(): void {
    this.context.logger.debug('Manual MCP popover injection requested');
    this.injectMCPPopoverWithRetry();
  }

  /**
   * Check if MCP popover is currently injected
   */
  public isMCPPopoverInjected(): boolean {
    return !!document.getElementById('mcp-popover-container');
  }

  /**
   * Get selector from configuration with fallback
   */
  private getSelector(selectorName: keyof AdapterConfig['selectors']): string {
    if (this.config?.selectors[selectorName]) {
      return this.config.selectors[selectorName];
    }
    
    // Fallback to legacy selectors
    const fallbackMap: Record<keyof AdapterConfig['selectors'], string> = {
      chatInput: this.fallbackSelectors.CHAT_INPUT,
      submitButton: this.fallbackSelectors.SUBMIT_BUTTON,
      fileUploadButton: this.fallbackSelectors.FILE_UPLOAD_BUTTON,
      fileInput: this.fallbackSelectors.FILE_INPUT,
      mainPanel: this.fallbackSelectors.MAIN_PANEL,
      dropZone: this.fallbackSelectors.DROP_ZONE,
      filePreview: this.fallbackSelectors.FILE_PREVIEW,
      buttonInsertionContainer: this.fallbackSelectors.BUTTON_INSERTION_CONTAINER,
      fallbackInsertion: this.fallbackSelectors.FALLBACK_INSERTION,
      // Optional selectors - return empty string if not in fallback
      newChatButton: '',
      conversationHistory: '',
      conversationItem: '',
      messageContainer: '',
      userMessage: '',
      aiMessage: '',
      loadingIndicator: '',
      typingIndicator: '',
      toolbar: '',
      toolbarActions: '',
      settingsButton: '',
      optionsMenu: '',
      voiceInputButton: '',
      modelSelector: '',
      responseActions: '',
      copyButton: '',
      regenerateButton: '',
      shareButton: '',
      errorMessage: '',
      retryButton: ''
    };
    
    return fallbackMap[selectorName] || '';
  }

  /**
   * Initialize configuration from remote config or defaults
   */
  private async initializeConfig(): Promise<void> {
    try {
      // Initialize the config manager with context
      adapterConfigManager.initialize(this.context);
      
      // Load configuration
      this.config = await adapterConfigManager.getAdapterConfig('gemini');
      this.context?.logger.debug('[GeminiAdapter] Configuration loaded successfully');
    } catch (error) {
      this.context?.logger.warn('[GeminiAdapter] Failed to load configuration, using defaults:', error);
      this.config = null; // Will use fallback selectors
    }
  }

  /**
   * Listen for remote config updates
   */
  private setupConfigUpdateListener(): void {
    // Listen for remote config updates
    this.context?.eventBus.on('remote-config:updated', (data) => {
      if (data.changes.includes('gemini_adapter_config')) {
        this.context?.logger.debug('[GeminiAdapter] Remote config updated, refreshing configuration');
        this.refreshConfig();
      }
    });
  }

  /**
   * Refresh configuration from remote config
   */
  private async refreshConfig(): Promise<void> {
    try {
      // Clear cache for this adapter
      adapterConfigManager.clearCache('gemini');
      
      // Reload configuration
      this.config = await adapterConfigManager.getAdapterConfig('gemini');
      this.context?.logger.debug('[GeminiAdapter] Configuration refreshed successfully');
    } catch (error) {
      this.context?.logger.warn('[GeminiAdapter] Failed to refresh configuration:', error);
    }
  }

  private async injectFileDropListener(): Promise<boolean> {
    if (this.dropListenerInjected) {
      return true;
    }
    try {
      const listenerUrl = this.context.chrome.runtime.getURL('dragDropListener.js');
      const scriptEl = document.createElement('script');
      scriptEl.src = listenerUrl;

      await new Promise<void>((resolve, reject) => {
        scriptEl.onload = () => resolve();
        scriptEl.onerror = () => reject(new Error('Failed to load drop listener script'));
        (document.head || document.documentElement).appendChild(scriptEl);
      });

      scriptEl.remove();
      this.dropListenerInjected = true;
      return true;
    } catch (error) {
      this.context.logger.error('Failed to inject file drop listener:', error);
      return false;
    }
  }

  private emitExecutionCompleted(toolName: string, parameters: any, result: any): void {
    this.context.eventBus.emit('tool:execution-completed', {
      execution: {
        id: this.generateCallId(),
        toolName,
        parameters,
        result,
        timestamp: Date.now(),
        status: 'success'
      }
    });
  }

  private emitExecutionFailed(toolName: string, error: string): void {
    this.context.eventBus.emit('tool:execution-failed', {
      toolName,
      error,
      callId: this.generateCallId()
    });
  }

  private generateCallId(): string {
    return `gemini-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
  }

  /**
   * Check if the sidebar is properly available after navigation
   */
  private checkAndRestoreSidebar(): void {
    this.context.logger.debug('Checking sidebar state after page navigation');

    try {
      // Check if there's an active sidebar manager
      const activeSidebarManager = (window as any).activeSidebarManager;
      
      if (!activeSidebarManager) {
        this.context.logger.warn('No active sidebar manager found after navigation');
        return;
      }

      // Sidebar manager exists, just ensure MCP popover connection is working
      this.ensureMCPPopoverConnection();
      
    } catch (error) {
      this.context.logger.error('Error checking sidebar state after navigation:', error);
    }
  }

  /**
   * Ensure MCP popover is properly connected to the sidebar after navigation
   */
  private ensureMCPPopoverConnection(): void {
    this.context.logger.debug('Ensuring MCP popover connection after navigation');
    
    try {
      // Check if MCP popover is still injected
      if (!this.isMCPPopoverInjected()) {
        this.context.logger.debug('MCP popover missing after navigation, re-injecting');
        this.injectMCPPopoverWithRetry(3);
      } else {
        this.context.logger.debug('MCP popover is still present after navigation');
      }
    } catch (error) {
      this.context.logger.error('Error ensuring MCP popover connection:', error);
    }
  }

  // Event handlers - Enhanced for new architecture integration
  onPageChanged?(url: string, oldUrl?: string): void {
    this.context.logger.debug(`Gemini page changed: from ${oldUrl || 'N/A'} to ${url}`);

    // Update URL tracking
    this.lastUrl = url;

    // Re-check support and re-inject UI if needed
    const stillSupported = this.isSupported();
    if (stillSupported) {
      // Re-inject styles after page change
      this.injectGeminiButtonStyles();
      
      // Re-setup UI integration after page change
      setTimeout(() => {
        this.setupUIIntegration();
      }, 1000); // Give page time to load

      // Check if sidebar exists and restore it if needed
      setTimeout(() => {
        this.checkAndRestoreSidebar();
      }, 1500); // Additional delay to ensure page is fully loaded
    } else {
      this.context.logger.warn('Page no longer supported after navigation');
    }

    // Emit page change event to stores
    this.context.eventBus.emit('app:site-changed', {
      site: url,
      hostname: window.location.hostname
    });
  }

  onHostChanged?(newHost: string, oldHost?: string): void {
    this.context.logger.debug(`Gemini host changed: from ${oldHost || 'N/A'} to ${newHost}`);

    // Re-check if the adapter is still supported
    const stillSupported = this.isSupported();
    if (!stillSupported) {
      this.context.logger.warn('Gemini adapter no longer supported on this host/page');
      // Emit deactivation event using available event type
      this.context.eventBus.emit('adapter:deactivated', {
        pluginName: this.name,
        timestamp: Date.now()
      });
    } else {
      // Re-setup for new host
      this.setupUIIntegration();
    }
  }

  onToolDetected?(tools: any[]): void {
    this.context.logger.debug(`Tools detected in Gemini adapter:`, tools);

    // Forward to tool store
    tools.forEach(tool => {
      this.context.stores.tool?.addDetectedTool?.(tool);
    });
  }
}
