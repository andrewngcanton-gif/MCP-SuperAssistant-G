import { BaseAdapterPlugin } from './base.adapter';
import type { AdapterCapability, PluginContext, ChipAnchors, AttachmentAttachResult, AttachmentReadyOptions } from '../plugin-types';
// import {
//   findChatInputElement,
//   insertTextToChatInput,
//   attachFileToChatInput,
//   submitChatInput
// } from '../../components/websites/aistudio/chatInputHandler';
import { createLogger } from '@extension/shared/lib/logger';
import { inputChips } from '../../services/input-chips';
import {
  abortExtensionSubmission,
  beginExtensionSubmission, beginUserSubmission,
  findAistudioSendButton,
  isAistudioSendButtonEnabled,
} from '../../render_prescript/src/provenance/aistudioTurnGate';
import {
  countAistudioAttachments,
  findAistudioAppsButtonInsertionPoint,
  findAistudioAppsComposerRoot,
  findAistudioAppsInput,
  findAistudioAppsSendButton,
  getAistudioAppsChipAnchors,
  hasAistudioAttachmentLoading,
  insertTextToAistudioAppsInput,
  isAistudioAppsRoute,
  isAistudioAppsSendButtonEnabled,
  submitAistudioAppsInput,
  waitForAistudioAppsIdle,
} from './aistudio-apps';
import {
  getCurrentConversationSessionId,
  isFirstTurnIdMigration,
  isSameConversationContext,
} from '../../render_prescript/src/provenance/conversationRoute';

/**
 * AI Studio Adapter for Google AI Studio (aistudio.google.com)
 *
 * This adapter provides specialized functionality for interacting with Google AI Studio's
 * chat interface, including text insertion, form submission, and file attachment capabilities.
 *
 * Migrated from the legacy adapter system to the new plugin architecture.
 * Maintains compatibility with existing functionality while integrating with Zustand stores.
 */

const logger = createLogger('AIStudioAdapter');

const AI_STUDIO_COMPOSER_ROOT_SELECTOR =
  'ms-prompt-box, .prompt-box-container, ms-prompt-input-wrapper, .prompt-input-wrapper, ms-code-assistant-chat, ms-applet-generator-form';

const EXCLUDED_CANDIDATE_ANCESTOR_SELECTOR =
  '#mcp-button-wrapper, #mcp-popover-container, .monaco-editor';

type InsertionTier = 'primary' | 'fallback';

interface ButtonInsertionPoint {
  container: Element;
  insertAfter: Element | null;
  tier: InsertionTier;
}

export const isExcludedCandidate = (el: Element): boolean => {
  return Boolean(el.closest(EXCLUDED_CANDIDATE_ANCESTOR_SELECTOR));
};

export const isElementVisible = (
  el: Element | null,
  options?: { requireLayoutBox?: boolean; excludeOwnAndMonaco?: boolean },
): boolean => {
  if (!el || !el.isConnected) return false;
  if (options?.excludeOwnAndMonaco && isExcludedCandidate(el)) return false;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;

  const selfStyle = window.getComputedStyle(el);
  if (selfStyle.display === 'none' || parseFloat(selfStyle.opacity) === 0) {
    return false;
  }
  if (selfStyle.visibility === 'hidden' || selfStyle.visibility === 'collapse') {
    return false;
  }

  // Per CSSOM-View, checkVisibility() returns false for `display: contents` because it generates
  // no box of its own even when its descendants are visible. Skip checkVisibility() on the element
  // itself for `display: contents` and rely on ancestor display/opacity + own visibility checks.
  if (selfStyle.display !== 'contents') {
    const elWithCheck = el as Element & {
      checkVisibility?: (opts?: { visibilityProperty?: boolean; opacityProperty?: boolean }) => boolean;
    };
    if (typeof elWithCheck.checkVisibility === 'function') {
      try {
        if (!elWithCheck.checkVisibility({ visibilityProperty: true, opacityProperty: true })) {
          return false;
        }
      } catch {
        try {
          if (!elWithCheck.checkVisibility()) {
            return false;
          }
        } catch {
          // Fall through to computed style checks
        }
      }
    }
  }

  let cur: Element | null = el.parentElement;
  while (cur) {
    const style = window.getComputedStyle(cur);
    if (style.display === 'none' || parseFloat(style.opacity) === 0) {
      return false;
    }
    cur = cur.parentElement;
  }

  if (options?.requireLayoutBox && el.getClientRects().length === 0) {
    return false;
  }

  return true;
};

const isVisibleCandidate = (
  el: Element | null,
  options?: { requireLayoutBox?: boolean },
): boolean => {
  if (!el) return false;
  return isElementVisible(el, { ...options, excludeOwnAndMonaco: true });
};

const isVisibleControlCandidate = (el: Element | null): boolean => {
  if (!el) return false;
  if (isVisibleCandidate(el, { requireLayoutBox: true })) return true;
  // Custom elements such as ms-run-button / ms-add-media-button may wrap a visible <button>
  if (el.tagName.includes('-') && isVisibleCandidate(el)) {
    const innerBtn = el.querySelector('button');
    if (innerBtn && isVisibleCandidate(innerBtn, { requireLayoutBox: true })) {
      return true;
    }
  }
  return false;
};

export class AIStudioAdapter extends BaseAdapterPlugin {
  readonly name = 'AIStudioAdapter';
  readonly version = '2.0.0'; // Incremented for new architecture
  readonly hostnames = ['aistudio.google.com'];
  readonly capabilities: AdapterCapability[] = [
    'text-insertion',
    'form-submission',
    'file-attachment',
    'dom-manipulation'
  ];

  // CSS selectors for AI Studio's UI elements (Updated Jan 2026)
  // Simplified since we're using chatInputHandler for most operations
  private readonly selectors = {
    // Primary chat input selector (Jan 2026)
    CHAT_INPUT: 'textarea.textarea[aria-label="Enter a prompt"], textarea.textarea[placeholder^="Start typing a prompt"], .prompt-box-container textarea.textarea',
    // Button insertion points (for MCP popover) - looking for buttons-row and button-wrapper
    BUTTON_INSERTION_CONTAINER: '.buttons-row .button-wrapper, .buttons-row, .prompt-box-container .buttons-row, .prompt-input-wrapper, .actions-container',
    // Alternative insertion points
    FALLBACK_INSERTION: '.prompt-box-container, .input-area, .chat-input-container, .conversation-input'
  };

  // URL patterns for navigation tracking
  private lastUrl: string = '';
  private urlCheckInterval: NodeJS.Timeout | null = null;

  // State management integration
  private mcpPopoverContainer: HTMLElement | null = null;
  private mcpPopoverRoot: { unmount: () => void } | null = null;
  private popoverRenderSeq = 0;
  private mutationObserver: MutationObserver | null = null;
  private ancestorObserver: MutationObserver | null = null;
  private observedAncestors: Element[] = [];
  private reconcileTimer: ReturnType<typeof setTimeout> | null = null;
  private sidebarRestoreTimer: ReturnType<typeof setTimeout> | null = null;

  // Setup state tracking
  private storeEventListenersSetup: boolean = false;
  private domObserversSetup: boolean = false;
  private uiIntegrationSetup: boolean = false;

  // Instance tracking for debugging
  private static instanceCount = 0;
  private instanceId: number;

  // Adapter styling integration
  private adapterStylesInjected: boolean = false;

  constructor() {
    super();
    AIStudioAdapter.instanceCount++;
    this.instanceId = AIStudioAdapter.instanceCount;
    logger.debug(`Instance #${this.instanceId} created. Total instances: ${AIStudioAdapter.instanceCount}`);
  }

  async initialize(context: PluginContext): Promise<void> {
    // Guard against multiple initialization
    if (this.currentStatus === 'initializing' || this.currentStatus === 'active') {
      this.context?.logger.warn(`AI Studio adapter instance #${this.instanceId} already initialized or active, skipping re-initialization`);
      return;
    }

    await super.initialize(context);
    this.context.logger.debug(`Initializing AI Studio adapter instance #${this.instanceId}...`);

    // Initialize URL tracking
    this.lastUrl = window.location.href;
    this.setupUrlTracking();

    // Set up event listeners for the new architecture
    this.setupStoreEventListeners();
  }

  async activate(): Promise<void> {
    // Guard against multiple activation
    if (this.currentStatus === 'active') {
      this.context?.logger.warn(`AI Studio adapter instance #${this.instanceId} already active, skipping re-activation`);
      return;
    }

    await super.activate();
    this.context.logger.debug(`Activating AI Studio adapter instance #${this.instanceId}...`);

    // Inject adapter-specific button styles
    this.injectAIStudioButtonStyles();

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
      this.context?.logger.warn('AI Studio adapter already inactive, skipping deactivation');
      return;
    }

    await super.deactivate();
    this.context.logger.debug('Deactivating AI Studio adapter...');

    // Clean up UI integration
    this.cleanupUIIntegration();
    this.cleanupDOMObservers();
    inputChips.teardown();

    // Remove injected adapter styles
    const styleElement = document.getElementById('mcp-aistudio-button-styles');
    if (styleElement) {
      styleElement.remove();
      this.adapterStylesInjected = false;
    }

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
    this.context.logger.debug('Cleaning up AI Studio adapter...');

    // Clear URL tracking interval
    if (this.urlCheckInterval) {
      clearInterval(this.urlCheckInterval);
      this.urlCheckInterval = null;
    }

    // Remove injected adapter styles
    const styleElement = document.getElementById('mcp-aistudio-button-styles');
    if (styleElement) {
      styleElement.remove();
      this.adapterStylesInjected = false;
    }

    // Final cleanup
    this.cleanupUIIntegration();
    this.cleanupDOMObservers();
    inputChips.teardown();

    // Reset all setup flags
    this.storeEventListenersSetup = false;
    this.domObserversSetup = false;
    this.uiIntegrationSetup = false;
  }

  /**
   * Get AI Studio-specific button styles that match Material Design Components
   */
  private getAIStudioButtonStyles(): string {
    return `
      .mcp-aistudio-button-base {
        /* Base Material Design button styling */
        display: inline-flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        border: none;
        outline: none;
        line-height: inherit;
        user-select: none;
        appearance: none;
        overflow: visible;
        vertical-align: middle;
        background: transparent;
        
        /* AI Studio Color System */
        color: var(--color-on-surface);
        background-color: transparent;
        
        /* Typography */
        font-family: 'Google Sans', Roboto, 'Helvetica Neue', Arial, sans-serif;
        font-size: 14px;
        font-weight: 500;
        letter-spacing: 0.0892857143em;
        text-decoration: none;
        text-transform: none;
        
        /* Spacing and sizing */
        padding: 8px 16px;
        min-width: 64px;
        height: 36px;
        border-radius: 18px;
        
        /* Transitions */
        transition: background-color 250ms cubic-bezier(0.4, 0, 0.2, 1) 0ms,
                    box-shadow 250ms cubic-bezier(0.4, 0, 0.2, 1) 0ms,
                    border-color 250ms cubic-bezier(0.4, 0, 0.2, 1) 0ms,
                    color 250ms cubic-bezier(0.4, 0, 0.2, 1) 0ms;
        
        /* Focus and active states */
        position: relative;
        cursor: pointer;
        margin: 0 4px;
      }
      
      .mcp-aistudio-button-base:hover {
        background-color: var(--color-surface-container);
        color: var(--color-primary);
      }
      
      .mcp-aistudio-button-base:focus {
        outline: none;
        box-shadow: 0 0 0 2px var(--color-primary-container);
      }
      
      .mcp-aistudio-button-base:active {
        background-color: var(--color-surface-container-high);
        transform: translateY(1px);
      }
      
      .mcp-aistudio-button-base.inactive {
        color: var(--color-on-surface-variant);
        background-color: var(--color-run-button-disabled-background-transparent, rgba(226, 226, 229, 0.9));
        border: 1px solid var(--color-outline-variant);
      }
      
      .mcp-aistudio-button-base.inactive:hover {
        background-color: var(--color-surface-container);
        color: var(--color-on-surface);
      }
      
      .mcp-aistudio-button-base.active {
        background-color: var(--color-primary);
        color: var(--color-on-primary);
      }
      
      .mcp-aistudio-button-base.active:hover {
        background-color: var(--color-primary-container);
        color: var(--color-on-primary-container);
      }
      
      /* Content styling */
      .mcp-aistudio-button-content {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      
      .mcp-aistudio-button-text {
        font-weight: 500;
        font-size: 14px;
      }
      
      /* Dark mode support - now handled by CSS variables */
      :root .dark-theme .mcp-aistudio-button-base,
      @media (prefers-color-scheme: dark) {
        .mcp-aistudio-button-base {
          /* Colors automatically handled by CSS variables */
        }
      }
      
      /* Integration with AI Studio's button wrapper */
      .button-wrapper .mcp-aistudio-button-base {
        margin: 0;
        height: 40px;
        border-radius: 20px;
        display: flex;
        align-items: center;
        justify-content: center;
      }
      
      /* Ensure the MCP button wrapper behaves like other button wrappers */
      #mcp-button-wrapper {
        display: flex;
        align-items: center;
      }
      
      /* Ripple effect (simplified) - using AI Studio colors */
      .mcp-aistudio-button-base::after {
        content: '';
        position: absolute;
        top: 50%;
        left: 50%;
        width: 0;
        height: 0;
        border-radius: 50%;
        background-color: var(--color-primary);
        opacity: 0;
        transform: translate(-50%, -50%);
        transition: width 0.6s, height 0.6s, opacity 0.6s;
        pointer-events: none;
      }
      
      .mcp-aistudio-button-base:active::after {
        width: 100px;
        height: 100px;
        opacity: 0.1;
        transition: 0s;
      }
    `;
  }

  /**
   * Inject AI Studio-specific button styles
   */
  private injectAIStudioButtonStyles(): void {
    if (this.adapterStylesInjected) return;

    try {
      const styleId = 'mcp-aistudio-button-styles';
      const existingStyles = document.getElementById(styleId);
      if (existingStyles) existingStyles.remove();

      const styleElement = document.createElement('style');
      styleElement.id = styleId;
      styleElement.textContent = this.getAIStudioButtonStyles();
      document.head.appendChild(styleElement);

      this.adapterStylesInjected = true;
      this.context.logger.debug('AI Studio button styles injected successfully');
    } catch (error) {
      this.context.logger.error('Failed to inject AI Studio button styles:', error);
    }
  }

  /**
   * Insert text into the AI Studio chat input field
   * Enhanced with better selector handling and event integration
   */
  async insertText(text: string, options?: { targetElement?: HTMLElement; source?: 'instructions' | 'tool-result' | 'capture' | 'tab-content' | 'unknown'; label?: string }): Promise<boolean> {
    if (inputChips.tryCapture(this, text, options)) {
      // The result is now a chip; the textarea is untouched until submitForm flushes. Report the
      // capture so automation can later adopt only this extension-owned physical payload.
      const capturedInput = this.getChipAnchors?.()?.input;
      if (capturedInput) {
        document.dispatchEvent(
          new CustomEvent('mcp:aistudio-chip-captured', {
            detail: { element: capturedInput, text },
          }),
        );
      }
      this.emitExecutionCompleted('insertText', { text }, { success: true, method: 'chip-capture' });
      return true;
    }

    this.context.logger.debug(`Attempting to insert text into AI Studio chat input: ${text.substring(0, 50)}${text.length > 50 ? '...' : ''}`);

    try {
      // Use the proven chatInputHandler method
      const success = isAistudioAppsRoute() ? insertTextToAistudioAppsInput(text) : insertTextToChatInput(text);

      if (success) {
        // Emit success event to the new event system
        this.emitExecutionCompleted('insertText', { text }, {
          success: true,
          method: 'chatInputHandler',
          textLength: text.length
        });

        this.context.logger.debug(`Text inserted successfully using chatInputHandler. Length: ${text.length}`);
        return true;
      } else {
        this.context.logger.error('Failed to insert text using chatInputHandler');
        this.emitExecutionFailed('insertText', 'chatInputHandler failed to insert text');
        return false;
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error inserting text into AI Studio chat input: ${errorMessage}`);
      this.emitExecutionFailed('insertText', errorMessage);
      return false;
    }
  }

  getChipAnchors(): ChipAnchors | null {
    if (isAistudioAppsRoute()) return getAistudioAppsChipAnchors();

    // Reuse the resilient input finder (many placeholder/aria fallbacks).
    const input = findChatInputElement();
    if (!input) return null;
    // .prompt-box-container wraps both the textarea row and the buttons-row
    // (overflow: visible), so prepending the chip bar sits it above the input.
    const container = (input.closest('.prompt-box-container')
      ?? input.closest('ms-prompt-box')
      ?? input.closest('footer')
      ?? input.parentElement) as HTMLElement | null;
    if (!container) return null;
    return { input, container, submitButtonSelector: 'ms-run-button button, button[type="submit"]' };
  }

  /**
   * Submit the current text in the AI Studio chat input
   * Enhanced with multiple selector fallbacks and better error handling
   */
  async submitForm(options?: {
    formElement?: HTMLFormElement;
    canProceed?: () => boolean;
    /** Distinguishes a real user send (e.g. chip flush) from extension tool-result sends. */
    submissionKind?: 'user' | 'tool-result' | 'recovery';
    /** Automation may defer instead of forcing Enter/form submission while the real control is busy. */
    deferWhenBusy?: boolean;
    onBusy?: () => void;
  }): Promise<boolean> {
    if (isAistudioAppsRoute()) {
      const idle = await waitForAistudioAppsIdle(5000, options?.canProceed);
      if (!idle) {
        this.emitExecutionFailed('submitForm', 'AI Studio Apps composer busy or context changed before flush');
        return false;
      }
      const flushedApps = await inputChips.flushBeforeSubmit(this);
      if (!flushedApps) {
        this.emitExecutionFailed('submitForm', 'Chip flush failed');
        return false;
      }
      if (options?.canProceed && !options.canProceed()) {
        this.emitExecutionFailed('submitForm', 'Automation context changed before submit');
        return false;
      }
      try {
        const success = await submitAistudioAppsInput(5000, options?.canProceed, options?.submissionKind);
        if (success) {
          this.emitExecutionCompleted(
            'submitForm',
            { formElement: options?.formElement?.tagName || 'ms-applet-generator-form' },
            { success: true, method: 'aistudioApps' },
          );
        } else {
          this.emitExecutionFailed('submitForm', 'Failed to submit /app/apps prompt');
        }
        return success;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        this.emitExecutionFailed('submitForm', errorMessage);
        return false;
      }
    }

    const flushed = await inputChips.flushBeforeSubmit(this);
    if (!flushed) {
      // flushBeforeSubmit restores chips on failure; never send a partial draft.
      this.emitExecutionFailed('submitForm', 'Chip flush failed');
      return false;
    }

    if (options?.canProceed && !options.canProceed()) {
      this.emitExecutionFailed('submitForm', 'Automation context changed before submit');
      return false;
    }

    this.context.logger.debug('Attempting to submit AI Studio chat input');

    // The caller's canProceed still refers to the *parent* submission context. Keep that context
    // valid through flush/readiness/fallback checks; only hand off to the next provenance cycle
    // immediately before the actual send dispatch.
    let beganNextCycle = false;
    let busy = false;
    const beginForDispatch = (): void => {
      if (options?.submissionKind === 'user') {
        beginUserSubmission();
      } else {
        beginExtensionSubmission();
      }
      beganNextCycle = true;
    };

    try {
      // Use the proven chatInputHandler method
      const success = await submitChatInput(
        5000,
        options?.canProceed,
        beginForDispatch,
        () => {
          busy = true;
          options?.onBusy?.();
        },
        options?.deferWhenBusy === true,
      );

      if (success) {
        // Emit success event to the new event system
        this.emitExecutionCompleted('submitForm', {
          formElement: options?.formElement?.tagName || 'unknown'
        }, {
          success: true,
          method: 'chatInputHandler'
        });

        this.context.logger.debug('AI Studio chat input submitted successfully via chatInputHandler');
        return true;
      } else {
        if (beganNextCycle) abortExtensionSubmission();
        if (!busy) {
          this.context.logger.error('Failed to submit using chatInputHandler');
          this.emitExecutionFailed('submitForm', 'chatInputHandler failed to submit');
        }
        return false;
      }
    } catch (error) {
      if (beganNextCycle) abortExtensionSubmission();
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error submitting AI Studio chat input: ${errorMessage}`);
      this.emitExecutionFailed('submitForm', errorMessage);
      return false;
    }
  }

  /**
   * Fallback method to submit using Enter key
   */
  private async submitWithEnterKey(): Promise<boolean> {
    try {
      const chatInput = findChatInputElement();
      if (!chatInput) {
        this.emitExecutionFailed('submitForm', 'Chat input element not found for Enter key fallback');
        return false;
      }

      // Focus the textarea
      chatInput.focus();

      // Simulate Enter key press
      const enterEvents = ['keydown', 'keypress', 'keyup'];
      for (const eventType of enterEvents) {
        chatInput.dispatchEvent(new KeyboardEvent(eventType, {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true
        }));
      }

      // Try form submission as additional fallback
      const form = chatInput.closest('form') as HTMLFormElement;
      if (form) {
        this.context.logger.debug('Submitting form as additional fallback');
        form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
      }

      this.emitExecutionCompleted('submitForm', {}, {
        success: true,
        method: 'enterKey+formSubmit'
      });

      this.context.logger.debug('AI Studio chat input submitted successfully via Enter key');
      return true;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.context.logger.error(`Error submitting with Enter key: ${errorMessage}`);
      this.emitExecutionFailed('submitForm', errorMessage);
      return false;
    }
  }

  /**
   * Attach a file to the AI Studio chat input
   * Enhanced with better error handling and integration with new architecture
   */
  private resolveActiveComposerRoot(): { input: HTMLElement; composerRoot: HTMLElement; isApps: boolean } | null {
    const isApps = isAistudioAppsRoute();
    const input = isApps ? findAistudioAppsInput() : findChatInputElement();
    if (!input) return null;
    const composerRoot = isApps
      ? findAistudioAppsComposerRoot(input)
      : (input.closest<HTMLElement>('ms-prompt-input-wrapper, .prompt-input-wrapper, .input-container, footer, form') ??
         input.parentElement);
    if (!composerRoot) return null;
    return { input, composerRoot, isApps };
  }

  getAttachmentCount(): number {
    const ctx = this.resolveActiveComposerRoot();
    if (!ctx) return 0;
    return countAistudioAttachments(ctx.composerRoot);
  }

  getAttachedFileNames(): string[] {
    const ctx = this.resolveActiveComposerRoot();
    if (!ctx) return [];
    return getAistudioAttachmentNames(ctx.composerRoot);
  }

  async attachFiles(
    files: File[],
    options?: { baselineCount?: number; signal?: AbortSignal },
  ): Promise<AttachmentAttachResult> {
    if (options?.signal?.aborted) {
      return { success: false, baselineCount: options.baselineCount ?? 0, attachedCount: 0, error: 'aborted' };
    }
    if (!Array.isArray(files) || files.length === 0) {
      return { success: false, baselineCount: options?.baselineCount ?? 0, attachedCount: 0, error: 'No files provided' };
    }

    const ctx = this.resolveActiveComposerRoot();
    if (!ctx) {
      return {
        success: false,
        baselineCount: options?.baselineCount ?? 0,
        attachedCount: 0,
        error: 'Active AI Studio composer not found',
      };
    }

    const baselineCount = options?.baselineCount ?? countAistudioAttachments(ctx.composerRoot);
    let attachedCount = 0;

    for (const file of files) {
      if (!file || file.size === 0) {
        return { success: false, baselineCount, attachedCount, error: 'Invalid file: file is empty or null' };
      }
    }

    const hadLoadingBeforeBatch = hasAistudioAttachmentLoading(ctx.composerRoot);
    const baselineNames = getAistudioAttachmentNames(ctx.composerRoot);
    const attachedInCallNameCounts = new Map<string, number>();
    const hiddenAttached = await tryAttachAistudioHiddenInput(files, ctx.composerRoot, options?.signal);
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

      // Final race guard: only treat loading as landed for the first file when no spinner pre-existed;
      // for name matching, require a strict increase over pre-call baseline + files already counted in this call.
      const lowerName = file.name.trim().toLowerCase();
      const baselineNameCount = countAistudioMatchingNames(baselineNames, file.name);
      const countedInCall = attachedInCallNameCounts.get(lowerName) ?? 0;
      const newlyNamed =
        countAistudioMatchingNames(getAistudioAttachmentNames(ctx.composerRoot), file.name) >
        baselineNameCount + countedInCall;
      const alreadyLanded =
        countAistudioAttachments(ctx.composerRoot) > baselineCount + attachedCount ||
        newlyNamed ||
        (attachedCount === 0 && !hadLoadingBeforeBatch && hasAistudioAttachmentLoading(ctx.composerRoot));
      const ok = alreadyLanded
        ? true
        : await attachFileToChatInput(file, { signal: options?.signal, skipHiddenInput: true });
      if (!ok) {
        this.emitExecutionFailed('attachFile', `AI Studio failed to attach ${file.name}`);
        return { success: false, baselineCount, attachedCount, error: `Failed to attach ${file.name}` };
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
    let startHref = window.location.href;
    const startSessionId = getCurrentConversationSessionId();
    const startIsApps = isAistudioAppsRoute();

    const isRouteValid = (): boolean => {
      if (isAistudioAppsRoute() !== startIsApps) return false;
      if (window.location.href !== startHref) {
        if (isFirstTurnIdMigration(startHref, window.location.href)) {
          startHref = window.location.href;
          return true;
        }
        if (!isSameConversationContext(startHref, window.location.href, startSessionId)) {
          return false;
        }
      }
      return true;
    };

    const isReady = (): boolean => {
      if (signal?.aborted || !isRouteValid()) return false;
      const ctx = this.resolveActiveComposerRoot();
      if (!ctx) return false;
      if (countAistudioAttachments(ctx.composerRoot) < targetCount) return false;
      if (hasAistudioAttachmentLoading(ctx.composerRoot)) return false;
      if (ctx.isApps) {
        const sendBtn = findAistudioAppsSendButton(ctx.composerRoot);
        return Boolean(sendBtn && isAistudioAppsSendButtonEnabled(sendBtn));
      }
      const sendBtn = findAistudioSendButton(ctx.input);
      return Boolean(sendBtn && isAistudioSendButtonEnabled(sendBtn));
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
        if (signal?.aborted || !isRouteValid()) {
          finish(false);
          return;
        }
        if (isReady()) finish(true);
      };

      const onAbort = () => finish(false);
      const timeoutId = setTimeout(() => finish(false), timeoutMs);
      const intervalId = setInterval(check, 100);
      signal?.addEventListener('abort', onAbort, { once: true });

      const ctx = this.resolveActiveComposerRoot();
      if (ctx?.composerRoot && typeof MutationObserver === 'function') {
        observer = new MutationObserver(check);
        observer.observe(ctx.composerRoot, { childList: true, subtree: true, attributes: true });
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
    const res = await this.attachFiles([file]);
    return res.success;
  }

  /**
   * Check if the current page/URL is supported by this adapter
   * Enhanced with better pattern matching and logging
   */
  isSupported(): boolean | Promise<boolean> {
    const currentHost = window.location.hostname;
    const currentUrl = window.location.href;

    this.context.logger.debug(`Checking if AI Studio adapter supports: ${currentUrl}`);

    // Check hostname first
    const isAIStudioHost = this.hostnames.some(hostname => {
      if (typeof hostname === 'string') {
        return currentHost.includes(hostname);
      }
      // hostname is RegExp if it's not a string
      return (hostname as RegExp).test(currentHost);
    });

    if (!isAIStudioHost) {
      this.context.logger.debug(`Host ${currentHost} not supported by AI Studio adapter`);
      return false;
    }

    // Check if we're on a supported AI Studio page (supports optional /u/<n> multi-account prefix)
    let pathname: string;
    try {
      pathname = new URL(currentUrl).pathname;
    } catch {
      this.context.logger.debug(`Invalid URL for AI Studio adapter: ${currentUrl}`);
      return false;
    }
    const strippedAccountPath = pathname.replace(/^\/u\/\d+(?=\/|$)/, '');
    const normalizedPath = strippedAccountPath.replace(/\/+$/, '') || '/';
    const isSupported =
      normalizedPath === '/' || /^\/(?:app|apps|prompts)(?:\/|$)/.test(normalizedPath);

    if (isSupported) {
      this.context.logger.debug(`AI Studio adapter supports current page: ${currentUrl}`);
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
    this.context.logger.debug('Checking file upload support for AI Studio');

    // Check if we can find the chat input element using the chatInputHandler
    const chatInput = isAistudioAppsRoute() ? findAistudioAppsInput() : findChatInputElement();
    if (chatInput) {
      this.context.logger.debug('Found chat input element, file upload should be supported');
      return true; // AI Studio generally supports file upload via drag and drop
    }

    this.context.logger.debug('Could not find chat input element');
    return false;
  }

  // Private helper methods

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

    this.context.logger.debug(`Setting up store event listeners for AI Studio adapter instance #${this.instanceId}`);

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

    this.context.logger.debug(`Setting up DOM observers for AI Studio adapter instance #${this.instanceId}`);

    // Main observer: watch structural DOM changes only (never global attribute observation on document.body)
    this.mutationObserver = new MutationObserver(() => {
      this.scheduleReconcile();
    });

    if (document.body) {
      this.mutationObserver.observe(document.body, {
        childList: true,
        subtree: true,
      });
    }

    this.domObserversSetup = true;
  }

  private getAncestorChain(wrapper: HTMLElement): Element[] {
    const chain: Element[] = [];
    let cur: Element | null = wrapper;
    while (cur) {
      chain.push(cur);
      if (cur === document.body) break;
      cur = cur.parentElement;
    }
    return chain;
  }

  private ensureAncestorObserver(wrapper: HTMLElement): void {
    const chain = this.getAncestorChain(wrapper);
    const unchanged =
      this.ancestorObserver !== null &&
      this.observedAncestors.length === chain.length &&
      this.observedAncestors.every((el, idx) => el === chain[idx]);
    if (!unchanged) {
      this.bindAncestorObserver(wrapper);
    }
  }

  private bindAncestorObserver(wrapper: HTMLElement | null): void {
    if (this.ancestorObserver) {
      this.ancestorObserver.disconnect();
      this.ancestorObserver = null;
    }
    this.observedAncestors = [];

    if (!wrapper || !wrapper.isConnected) return;

    this.ancestorObserver = new MutationObserver(() => {
      this.scheduleReconcile();
    });

    const chain = this.getAncestorChain(wrapper);
    for (const cur of chain) {
      this.ancestorObserver.observe(cur, {
        attributes: true,
        subtree: false,
        attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'inert'],
      });
    }
    this.observedAncestors = chain;
  }

  private scheduleReconcile(delayMs: number = 100): void {
    if (this.currentStatus !== 'active') return;
    if (this.reconcileTimer !== null) return;
    this.reconcileTimer = setTimeout(() => {
      this.reconcileTimer = null;
      if (this.currentStatus !== 'active') return;
      this.reconcileMCPButton();
    }, delayMs);
  }

  private placeMCPButtonWrapper(wrapper: HTMLElement, insertionPoint: ButtonInsertionPoint): void {
    const { container, insertAfter, tier } = insertionPoint;
    if (container.matches('.actions-container')) {
      wrapper.style.display = 'inline-flex';
      wrapper.style.alignItems = 'center';
    } else {
      wrapper.style.removeProperty('display');
      wrapper.style.removeProperty('align-items');
    }
    wrapper.dataset.mcpInsertionTier = tier;

    if (insertAfter && insertAfter.parentNode === container && insertAfter !== wrapper) {
      if (wrapper.parentNode !== container || wrapper.previousElementSibling !== insertAfter) {
        container.insertBefore(wrapper, insertAfter.nextSibling);
      }
    } else if (wrapper.parentNode !== container) {
      container.appendChild(wrapper);
    }
  }

  private teardownMCPButton(): void {
    this.popoverRenderSeq++;
    if (this.mcpPopoverRoot) {
      try {
        this.mcpPopoverRoot.unmount();
      } catch (error) {
        this.context?.logger.warn('Failed to unmount MCP popover root:', error);
      }
      this.mcpPopoverRoot = null;
    }
    if (this.ancestorObserver) {
      this.ancestorObserver.disconnect();
      this.ancestorObserver = null;
    }
    this.observedAncestors = [];
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.sidebarRestoreTimer !== null) {
      clearTimeout(this.sidebarRestoreTimer);
      this.sidebarRestoreTimer = null;
    }
    document.querySelectorAll('#mcp-button-wrapper, #mcp-popover-container').forEach(el => el.remove());
    this.mcpPopoverContainer = null;
  }

  private reconcileMCPButton(): void {
    // 1. Normalize duplicate or orphaned MCP UI nodes
    // Note: MCPPopover renders an inner <div id="mcp-popover-container"> inside the direct-child mount container.
    const wrappers = Array.from(document.querySelectorAll<HTMLElement>('#mcp-button-wrapper'));
    const popovers = Array.from(document.querySelectorAll<HTMLElement>('#mcp-popover-container'));
    const primaryWrapper = wrappers.length === 1 ? wrappers[0] : null;
    const hasOrphanPopover = popovers.some(p => !primaryWrapper || !primaryWrapper.contains(p));
    const directMountContainers = primaryWrapper
      ? Array.from(primaryWrapper.querySelectorAll<HTMLElement>(':scope > #mcp-popover-container'))
      : [];
    const hasDuplicatesOrOrphans =
      wrappers.length > 1 ||
      hasOrphanPopover ||
      directMountContainers.length > 1;

    if (hasDuplicatesOrOrphans) {
      this.teardownMCPButton();
    }

    // 2. If wrapper is missing, disconnected, or missing its direct-child popover mount container -> clean & inject
    const wrapper = document.getElementById('mcp-button-wrapper') as HTMLElement | null;
    const popover = wrapper?.querySelector<HTMLElement>(':scope > #mcp-popover-container') ?? null;
    if (!wrapper || !wrapper.isConnected || !popover) {
      if (wrapper || popover || this.mcpPopoverRoot || this.mcpPopoverContainer) {
        this.teardownMCPButton();
      }
      const insertionPoint = this.findButtonInsertionPoint();
      if (insertionPoint) {
        this.injectMCPPopover(insertionPoint);
      }
      return;
    }

    // 3. Wrapper is intact and visible (check wrapper + ancestor chain, not display:contents popover)
    if (isElementVisible(wrapper)) {
      const currentTier = wrapper.dataset.mcpInsertionTier;
      if (currentTier === 'primary') {
        this.ensureAncestorObserver(wrapper);
        return;
      }

      // Fallback tier: upgrade to primary if a visible primary insertion point is now available
      const primaryInsertion = this.findButtonInsertionPoint({ primaryOnly: true });
      if (primaryInsertion) {
        this.placeMCPButtonWrapper(wrapper, primaryInsertion);
        this.bindAncestorObserver(wrapper);
        return;
      }

      this.ensureAncestorObserver(wrapper);
      return;
    }

    // 4. Wrapper is intact but currently hidden (ancestor chain hidden): migrate if another visible target exists
    const newInsertion = this.findButtonInsertionPoint();
    if (newInsertion) {
      this.placeMCPButtonWrapper(wrapper, newInsertion);
      this.bindAncestorObserver(wrapper);
      return;
    }

    // No visible container currently exists (e.g. transient Angular transition): keep wrapper & ancestorObserver
    this.ensureAncestorObserver(wrapper);
  }

  private setupUIIntegration(): void {
    if (this.uiIntegrationSetup) {
      this.context.logger.debug(`UI integration already set up for instance #${this.instanceId}, reconciling for page changes`);
    } else {
      this.context.logger.debug(`Setting up UI integration for AI Studio adapter instance #${this.instanceId}`);
      this.uiIntegrationSetup = true;
    }

    this.reconcileMCPButton();
  }

  private cleanupDOMObservers(): void {
    this.context.logger.debug('Cleaning up DOM observers for AI Studio adapter');

    if (this.mutationObserver) {
      this.mutationObserver.disconnect();
      this.mutationObserver = null;
    }
    if (this.ancestorObserver) {
      this.ancestorObserver.disconnect();
      this.ancestorObserver = null;
    }
    this.observedAncestors = [];
    if (this.reconcileTimer !== null) {
      clearTimeout(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.sidebarRestoreTimer !== null) {
      clearTimeout(this.sidebarRestoreTimer);
      this.sidebarRestoreTimer = null;
    }
  }

  private cleanupUIIntegration(): void {
    this.context.logger.debug('Cleaning up UI integration for AI Studio adapter');
    this.teardownMCPButton();
  }

  private handleToolExecutionCompleted(data: any): void {
    this.context.logger.debug('Handling tool execution completion in AI Studio adapter:', data);

    // Use the base class method to check if we should handle events
    if (!this.shouldHandleEvents()) {
      this.context.logger.debug('AI Studio adapter should not handle events, ignoring tool execution event');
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

  /**
   * Resolve visible whitelisted AI Studio composer roots.
   * Prioritizes roots containing the visible chat input or Run control,
   * while still falling back to all visible whitelisted roots on the page.
   */
  private getVisibleComposerRoots(): Element[] {
    const ordered: Element[] = [];
    const seen = new Set<Element>();
    const addRoot = (el: Element | null) => {
      if (!el || seen.has(el) || !isVisibleCandidate(el)) return;
      seen.add(el);
      ordered.push(el);
    };

    const allVisibleRoots = Array.from(document.querySelectorAll(AI_STUDIO_COMPOSER_ROOT_SELECTOR)).filter(el =>
      isVisibleCandidate(el),
    );

    const chatInput = findChatInputElement();
    if (chatInput) {
      let ancestor: Element | null = chatInput.closest(AI_STUDIO_COMPOSER_ROOT_SELECTOR);
      while (ancestor) {
        addRoot(ancestor);
        ancestor = ancestor.parentElement?.closest(AI_STUDIO_COMPOSER_ROOT_SELECTOR) ?? null;
      }
    }

    if (allVisibleRoots.length > 0) {
      const runMatch = this.findRunButton(allVisibleRoots);
      if (runMatch) {
        addRoot(runMatch.root);
      }
    }

    for (const root of allVisibleRoots) {
      addRoot(root);
    }

    return ordered;
  }

  /**
   * Find the Run button within visible whitelisted composer roots.
   * Iterates strategy tiers in priority order without collapsing them into a single selector.
   */
  private findRunButton(roots: Element[]): { button: Element; root: Element } | null {
    if (roots.length === 0) return null;

    const findInRoots = (selector: string, predicate?: (el: Element) => boolean): { button: Element; root: Element } | null => {
      for (const root of roots) {
        for (const el of root.querySelectorAll(selector)) {
          if (!isVisibleControlCandidate(el)) continue;
          if (predicate && !predicate(el)) continue;
          return { button: el, root };
        }
      }
      return null;
    };

    // Strategy 1: Custom element tag name
    const msRunButton = findInRoots('ms-run-button');
    if (msRunButton) {
      this.context.logger.debug('Found Run button via ms-run-button element');
      return msRunButton;
    }

    // Strategy 2: aria-label="Run"
    const ariaLabelButton = findInRoots('button[aria-label="Run"]');
    if (ariaLabelButton) {
      this.context.logger.debug('Found Run button via aria-label');
      return ariaLabelButton;
    }

    // Strategy 3: type="submit" with aria-label="Run"
    const submitButtonWithAria = findInRoots('button[type="submit"][aria-label="Run"]');
    if (submitButtonWithAria) {
      this.context.logger.debug('Found Run button via type="submit" with aria-label="Run"');
      return submitButtonWithAria;
    }

    // Strategy 4: type="submit" containing Run text
    const submitButton = findInRoots('button[type="submit"]', el => {
      const text = el.textContent?.trim().toLowerCase();
      return Boolean(text && text.includes('run'));
    });
    if (submitButton) {
      this.context.logger.debug('Found Run button via type="submit" with Run text');
      return submitButton;
    }

    // Strategy 5: jslog attribute pattern
    const jslogButton = findInRoots('button[jslog*="225921"]');
    if (jslogButton) {
      this.context.logger.debug('Found Run button via jslog attribute');
      return jslogButton;
    }

    // Strategy 6: button text starting with "Run"
    const textButton = findInRoots('button', el => {
      const text = el.textContent?.trim();
      return Boolean(text && /^Run\b/i.test(text));
    });
    if (textButton) {
      this.context.logger.debug('Found Run button via text content match');
      return textButton;
    }

    this.context.logger.debug('Could not find Run button with any strategy');
    return null;
  }

  /**
   * Find a visible Add Media button within the given scope.
   */
  private findAddMediaButton(scope: ParentNode): Element | null {
    const findBySelector = (selector: string): Element | null => {
      for (const el of scope.querySelectorAll(selector)) {
        if (isVisibleControlCandidate(el)) return el;
      }
      return null;
    };

    // Strategy 1: Custom element tag name
    const msAddMediaButton = findBySelector('ms-add-media-button');
    if (msAddMediaButton) {
      this.context.logger.debug('Found Add Media button via ms-add-media-button element');
      return msAddMediaButton;
    }

    // Strategy 2: data-test-id attribute
    const dataTestButton = findBySelector('[data-test-id="add-media-button"]');
    if (dataTestButton) {
      this.context.logger.debug('Found Add Media button via data-test-id');
      return dataTestButton;
    }

    // Strategy 3: aria-label tiers
    const ariaSelectors = [
      'button[aria-label="Insert images, videos, audio, or files"]',
      'button[aria-label*="Insert images"]',
      'button[aria-label*="add media"]',
    ];
    for (const selector of ariaSelectors) {
      const btn = findBySelector(selector);
      if (btn) {
        this.context.logger.debug('Found Add Media button via aria-label');
        return btn;
      }
    }

    // Strategy 4: iconname="add_circle"
    for (const addCircleButton of scope.querySelectorAll('button[iconname="add_circle"]')) {
      if (!isVisibleControlCandidate(addCircleButton)) continue;
      const host = addCircleButton.closest('ms-add-media-button');
      const candidate = host && isVisibleCandidate(host) ? host : addCircleButton;
      this.context.logger.debug('Found Add Media button via iconname="add_circle"');
      return candidate;
    }

    // Strategy 5: legacy icon name
    const iconSelectors = ['[iconname="note_add"]', '.material-symbols-outlined'];
    for (const selector of iconSelectors) {
      for (const icon of scope.querySelectorAll(selector)) {
        const iconText = icon.textContent?.trim();
        if (iconText !== 'note_add' && iconText !== 'add_circle') continue;
        const button = icon.closest('button');
        if (!button || !isVisibleControlCandidate(button)) continue;
        const host = button.closest('ms-add-media-button');
        const candidate = host && isVisibleCandidate(host) ? host : button;
        this.context.logger.debug('Found Add Media button via icon');
        return candidate;
      }
    }

    this.context.logger.debug('Could not find Add Media button with any strategy');
    return null;
  }

  /**
   * Find a suitable visible container for the MCP button bounded within composerRoot.
   */
  private findButtonContainer(runButton: Element, composerRoot: Element): Element | null {
    let parent = runButton.parentElement;
    while (parent && parent !== document.body && composerRoot.contains(parent)) {
      const className = (typeof parent.className === 'string' ? parent.className : '').toLowerCase();
      if (
        (className.includes('button-wrapper') ||
          className.includes('buttons-row') ||
          className.includes('button-row') ||
          className.includes('actions')) &&
        isVisibleCandidate(parent)
      ) {
        this.context.logger.debug(`Found container via parent traversal: ${parent.className}`);
        return parent;
      }
      if (parent === composerRoot) break;
      parent = parent.parentElement;
    }

    const runButtonParent = runButton.parentElement;
    if (runButtonParent && composerRoot.contains(runButtonParent) && isVisibleCandidate(runButtonParent)) {
      this.context.logger.debug(`Using Run button's parent as container: ${runButtonParent.className}`);
      return runButtonParent;
    }

    return null;
  }

  private findButtonInsertionPoint(options?: { primaryOnly?: boolean }): ButtonInsertionPoint | null {
    this.context.logger.debug('Finding button insertion point for MCP popover');

    // PRIMARY 1: Apps landing route
    if (isAistudioAppsRoute()) {
      const appsInsertion = findAistudioAppsButtonInsertionPoint();
      if (appsInsertion && isVisibleCandidate(appsInsertion.container)) {
        this.context.logger.debug('Found AI Studio Apps landing .actions-container insertion point');
        return { ...appsInsertion, tier: 'primary' };
      }
    }

    const composerRoots = this.getVisibleComposerRoots();
    if (composerRoots.length === 0) {
      this.context.logger.debug('No visible whitelisted AI Studio composer root found');
      return null;
    }

    const getNonMcpPreviousSibling = (el: Element): Element | null => {
      let prev = el.previousElementSibling;
      while (prev && prev.id === 'mcp-button-wrapper') {
        prev = prev.previousElementSibling;
      }
      return prev;
    };

    // PRIMARY 2: Visible .buttons-row inside a visible whitelisted composer root
    for (const root of composerRoots) {
      for (const buttonsRow of root.querySelectorAll('.buttons-row')) {
        if (!isVisibleCandidate(buttonsRow)) continue;
        this.context.logger.debug('Found visible .buttons-row inside composer root');

        const visibleWrappers = Array.from(buttonsRow.querySelectorAll('.button-wrapper')).filter(w =>
          isVisibleCandidate(w),
        );
        if (visibleWrappers.length > 0) {
          const preferredWrapper =
            visibleWrappers.find(w => {
              for (const el of w.querySelectorAll('ms-add-media-button')) {
                if (isVisibleControlCandidate(el)) return true;
              }
              for (const el of w.querySelectorAll('ms-run-button')) {
                if (isVisibleControlCandidate(el)) return true;
              }
              return false;
            }) ?? visibleWrappers[0];

          const addMediaButton = Array.from(preferredWrapper.querySelectorAll('ms-add-media-button')).find(el =>
            isVisibleControlCandidate(el),
          );
          if (addMediaButton) {
            this.context.logger.debug('Inserting MCP button after ms-add-media-button');
            return { container: preferredWrapper, insertAfter: addMediaButton, tier: 'primary' };
          }

          const runButton = Array.from(preferredWrapper.querySelectorAll('ms-run-button')).find(el =>
            isVisibleControlCandidate(el),
          );
          if (runButton) {
            const prevSibling = getNonMcpPreviousSibling(runButton);
            if (prevSibling) {
              this.context.logger.debug('Inserting MCP button before ms-run-button');
              return { container: preferredWrapper, insertAfter: prevSibling, tier: 'primary' };
            }
          }

          return { container: preferredWrapper, insertAfter: null, tier: 'primary' };
        }

        return { container: buttonsRow, insertAfter: null, tier: 'primary' };
      }
    }

    // PRIMARY 3: Visible Run control inside visible whitelisted composer roots
    const runMatch = this.findRunButton(composerRoots);
    if (runMatch) {
      this.context.logger.debug('Using Run button as anchor for insertion point');
      const container = this.findButtonContainer(runMatch.button, runMatch.root);
      if (container) {
        const addMediaButton = this.findAddMediaButton(container);
        if (addMediaButton && container.contains(addMediaButton)) {
          this.context.logger.debug('Inserting MCP button after Add Media button');
          return { container, insertAfter: addMediaButton, tier: 'primary' };
        }

        if (runMatch.button.tagName.toLowerCase() === 'ms-run-button') {
          const prevSibling = getNonMcpPreviousSibling(runMatch.button);
          if (prevSibling) {
            this.context.logger.debug('Inserting MCP button before Run button (after previous sibling)');
            return { container, insertAfter: prevSibling, tier: 'primary' };
          }
        }

        this.context.logger.debug('Inserting MCP button at beginning of container');
        return { container, insertAfter: null, tier: 'primary' };
      }
    }

    if (options?.primaryOnly) {
      return null;
    }

    // FALLBACK 1: Legacy .prompt-input-wrapper-container within visible composer roots
    for (const root of composerRoots) {
      const candidates = root.matches('.prompt-input-wrapper-container')
        ? [root]
        : Array.from(root.querySelectorAll('.prompt-input-wrapper-container'));
      for (const candidate of candidates) {
        if (!isVisibleCandidate(candidate)) continue;
        const buttonWrappers = Array.from(candidate.querySelectorAll('.button-wrapper')).filter(w =>
          isVisibleCandidate(w),
        );
        if (buttonWrappers.length > 0) {
          const buttonContainer = buttonWrappers[0].parentElement;
          if (buttonContainer && root.contains(buttonContainer) && isVisibleCandidate(buttonContainer)) {
            const lastButtonWrapper = buttonWrappers[buttonWrappers.length - 1];
            this.context.logger.debug('Found prompt input wrapper container (fallback 1 - legacy UI)');
            return { container: buttonContainer, insertAfter: lastButtonWrapper, tier: 'fallback' };
          }
        }
      }
    }

    // FALLBACK 2: .prompt-input-wrapper within (or matching) visible composer roots
    for (const root of composerRoots) {
      const candidates = root.matches('.prompt-input-wrapper')
        ? [root]
        : Array.from(root.querySelectorAll('.prompt-input-wrapper'));
      for (const candidate of candidates) {
        if (!isVisibleCandidate(candidate)) continue;
        const buttonWrappers = Array.from(candidate.querySelectorAll('.button-wrapper')).filter(w =>
          isVisibleCandidate(w),
        );
        if (buttonWrappers.length > 0) {
          const lastButtonWrapper = buttonWrappers[buttonWrappers.length - 1];
          this.context.logger.debug('Found prompt input wrapper (fallback 2)');
          return { container: candidate, insertAfter: lastButtonWrapper, tier: 'fallback' };
        }
        this.context.logger.debug('Found prompt input wrapper (fallback 2)');
        return { container: candidate, insertAfter: null, tier: 'fallback' };
      }
    }

    // FALLBACK 3: .actions-container within visible composer roots
    for (const root of composerRoots) {
      for (const actionsContainer of root.querySelectorAll('.actions-container')) {
        if (!isVisibleCandidate(actionsContainer)) continue;
        this.context.logger.debug('Found actions container inside composer root (fallback 3)');
        return { container: actionsContainer, insertAfter: null, tier: 'fallback' };
      }
    }

    // FALLBACK 4: Visible textarea strictly inside a visible whitelisted composer root
    const fallbackTextareaSelectors = [
      'textarea.textarea[placeholder^="Start typing a prompt"]',
      'textarea.textarea[aria-label="Enter a prompt"]',
      'textarea.textarea',
      'textarea[aria-label]',
      'textarea.chat-input',
      'textarea',
    ];
    for (const selector of fallbackTextareaSelectors) {
      for (const root of composerRoots) {
        for (const ta of root.querySelectorAll(selector)) {
          if (!isVisibleCandidate(ta, { requireLayoutBox: true })) continue;
          const closestRoot = ta.closest(AI_STUDIO_COMPOSER_ROOT_SELECTOR);
          const container =
            closestRoot && root.contains(closestRoot) && isVisibleCandidate(closestRoot)
              ? closestRoot
              : root;
          if (isVisibleCandidate(container)) {
            this.context.logger.debug('Found visible composer container near textarea (fallback 4)');
            return { container, insertAfter: null, tier: 'fallback' };
          }
        }
      }
    }

    this.context.logger.debug('Could not find suitable insertion point for MCP popover');
    return null;
  }

  private injectMCPPopover(insertionPoint: ButtonInsertionPoint): void {
    this.context.logger.debug('Injecting MCP popover into AI Studio interface');

    try {
      // Check if popover already exists
      if (document.getElementById('mcp-button-wrapper') || document.getElementById('mcp-popover-container')) {
        this.context.logger.debug('MCP popover already exists, skipping injection');
        return;
      }

      // Create a button wrapper div to match AI Studio's structure
      const buttonWrapper = document.createElement('div');
      buttonWrapper.className = 'button-wrapper';
      buttonWrapper.id = 'mcp-button-wrapper';

      // Create container for the React component inside the button wrapper
      const reactContainer = document.createElement('div');
      reactContainer.id = 'mcp-popover-container';
      reactContainer.style.display = 'contents'; // Use contents to not interfere with layout

      // Add the React container to the button wrapper
      buttonWrapper.appendChild(reactContainer);

      // Insert at appropriate location and sync inline styles + tier dataset
      this.placeMCPButtonWrapper(buttonWrapper, insertionPoint);

      // Store reference and bind ancestor visibility observer
      this.mcpPopoverContainer = reactContainer;
      this.bindAncestorObserver(buttonWrapper);

      // Render the React MCP Popover using the new architecture
      this.renderMCPPopover(reactContainer);

      this.context.logger.debug('MCP popover injected and rendered successfully');
    } catch (error) {
      this.context.logger.error('Failed to inject MCP popover:', error);
    }
  }

  private renderMCPPopover(container: HTMLElement): void {
    this.context.logger.debug('Rendering MCP popover with new architecture integration');
    const seq = ++this.popoverRenderSeq;

    try {
      // Import React and ReactDOM dynamically to avoid bundling issues
      import('react').then(React => {
        import('react-dom/client').then(ReactDOM => {
          // Import MCPPopover component
          import('../../components/mcpPopover/mcpPopover').then(({ MCPPopover }) => {
            if (
              seq !== this.popoverRenderSeq ||
              container !== this.mcpPopoverContainer ||
              !container.isConnected
            ) {
              return;
            }

            if (this.mcpPopoverRoot) {
              try {
                this.mcpPopoverRoot.unmount();
              } catch {
                // Ignore unmount errors on stale root
              }
              this.mcpPopoverRoot = null;
            }

            // Create state manager with new architecture integration
            const stateManager = this.createToggleStateManager();

            // Create adapter button configuration for AI Studio styling
            const adapterButtonConfig = {
              className: 'mcp-aistudio-button-base',
              contentClassName: 'mcp-aistudio-button-content',
              textClassName: 'mcp-aistudio-button-text',
              activeClassName: 'active'
            };

            // Create root and render
            const root = ReactDOM.createRoot(container);
            this.mcpPopoverRoot = root;
            root.render(
              React.createElement(MCPPopover, {
                toggleStateManager: stateManager,
                adapterButtonConfig: adapterButtonConfig,
                adapterName: this.name
              })
            );

            this.context.logger.debug('MCP popover rendered successfully with AI Studio styling');
          }).catch(error => {
            this.context.logger.error('Failed to load MCPPopover component:', error);
          });
        }).catch(error => {
          this.context.logger.error('Failed to load ReactDOM:', error);
        });
      }).catch(error => {
        this.context.logger.error('Failed to load React:', error);
      });
    } catch (error) {
      this.context.logger.error('Failed to render MCP popover:', error);
    }
  }

  private createToggleStateManager() {
    const context = this.context;
    const adapterName = this.name;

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
    this.reconcileMCPButton();
  }

  /**
   * Check if MCP popover is currently injected
   */
  public isMCPPopoverInjected(): boolean {
    const wrapper = document.getElementById('mcp-button-wrapper');
    const popover = document.getElementById('mcp-popover-container');
    return Boolean(wrapper && wrapper.isConnected && popover && wrapper.contains(popover));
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
    return `aistudio-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`;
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
      this.reconcileMCPButton();
    } catch (error) {
      this.context.logger.error('Error ensuring MCP popover connection:', error);
    }
  }

  // Event handlers - Enhanced for new architecture integration
  onPageChanged?(url: string, oldUrl?: string): void {
    this.context.logger.debug(`AI Studio page changed: from ${oldUrl || 'N/A'} to ${url}`);

    // Update URL tracking
    this.lastUrl = url;

    // Re-inject adapter styles after page navigation
    this.injectAIStudioButtonStyles();

    // Re-check support and reconcile UI if needed
    if (this.sidebarRestoreTimer !== null) {
      clearTimeout(this.sidebarRestoreTimer);
      this.sidebarRestoreTimer = null;
    }
    const stillSupported = this.isSupported();
    if (stillSupported) {
      this.scheduleReconcile(100);

      // Check if sidebar exists and restore it if needed
      this.sidebarRestoreTimer = setTimeout(() => {
        this.sidebarRestoreTimer = null;
        if (this.currentStatus !== 'active') return;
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
    this.context.logger.debug(`AI Studio host changed: from ${oldHost || 'N/A'} to ${newHost}`);

    // Re-check if the adapter is still supported
    const stillSupported = this.isSupported();
    if (!stillSupported) {
      this.context.logger.warn('AI Studio adapter no longer supported on this host/page');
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
    this.context.logger.debug(`Tools detected in AI Studio adapter:`, tools);

    // Forward to tool store
    tools.forEach(tool => {
      this.context.stores.tool?.addDetectedTool?.(tool);
    });
  }
}



export const findChatInputElement = (): HTMLTextAreaElement | null => {
  const findVisibleTextarea = (
    selector: string,
    requireComposerRoot: boolean = false,
  ): HTMLTextAreaElement | null => {
    for (const el of document.querySelectorAll<HTMLTextAreaElement>(selector)) {
      if (!isVisibleCandidate(el, { requireLayoutBox: true })) continue;
      if (requireComposerRoot && !el.closest(AI_STUDIO_COMPOSER_ROOT_SELECTOR)) continue;
      return el;
    }
    return null;
  };

  const specificSelectors: Array<{ selector: string; label: string }> = [
    {
      selector: 'textarea.textarea[placeholder^="Start typing a prompt"]',
      label: '"Start typing a prompt" placeholder',
    },
    {
      selector: 'textarea.textarea[aria-label="Enter a prompt"]',
      label: '"Enter a prompt" aria-label',
    },
    {
      selector: '.prompt-box-container textarea.textarea',
      label: '.prompt-box-container textarea.textarea',
    },
    {
      selector: 'textarea.textarea[placeholder="Type something"]',
      label: '"Type something" placeholder',
    },
    {
      selector: 'textarea.textarea[aria-label="Type something or pick one from prompt gallery"]',
      label: '"Type something or pick one from prompt gallery" aria-label',
    },
    {
      selector: 'textarea[placeholder="Ask follow-up"]',
      label: '"Ask follow-up" placeholder',
    },
    {
      selector: "textarea.textarea[aria-label='Type something or tab to choose an example prompt']",
      label: '"Type something or tab to choose an example prompt" aria-label',
    },
    {
      selector: "textarea.textarea[aria-label='Start typing a prompt']",
      label: '"Start typing a prompt" aria-label',
    },
  ];

  for (const { selector, label } of specificSelectors) {
    // Even stable AI Studio labels can be copied by an extension modal. Keep every
    // candidate inside a known composer root before returning it.
    const match = findVisibleTextarea(selector, true);
    if (match) {
      logger.debug(`Found AiStudio input with ${label}`);
      return match;
    }
  }

  // Generic fallbacks must stay scoped within a whitelisted AI Studio composer root
  const genericAsk = findVisibleTextarea('textarea[placeholder*="Ask"]', true);
  if (genericAsk) {
    logger.debug(`Found AiStudio input with generic "Ask" in placeholder: ${genericAsk.placeholder}`);
    return genericAsk;
  }

  const genericTextarea = findVisibleTextarea('textarea.textarea', true);
  if (genericTextarea) {
    logger.debug('Found AiStudio input with generic textarea.textarea selector inside composer root');
    return genericTextarea;
  }

  logger.debug('Could not find any visible AiStudio chat input textarea');
  return null;
};

/**
 * Wrap content in tool_output tags
 * @param content The content to wrap
 * @returns The wrapped content
 */
export const wrapInToolOutput = (content: string): string => {
  return `<tool_output>\n${content}\n</tool_output>`;
};

/**
 * Format an object as a JSON string
 * @param data The data to format
 * @returns Formatted JSON string
 */
export const formatAsJson = (data: any): string => {
  return JSON.stringify(data, null, 2);
};

/**
 * Insert text into the AiStudio chat input
 * @param text The text to insert
 * @returns True if successful, false otherwise
 */
export const insertTextToChatInput = (text: string): boolean => {
  try {
    const chatInput = findChatInputElement();

    if (chatInput) {
      // Append the text to the existing text in the textarea without doubling leading newlines
      const currentText = chatInput.value;
      const formattedText = currentText
        ? (text.startsWith('\n') ? `${currentText}${text}` : `${currentText}\n\n${text}`)
        : text;
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
      if (valueSetter) {
        valueSetter.call(chatInput, formattedText);
      } else {
        chatInput.value = formattedText;
      }

      // The extension may have captured the result as a chip while the textarea was still empty.
      // Report this physical write so automation can adopt only the payload it just inserted, and
      // can distinguish a pre-existing user draft (previousValue non-empty) from its own write.
      document.dispatchEvent(
        new CustomEvent('mcp:aistudio-composer-write', {
          detail: {
            element: chatInput,
            previousValue: currentText,
            value: formattedText,
            insertedText: text,
          },
        }),
      );

      // Trigger input + change events so Angular / CdkTextareaAutosize updates form state and
      // clears aria-disabled="true" on ms-run-button.
      const inputEvent =
        typeof InputEvent !== 'undefined'
          ? new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text })
          : new Event('input', { bubbles: true });
      chatInput.dispatchEvent(inputEvent);
      chatInput.dispatchEvent(new Event('change', { bubbles: true }));

      // Focus the textarea
      chatInput.focus();

      logger.debug('Appended text to AiStudio chat input');
      return true;
    } else {
      logger.debug('Could not find AiStudio chat input');
      logger.error('Could not find AiStudio chat input textarea');
      return false;
    }
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.debug(`Error inserting text into chat input: ${errorMessage}`);
    logger.error('Error inserting text into chat input:', error);
    return false;
  }
};

/**
 * Insert tool result into the AiStudio chat input
 * @param result The tool result to insert
 * @returns True if successful, false otherwise
 */
export const insertToolResultToChatInput = (result: any): boolean => {
  try {
    // Format the tool result as JSON string
    // const formattedResult = formatAsJson(result);
    // const wrappedResult = wrapInToolOutput(formattedResult);
    if (typeof result !== 'string') {
      result = JSON.stringify(result, null, 2);
      logger.debug('Converted tool result to string format');
    }

    return insertTextToChatInput(result);
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.debug(`Error formatting tool result: ${errorMessage}`);
    logger.error('Error formatting tool result:', error);
    return false;
  }
};

/**
 * Attach a file to the AiStudio input
 * @param file The file to attach
 * @returns Promise that resolves to true if successful
 */
const getAistudioAttachmentNames = (composerRoot: Element | null): string[] => {
  if (!composerRoot) return [];
  const selectors = [
    '.file-preview',
    '.attachment-preview',
    '.media-preview',
    'ms-file-chip',
    'ms-prompt-media-item',
    '[data-test-id*="attachment"]',
    '[data-testid*="attachment"]',
    '[data-test-id*="file-preview"]',
    '[data-testid*="file-preview"]',
    'img[src^="blob:"]',
    'img[src^="data:image/"]',
  ].join(', ');
  const rawMatches = Array.from(composerRoot.querySelectorAll<HTMLElement>(selectors)).filter(el => {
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
    while (parent && parent !== composerRoot) {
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
};

const matchesAistudioAttachmentFileName = (hostLabel: string, fileName: string): boolean => {
  const h = hostLabel.trim().toLowerCase();
  const f = fileName.trim().toLowerCase();
  if (!h || !f) return false;
  if (h === f) return true;
  const escaped = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9._-])${escaped}(?:$|[^a-z0-9._-])`).test(h);
};

const countAistudioMatchingNames = (names: string[], fileName: string): number => {
  let count = 0;
  for (const n of names) {
    if (matchesAistudioAttachmentFileName(n, fileName)) count++;
  }
  return count;
};

const waitForAistudioInputReaction = async (
  composerRoot: Element | null,
  beforeCount: number,
  fileInput: HTMLInputElement,
  inputAssigned: boolean,
  signal?: AbortSignal,
  allowLoadingSignal = true,
  windowMs = 1500,
): Promise<boolean> => {
  const check = () =>
    countAistudioAttachments(composerRoot) > beforeCount ||
    (allowLoadingSignal && hasAistudioAttachmentLoading(composerRoot)) ||
    (inputAssigned && (fileInput.files?.length ?? 0) === 0);
  if (check()) return true;
  const deadline = Date.now() + windowMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    await new Promise(resolve => setTimeout(resolve, 30));
    if (check()) return true;
  }
  return check();
};

const clearAistudioHiddenInput = (fileInput: HTMLInputElement): void => {
  try {
    if (typeof DataTransfer === 'function') {
      fileInput.files = new DataTransfer().files;
    }
    fileInput.value = '';
  } catch {
    // Ignore read-only value errors
  }
};

const tryAttachAistudioHiddenInput = async (
  files: File[],
  composerRoot: Element | null,
  signal?: AbortSignal,
): Promise<number> => {
  if (!composerRoot || typeof DataTransfer !== 'function') return 0;
  const fileInput = composerRoot.querySelector<HTMLInputElement>('input[type="file"]');
  if (!fileInput || fileInput.disabled) return 0;
  try {
    if (files.length === 1 || fileInput.multiple) {
      const beforeCount = countAistudioAttachments(composerRoot);
      const hadLoadingBefore = hasAistudioAttachmentLoading(composerRoot);
      const dt = new DataTransfer();
      for (const f of files) dt.items.add(f);
      fileInput.files = dt.files;
      const inputAssigned = (fileInput.files?.length ?? 0) > 0;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      const reacted = await waitForAistudioInputReaction(composerRoot, beforeCount, fileInput, inputAssigned, signal, !hadLoadingBefore);
      if (!reacted) {
        clearAistudioHiddenInput(fileInput);
        return 0;
      }
      return files.length;
    }
    let attached = 0;
    for (const f of files) {
      if (signal?.aborted) break;
      const beforeCount = countAistudioAttachments(composerRoot);
      const hadLoadingBefore = hasAistudioAttachmentLoading(composerRoot);
      const dt = new DataTransfer();
      dt.items.add(f);
      fileInput.files = dt.files;
      const inputAssigned = (fileInput.files?.length ?? 0) > 0;
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      const allowLoading = attached === 0 && !hadLoadingBefore;
      const reacted = await waitForAistudioInputReaction(composerRoot, beforeCount, fileInput, inputAssigned, signal, allowLoading);
      if (!reacted) {
        clearAistudioHiddenInput(fileInput);
        break;
      }
      attached++;
    }
    return attached;
  } catch {
    return 0;
  }
};

export const attachFileToChatInput = async (
  file: File,
  options?: { signal?: AbortSignal; skipHiddenInput?: boolean },
): Promise<boolean> => {
  try {
    if (options?.signal?.aborted) {
      return false;
    }

    const isApps = isAistudioAppsRoute();
    const chatInput = isApps ? findAistudioAppsInput() : findChatInputElement();
    if (!chatInput) {
      logger.debug('Could not find AI Studio input element for file attachment');
      return false;
    }

    const composerRoot = isApps
      ? findAistudioAppsComposerRoot(chatInput)
      : (chatInput.closest<HTMLElement>('ms-prompt-box, ms-prompt-input-wrapper, .prompt-input-wrapper, .input-container, footer, form') ??
         chatInput.parentElement);

    // Priority 1: scoped hidden input[type="file"] inside active composer with reaction check
    if (!options?.skipHiddenInput) {
      const hiddenOk = await tryAttachAistudioHiddenInput([file], composerRoot, options?.signal);
      if (hiddenOk > 0) {
        logger.debug(`Attached file ${file.name} via scoped hidden input[type="file"]`);
        return true;
      }
    }

    if (options?.signal?.aborted) {
      return false;
    }

    // Priority 2: real dragenter -> dragover -> drop with real DataTransfer
    const beforeCount = countAistudioAttachments(composerRoot);
    if (typeof DataTransfer === 'function') {
      const dt = new DataTransfer();
      dt.items.add(file);

      const makeDragEvent = (type: string): Event => {
        let evt: Event;
        if (typeof DragEvent === 'function') {
          try {
            evt = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
          } catch {
            evt = new Event(type, { bubbles: true, cancelable: true });
          }
        } else {
          evt = new Event(type, { bubbles: true, cancelable: true });
        }
        if (!(evt as any).dataTransfer) {
          Object.defineProperty(evt, 'dataTransfer', { value: dt, configurable: true });
        }
        return evt;
      };

      const dropTarget = composerRoot?.querySelector<HTMLElement>('[data-dropzone], .dropzone, .input-container') ?? chatInput;
      dropTarget.dispatchEvent(makeDragEvent('dragenter'));
      dropTarget.dispatchEvent(makeDragEvent('dragover'));
      const dropEvent = makeDragEvent('drop');
      dropTarget.dispatchEvent(dropEvent);

      if (
        dropEvent.defaultPrevented ||
        countAistudioAttachments(composerRoot) > beforeCount ||
        hasAistudioAttachmentLoading(composerRoot)
      ) {
        logger.debug(`Attached file ${file.name} via real drop event`);
        return true;
      }
    }

    if (options?.signal?.aborted) {
      return false;
    }

    // Priority 3: controlled paste fallback (no clipboard API writes)
    if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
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
      chatInput.dispatchEvent(pasteEvent);

      if (
        pasteEvent.defaultPrevented ||
        countAistudioAttachments(composerRoot) > beforeCount ||
        hasAistudioAttachmentLoading(composerRoot)
      ) {
        logger.debug(`Attached file ${file.name} via controlled paste event`);
        return true;
      }
    }

    logger.debug(`Failed to attach file ${file.name}: no upload handler accepted input/drop/paste`);
    return false;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error(`Error attaching file to AI Studio input: ${errorMessage}`);
    return false;
  }
};

/**
 * Submit the current chat input (equivalent to pressing Enter)
 * @returns True if submission was successful, false otherwise
 */
export const submitChatInput = (
  maxWaitTime = 5000,
  canProceed?: () => boolean,
  onBeforeDispatch?: () => void,
  onBusy?: () => void,
  deferWhenBusy = false,
): Promise<boolean> => {
  return new Promise(resolve => {
    try {
      const chatInput = findChatInputElement();

      if (!chatInput) {
        logger.debug('Could not find chat input to submit');
        resolve(false);
        return;
      }

      if (canProceed && !canProceed()) {
        logger.debug('Submission context changed before AI Studio send');
        resolve(false);
        return;
      }

      // Try to find and check the submit button
      const submitButton = findAistudioSendButton(chatInput);

      if (submitButton) {
        logger.debug(`Found submit button (${submitButton.getAttribute('aria-label') || 'unknown'})`);

        // Function to check if button is enabled and click it
        let loggedDisabled = false;
        const tryClickingButton = (): 'clicked' | 'waiting' | 'failed' => {
          if (canProceed && !canProceed()) {
            logger.debug('Submission context changed while waiting for AI Studio send');
            resolve(false);
            return 'failed';
          }
          const button = findAistudioSendButton(chatInput);
          if (!button) {
            if (deferWhenBusy) return 'waiting';
            logger.debug('Submit button no longer found');
            resolve(false);
            return 'failed';
          }

          if (isAistudioSendButtonEnabled(button)) {
            if (canProceed && !canProceed()) {
              logger.debug('Submission context changed immediately before AI Studio click');
              resolve(false);
              return 'failed';
            }
            // Hand off to the next submission cycle only at the final success action.
            onBeforeDispatch?.();
            logger.debug('Submit button is enabled, clicking it');
            button.click();
            resolve(true);
            return 'clicked';
          } else {
            if (!loggedDisabled) {
              loggedDisabled = true;
              logger.debug('Submit button is disabled, waiting...');
            }
            return 'waiting';
          }
        };

        // Set up a timer to periodically check if the button becomes enabled
        let elapsedTime = 0;
        const checkInterval = 200; // Check every 200ms

        const intervalId = setInterval(() => {
          if (canProceed && !canProceed()) {
            clearInterval(intervalId);
            logger.debug('Submission context changed; aborting AI Studio send wait');
            resolve(false);
            return;
          }
          elapsedTime += checkInterval;

          const result = tryClickingButton();
          if (result !== 'waiting') {
            clearInterval(intervalId);
            return;
          }

          // If we've waited too long, try alternative methods
          if (elapsedTime >= maxWaitTime) {
            clearInterval(intervalId);
            logger.debug(`Button remained disabled for ${maxWaitTime}ms, trying alternative methods`);

            if (canProceed && !canProceed()) {
              logger.debug('Submission context changed before AI Studio fallback');
              resolve(false);
              return;
            }
            if (deferWhenBusy) {
              // The real control stayed disabled. Do not click a disabled control or synthesize
              // Enter; automation persists this send and resumes when the same composer is ready.
              logger.debug('AI Studio send control is busy; deferring submit');
              onBusy?.();
              resolve(false);
              return;
            }
            onBeforeDispatch?.();

            // Method 2: Simulate Enter key press
            logger.debug('Simulating Enter key press as fallback');

            // Focus the textarea first
            chatInput.focus();

            // Create and dispatch keydown event (Enter key)
            const keydownEvent = new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            });

            // Create and dispatch keypress event
            const keypressEvent = new KeyboardEvent('keypress', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            });

            // Create and dispatch keyup event
            const keyupEvent = new KeyboardEvent('keyup', {
              key: 'Enter',
              code: 'Enter',
              keyCode: 13,
              which: 13,
              bubbles: true,
              cancelable: true,
            });

            // Dispatch all events in sequence
            chatInput.dispatchEvent(keydownEvent);
            chatInput.dispatchEvent(keypressEvent);
            chatInput.dispatchEvent(keyupEvent);

            // Try to find and submit a form as a last resort
            const form = chatInput.closest('form');
            if (form) {
              logger.debug('Found form element, submitting it');
              form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
            }

            logger.debug('Attempted all fallback methods to submit chat input');
            resolve(true);
          }
        }, checkInterval);

        // Initial check - maybe it's already enabled
        const initialResult = tryClickingButton();

        // If the button was clicked or the attempt failed, no polling is needed.
        if (initialResult !== 'waiting') {
          clearInterval(intervalId);
        }
      } else {
        if (deferWhenBusy) {
          onBusy?.();
          resolve(false);
          return;
        }
        // If no button found, proceed with alternative methods immediately
        logger.debug('No submit button found, trying alternative methods');

        if (canProceed && !canProceed()) {
          logger.debug('Submission context changed before AI Studio fallback');
          resolve(false);
          return;
        }
        onBeforeDispatch?.();

        // Method 2: Simulate Enter key press
        logger.debug('Simulating Enter key press as fallback');

        // Focus the textarea first
        chatInput.focus();

        // Create and dispatch keydown event (Enter key)
        const keydownEvent = new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        });

        // Create and dispatch keypress event
        const keypressEvent = new KeyboardEvent('keypress', {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        });

        // Create and dispatch keyup event
        const keyupEvent = new KeyboardEvent('keyup', {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        });

        // Dispatch all events in sequence
        chatInput.dispatchEvent(keydownEvent);
        chatInput.dispatchEvent(keypressEvent);
        chatInput.dispatchEvent(keyupEvent);

        // Try to find and submit a form as a last resort
        const form = chatInput.closest('form');
        if (form) {
          logger.debug('Found form element, submitting it');
          form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
        }

        logger.debug('Attempted all methods to submit chat input');
        resolve(true);
      }
    } catch (error: unknown) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.debug(`Error submitting chat input: ${errorMessage}`);
      logger.error('Error submitting chat input:', error);
      resolve(false);
    }
  });
};
