/**
 * Automation Service for MCP SuperAssistant
 * 
 * This service handles the automation features (auto insert, auto submit, auto execute)
 * that were previously part of the legacy adapter system. It integrates with the new
 * Zustand architecture and plugin-based adapter system.
 * 
 * Features:
 * - Auto Insert: Automatically insert function execution results into the current page
 * - Auto Submit: Automatically submit forms after auto-insertion
 * - Auto Execute: Log when tool execution is completed (extensible for future features)
 * 
 * The service listens for 'mcp:tool-execution-complete' events and performs actions
 * based on the current automation state from the user preferences store.
 */

import { useUserPreferences } from '../hooks/useStores';
import type { ComposerSnapshot } from '../plugins/plugin-types';
import { inputChips } from './input-chips';
import {
  getCurrentConversationSessionId,
  isFirstTurnIdMigration,
  isSameConversationContext,
} from '../render_prescript/src/provenance/conversationRoute';
import { getKnownAdvertisedToolNames, isLocalMetaTool } from '../render_prescript/src/utils/metaToolNames';
import { isGeminiHost, markGeminiToolResultSent } from '../render_prescript/src/provenance/geminiTurnGate';
import { isAistudioAppsHost } from '../render_prescript/src/provenance/aistudioAppsTurnGate';
import { countGeminiUserQueries } from '../render_prescript/src/provenance/geminiDom';
import {
  hasNonBrowserToolName,
  isUnknownCatalogReady,
  isUnknownRecoveryDetail,
  markUnknownRecoveryRoundDelivered,
  releaseUnknownRecoveryRound,
  takeUnknownRecoveryAuthority,
  type UnknownCatalogState,
  type UnknownRecoveryAuthority,
  type UnknownRecoveryHost,
} from '../render_prescript/src/recovery/unknownToolPolicy';
import { canAutoRecover, consumeAutoRecovery } from '../render_prescript/src/recovery/geminiRecoveryBudget';
import { showGeminiRecoveryManualEntry } from '../render_prescript/src/recovery/geminiShorthandRecovery';
import { takeGeminiRecoveryAuthority, type GeminiRecoveryAuthority } from '../render_prescript/src/recovery/geminiRecoveryAuthority';
import {
  GEMINI_RECOVERY_INSTRUCTIONS_KEY,
  buildGeminiRecoveryPrompt,
  initializeGeminiShorthandRecovery,
  cleanupGeminiShorthandRecovery,
  isGeminiRecoveryErrorMeta,
  resolveGeminiRecoveryInstructions,
} from './gemini-shorthand-recovery.service';
import {
  DEFAULT_MAX_BATCH_IMAGES,
  MAX_BATCH_IMAGE_BYTES,
  t,
  type ImageSanitizationError,
} from '@extension/shared';
import { resultAttachmentAuthority } from './resultAttachmentAuthority';
import { useCurrentAdapter } from '../hooks/useAdapter';
import { eventBus } from '../events/event-bus';
import {
  abruptlyEndedStreams,
  completedStreams,
  streamingLastUpdated,
  streamingObservers,
} from '../render_prescript/src/observer/streamObserver';
import { preExistingIncompleteBlocks } from '../render_prescript/src/observer/stalledStreamHandler';
import {
  cancelAistudioInFlightWork,
  cancelAistudioSubmission,
  completeAistudioInvocation,
  getAistudioComposerElement,
  getAistudioComposerSnapshot,
  isAistudioDeliveryAuthorized,
  isAistudioHost,
  isAistudioSendControlReady,
  isSameAistudioConversation,
  type AistudioProvenance,
} from '../render_prescript/src/provenance/aistudioTurnGate';
import { createLogger } from '@extension/shared/lib/logger';

// Store references for accessing state outside React components

const logger = createLogger('AutomationService');

let storeRefs: {
  getUserPreferences: (() => Promise<any>) | null;
  getCurrentAdapterState: (() => Promise<any>) | null;
  getEnabledTools: (() => Promise<Set<string>>) | null;
  getAvailableToolNames: (() => Promise<Set<string>>) | null;
  getUnknownCatalogState: (() => Promise<UnknownCatalogState>) | null;
} = {
  getUserPreferences: null,
  getCurrentAdapterState: null,
  getEnabledTools: null,
  getAvailableToolNames: null,
  getUnknownCatalogState: null,
};

// Initialize store access functions
async function initializeStoreAccess() {
  try {
    // Store the store access functions for later use
    storeRefs.getUserPreferences = async () => {
      // Import dynamically to avoid circular dependencies
      const { useUIStore } = await import('../stores/ui.store');
      return useUIStore.getState().preferences;
    };

    storeRefs.getCurrentAdapterState = async () => {
      // Import dynamically to avoid circular dependencies
      const { useAdapterStore } = await import('../stores/adapter.store');
      const adapterState = useAdapterStore.getState();
      const activeAdapterRegistration = adapterState.getActiveAdapter();
      
      const plugin = activeAdapterRegistration?.plugin;
      
      return {
        plugin,
        // Bind methods to maintain proper 'this' context
        insertText: plugin?.insertText ? plugin.insertText.bind(plugin) : null,
        attachFile: plugin?.attachFile ? plugin.attachFile.bind(plugin) : null,
        submitForm: plugin?.submitForm ? plugin.submitForm.bind(plugin) : null,
        isReady: !!plugin && 
                activeAdapterRegistration.status === 'active' && 
                !adapterState.lastAdapterError
      };
    };

    storeRefs.getEnabledTools = async () => {
      const { useToolStore } = await import('../stores/tool.store');
      return new Set(useToolStore.getState().enabledTools);
    };

    storeRefs.getAvailableToolNames = async () => {
      const { useToolStore } = await import('../stores/tool.store');
      return new Set(useToolStore.getState().availableTools.map(tool => tool.name));
    };

    storeRefs.getUnknownCatalogState = async () => {
      const { useToolStore } = await import('../stores/tool.store');
      const { useConnectionStore } = await import('../stores/connection.store');
      const toolState = useToolStore.getState();
      const connState = useConnectionStore.getState();
      return {
        catalogListVerified: toolState.catalogListVerified,
        enablementLoadedOk: toolState.enablementLoadedOk,
        isLoadingEnablement: toolState.isLoadingEnablement,
        isRefreshingCatalog: toolState.isRefreshingCatalog,
        catalogRevision: toolState.catalogRevision,
        connected: connState.status === 'connected',
      };
    };

    logger.debug('[AutomationService] Store access functions initialized');
  } catch (error) {
    logger.error('[AutomationService] Error initializing store access:', error);
  }
}

// Type definitions for automation events
export interface ToolExecutionCompleteDetail {
  result?: string;
  isFileAttachment?: boolean;
  file?: File;
  fileName?: string;
  confirmationText?: string;
  skipAutoInsertCheck?: boolean;
  callId?: string;
  functionName?: string;
  /** AI Studio: proof that the card belongs to the current submission cycle. */
  provenance?: AistudioProvenance | null;
  /** AI Studio: stable identity of the actual tool invocation that produced this result. */
  invocationId?: string | null;
  /** Page URL when tool execution started (used to reject stale results after chat switches). */
  originHref?: string;
  /** Turn-gate session id captured when tool execution started. */
  turnSessionId?: number | null;
  attachmentCount?: number;
  attachmentNames?: string[];
  imageSanitizationErrors?: ImageSanitizationError[];
  cardId?: string;
  manual?: boolean;
}

export interface AutomationState {
  autoInsert: boolean;
  autoSubmit: boolean;
  autoExecute: boolean;
  autoInsertDelay: number;
  autoSubmitDelay: number;
  autoExecuteDelay: number;
  autoDiscovery: boolean; // Auto-run discovery meta-tools (get_tool_schema/tool_lookup) even when autoExecute is off
}

/**
 * A real, already-inserted AI Studio result whose composer send control was busy. This is
 * page-scoped state only: it holds the exact composer, the draft it must still contain, and the
 * invocations it represents. It is cancelled on any scope/setting/enablement change and removed
 * after one successful click (or one definitive failure).
 */
interface DeferredSubmit {
  details: Set<ToolExecutionCompleteDetail>;
  invocationIds: Set<string>;
  composer: HTMLElement;
  container: HTMLElement;
  expectedDraft: string;
  conversation: string;
  observer: MutationObserver;
  interval: number;
  inputListener: (event: Event) => void;
  attempting: boolean;
  cancelled: boolean;
}

/**
 * Automation Service Class
 * Handles all automation logic for MCP tool execution results
 */
export class AutomationService {
  private static instance: AutomationService | null = null;
  private isInitialized = false;
  private eventListener: ((event: Event) => void) | null = null;
  private composerWriteListener: ((event: Event) => void) | null = null;
  private chipCaptureListener: ((event: Event) => void) | null = null;
  // Coalesced auto-submit: one message can produce N tool results (multi-call).
  // We submit ONCE after the whole batch settles instead of once per result.
  private pendingSubmitTimer: number | null = null;
  private submitDeferStart = 0;
  private submitBatchGeneration = 0;
  private submitBatchResetGeneration = 0;
  private pendingInserts = new Set<ToolExecutionCompleteDetail>();
  private activeSubmitPromise: Promise<unknown> | null = null;
  private submitBatchComposerSnapshot: ComposerSnapshot | null = null;
  private submitBatchOriginHref: string | null = null;
  private submitBatchSessionId: number | null = null;
  private submitBatchStartedOnPlayground = false;
  private abortedEditedComposer: { href: string; input: HTMLElement; sessionId: number | null } | null = null;
  // Exact card IDs that produced a result in this batch. Sibling segments retain their own state.
  private submitBatchCardIds = new Set<string>();
  // Store subscriptions keep renderer-visible enablement/automation state synchronous with the UI.
  private storeUnsubscribers: Array<() => void> = [];
  // A cancelled effect must stay cancelled even if a setting/tool is toggled back on in the same
  // tick (e.g. Disable All then quick re-enable while an adapter is still polling).
  private cancelledContexts = new WeakSet<ToolExecutionCompleteDetail>();
  private activeEffects = new Map<ToolExecutionCompleteDetail, 'insert' | 'submit'>();
  private trackedContexts = new Set<ToolExecutionCompleteDetail>();
  private unknownAuthorities = new WeakMap<ToolExecutionCompleteDetail, UnknownRecoveryAuthority>();
  // AI Studio logical delivery: one insert/submit per actual invocation, even if a remount or the
  // page redisplay path dispatches the same completion several times. Keyed by the renderer's
  // invocation id (page session + turn identity + call id), never by DOM card id.
  private invocationStates = new Map<string, { status: 'claimed' | 'delivered'; at: number }>();
  private loggedDuplicateInvocations = new Set<string>();
  // A single scoped deferred send for the active AI Studio composer. One record, one observer and
  // one readiness tick; multiple late results in the same batch add their invocations to it.
  private deferredSubmit: DeferredSubmit | null = null;
  // Draft captured immediately after each successful insert. A busy wait must pin this value, not
  // the (possibly user-edited) composer value read five seconds later.
  private insertedSnapshots = new Map<
    string,
    {
      draft: string;
      element: HTMLElement;
      conversation: string;
      /** Chip-captured result: logical insert returned before the physical textarea write. */
      pendingChip?: boolean;
      /** Exact payload of the chip-captured result, used to adopt only our own physical write. */
      insertedText?: string;
    }
  >();
  /** Chip captures reported by the AI Studio adapter, matched to the next logical insert. */
  private pendingChipCaptures: Array<{ element: HTMLElement; text: string }> = [];
  /** Composer values the extension itself wrote; a chip capture may extend these, never a user draft. */
  private ownedComposerValues = new WeakMap<HTMLElement, Set<string>>();
  // All results that belong to the coalesced submit currently being attempted. If it turns busy,
  // every already-inserted result in the composer is part of the one deferred send.
  private submitBatchDetails = new Set<ToolExecutionCompleteDetail>();
  // Image attachment batch state (shared across parallel call_ids in the same turn)
  private retryAttachmentsListener: ((event: Event) => void) | null = null;
  private submitBatchBaselineCount: number | null = null;
  private submitBatchBaselineImageNames: string[] | null = null;
  private submitBatchExpectedAddedCount = 0;
  private submitBatchImageBytes = 0;
  private submitBatchAttachmentFailed = false;
  private submitBatchAttachmentBlocked = false;
  private submitBatchAbortController: AbortController | null = null;
  private submitBatchUsedImageNames = new Set<string>();
  private submitBatchFailedRetryKeys = new Set<string>();
  private submitBatchImageItems = new Map<
    string,
    {
      detail: ToolExecutionCompleteDetail;
      items: Array<{ index: number; originalName: string; targetName: string; file: File; status: 'pending' | 'attached' | 'failed' }>;
    }
  >();
  private submitBatchRetryAttachedCount = 0;
  private submitBatchRetryBaseline: number | null = null;
  private submitBatchReadyRetryCount = 0;
  private imageAttachQueue: Promise<void> = Promise.resolve();
  private imageDeliveryKeys = new Map<string, number>();
  private pendingRetryContexts = new Map<string, { detail: ToolExecutionCompleteDetail; generation: number; batchActive: boolean }>();

  // Private constructor for singleton pattern
  private constructor() {}

  /**
   * Get the singleton instance of AutomationService
   */
  public static getInstance(): AutomationService {
    if (!AutomationService.instance) {
      AutomationService.instance = new AutomationService();
    }
    return AutomationService.instance;
  }

  /**
   * Initialize the automation service
   * Sets up event listeners and integrates with the store system
   */
  public async initialize(): Promise<void> {
    if (this.isInitialized) {
      logger.debug('[AutomationService] Already initialized, skipping');
      return;
    }

    logger.debug('[AutomationService] Initializing automation service');

    // Initialize store access functions
    await initializeStoreAccess();

    // Set up event listener for tool execution completion
    this.setupToolExecutionListener();
    initializeGeminiShorthandRecovery();

    // Listen for MCP state changes to update automation availability
    this.setupMCPStateListener();

    // Expose initial automation state to window for render_prescript access
    await this.setupStoreSubscriptions();
    await this.exposeAutomationStateToWindow();

    this.isInitialized = true;
    logger.debug('[AutomationService] Automation service initialized successfully');
  }

  /**
   * Clean up the automation service
   * Removes event listeners and cleans up resources
   */
  public cleanup(): void {
    if (!this.isInitialized) {
      return;
    }

    logger.debug('[AutomationService] Cleaning up automation service');

    // Remove DOM event listener
    if (this.eventListener) {
      document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
      this.eventListener = null;
    }
    if (this.composerWriteListener) {
      document.removeEventListener('mcp:aistudio-composer-write', this.composerWriteListener);
      this.composerWriteListener = null;
    }
    if (this.chipCaptureListener) {
      document.removeEventListener('mcp:aistudio-chip-captured', this.chipCaptureListener);
      this.chipCaptureListener = null;
    }
    if (this.retryAttachmentsListener) {
      document.removeEventListener('mcp:retry-attachments', this.retryAttachmentsListener);
      this.retryAttachmentsListener = null;
    }
    this.imageDeliveryKeys.clear();
    this.pendingRetryContexts.clear();

    // Drop any delayed submit so a torn-down page cannot submit into a later conversation.
    this.resetCoalescedSubmitState(true);
    this.pendingInserts.clear();
    this.activeSubmitPromise = null;
    this.abortedEditedComposer = null;
    this.storeUnsubscribers.forEach(unsubscribe => unsubscribe());
    this.storeUnsubscribers = [];
    this.activeEffects.clear();
    this.trackedContexts.clear();
    this.cancelDeferredSubmit('service cleanup');
    this.insertedSnapshots.clear();
    this.pendingChipCaptures = [];
    this.ownedComposerValues = new WeakMap();
    this.submitBatchDetails.clear();
    this.invocationStates.clear();
    this.loggedDuplicateInvocations.clear();

    this.isInitialized = false;
    if (typeof window !== 'undefined') {
      delete (window as any).__mcpUnknownCatalogState;
      delete (window as any).__mcpAvailableToolNames;
      delete (window as any).__mcpToolEnablement;
    }
    cleanupGeminiShorthandRecovery();
    logger.debug('[AutomationService] Automation service cleaned up');
  }

  /**
   * Set up the main event listener for tool execution completion
   */
  private setupToolExecutionListener(): void {
    // Remove existing listener if any
    if (this.eventListener) {
      document.removeEventListener('mcp:tool-execution-complete', this.eventListener);
    }

    // Create new event listener
    this.eventListener = (event: Event) => {
      this.handleToolExecutionComplete(event as CustomEvent<ToolExecutionCompleteDetail>);
    };

    // Add event listener to document
    document.addEventListener('mcp:tool-execution-complete', this.eventListener);
    if (this.composerWriteListener) {
      document.removeEventListener('mcp:aistudio-composer-write', this.composerWriteListener);
    }
    this.composerWriteListener = (event: Event) => this.handlePhysicalComposerWrite(event);
    document.addEventListener('mcp:aistudio-composer-write', this.composerWriteListener);
    if (this.chipCaptureListener) {
      document.removeEventListener('mcp:aistudio-chip-captured', this.chipCaptureListener);
    }
    this.chipCaptureListener = (event: Event) => this.handleChipCaptured(event);
    document.addEventListener('mcp:aistudio-chip-captured', this.chipCaptureListener);
    if (this.retryAttachmentsListener) {
      document.removeEventListener('mcp:retry-attachments', this.retryAttachmentsListener);
    }
    this.retryAttachmentsListener = (event: Event) => {
      void this.handleRetryAttachmentsEvent(event as CustomEvent<ToolExecutionCompleteDetail>);
    };
    document.addEventListener('mcp:retry-attachments', this.retryAttachmentsListener);
    logger.debug('[AutomationService] Tool execution event listener registered');
  }

  /**
   * Keep the renderer's synchronous view of preferences/enablement in sync. Tool enablement must
   * be visible immediately (not after an async microtask) so Disable All can stop a queued click.
   */
  private async setupStoreSubscriptions(): Promise<void> {
    if (this.storeUnsubscribers.length > 0) return;
    try {
      const { useUIStore } = await import('../stores/ui.store');
      const { useToolStore } = await import('../stores/tool.store');
      const { useConnectionStore } = await import('../stores/connection.store');

      const publishToolEnablement = (enabled: Set<string>, available: Array<{ name: string }>) => {
        const toolState = useToolStore.getState();
        const connState = useConnectionStore.getState();
        (window as any).__mcpToolEnablement = Array.from(enabled);
        (window as any).__mcpAvailableToolNames = available.map(tool => tool.name);
        (window as any).__mcpUnknownCatalogState = {
          catalogListVerified: toolState.catalogListVerified,
          enablementLoadedOk: toolState.enablementLoadedOk,
          isLoadingEnablement: toolState.isLoadingEnablement,
          isRefreshingCatalog: toolState.isRefreshingCatalog,
          catalogRevision: toolState.catalogRevision,
          connected: connState.status === 'connected',
        } satisfies UnknownCatalogState;
      };
      publishToolEnablement(useToolStore.getState().enabledTools, useToolStore.getState().availableTools);
      let previousEnabled = new Set(useToolStore.getState().enabledTools);
      let previousPreferences: any = useUIStore.getState().preferences;

      this.storeUnsubscribers.push(
        useUIStore.subscribe(state => {
          const preferences: any = state.preferences;
          const autoInsertOff = previousPreferences?.autoInsert && !preferences?.autoInsert;
          const autoSubmitOff = previousPreferences?.autoSubmit && !preferences?.autoSubmit;
          const autoExecuteOff = previousPreferences?.autoExecute && !preferences?.autoExecute;
          if (autoInsertOff) this.cancelActiveEffects('insert');
          if (autoSubmitOff) this.cancelActiveEffects('submit');
          // A switch turning off cancels work that was already in flight; re-enabling must not
          // resurrect a result that started under the old setting.
          if ((autoInsertOff || autoSubmitOff || autoExecuteOff) && isAistudioHost()) {
            cancelAistudioSubmission();
          }
          previousPreferences = preferences;
          void this.exposeAutomationStateToWindow();
        }),
      );
      this.storeUnsubscribers.push(
        useToolStore.subscribe(state => {
          const disabledSomething = Array.from(previousEnabled).some(name => !state.enabledTools.has(name));
          if (disabledSomething && state.enabledTools.size === 0 && isAistudioHost()) cancelAistudioSubmission();
          if (disabledSomething) {
            this.cancelActiveEffects();
            if (isAistudioHost()) cancelAistudioInFlightWork();
          }
          previousEnabled = new Set(state.enabledTools);
          publishToolEnablement(state.enabledTools, state.availableTools);
          void this.exposeAutomationStateToWindow();
        }),
      );
      this.storeUnsubscribers.push(
        useConnectionStore.subscribe(() => {
          const toolState = useToolStore.getState();
          publishToolEnablement(toolState.enabledTools, toolState.availableTools);
          void this.exposeAutomationStateToWindow();
        }),
      );
    } catch (error) {
      logger.error('[AutomationService] Error setting up store subscriptions:', error);
    }
  }

  /**
   * Set up listener for MCP state changes
   */
  private setupMCPStateListener(): void {
    // Listen for MCP connection state changes via the event bus
    eventBus.on('connection:status-changed', ({ status }) => {
      logger.debug('[AutomationService] MCP connection status changed:', status);
      // Could add logic here to disable automation when MCP is disconnected
    });
  }

  /**
   * Claim a logical AI Studio delivery before any async effect starts. A duplicate completion for
   * the same invocation is dropped on arrival, not merely deduped at the final send.
   */
  private getLogicalDeliveryKey(
    detail: ToolExecutionCompleteDetail,
    originHref: string,
    originSessionId: number | null,
  ): string | null {
    if (detail.invocationId) return detail.invocationId;
    if (detail.cardId && detail.callId && !detail.skipAutoInsertCheck) {
      const session = originSessionId ?? 'none';
      return `card:${originHref}|${session}|${detail.cardId}|${detail.callId}`;
    }
    return null;
  }

  private claimInvocationDelivery(invocationId?: string | null): boolean {
    if (!invocationId) return true;
    const now = Date.now();
    for (const [id, state] of this.invocationStates) {
      if (now - state.at > 30 * 60 * 1000) this.invocationStates.delete(id);
    }
    if (this.invocationStates.has(invocationId)) {
      if (!this.loggedDuplicateInvocations.has(invocationId)) {
        this.loggedDuplicateInvocations.add(invocationId);
        logger.debug('[AutomationService] Duplicate logical delivery ignored', { invocationId });
      }
      return false;
    }
    this.invocationStates.set(invocationId, { status: 'claimed', at: now });
    return true;
  }

  private markInvocationDelivered(invocationId?: string | null): void {
    if (!invocationId) return;
    const state = this.invocationStates.get(invocationId);
    if (state) {
      state.status = 'delivered';
      state.at = Date.now();
    }
  }

  /** Adapter reported that a result was captured as a chip (no textarea write yet). */
  private handleChipCaptured(event: Event): void {
    if (!isAistudioHost()) return;
    const detail = (event as CustomEvent).detail as { element?: HTMLElement; text?: string } | undefined;
    if (!detail?.element || typeof detail.text !== 'string') return;
    this.pendingChipCaptures.push({ element: detail.element, text: detail.text });
    if (this.pendingChipCaptures.length > 20) this.pendingChipCaptures.shift();
  }

  private isOwnedComposerValue(element: HTMLElement, draft: string): boolean {
    return this.ownedComposerValues.get(element)?.has(draft) ?? false;
  }

  /** Pin the exact composer content produced by a successful insert, before any busy wait. */
  private captureInsertedComposer(detail: ToolExecutionCompleteDetail): void {
    if (!isAistudioHost() || !detail.invocationId) return;
    const snapshot = getAistudioComposerSnapshot();
    const element = snapshot?.element ?? getAistudioComposerElement();
    if (!element) return;
    const draft = snapshot ? this.normalizeDraft(snapshot.draft) : '';
    const resultText = this.normalizeDraft(String(detail.result ?? ''));

    const chipIndex = this.pendingChipCaptures.findIndex(
      item => item.element === element && this.normalizeDraft(item.text) === resultText,
    );
    const chipCapture = chipIndex >= 0 ? this.pendingChipCaptures[chipIndex] : null;
    if (chipIndex >= 0) this.pendingChipCaptures.splice(chipIndex, 1);

    // A chip may extend an empty composer or one the extension already wrote. A pre-existing or
    // edited user draft is not owned and must stay for a manual send.
    const chipBaseOwned = draft === '' || this.isOwnedComposerValue(element, draft);
    this.insertedSnapshots.set(detail.invocationId, {
      draft,
      element,
      conversation: this.currentConversation(),
      pendingChip: !!chipCapture && chipBaseOwned,
      insertedText: chipCapture && chipBaseOwned ? resultText : undefined,
    });
  }

  /**
   * The AI Studio adapter physically merged a payload into the textarea (chip flush or raw insert).
   * Adopt it only for a chip capture whose pre-flush composer was empty or extension-owned and whose
   * payload contains this invocation's result. A pre-existing/edited user draft never matches and
   * stays manual.
   */
  private handlePhysicalComposerWrite(event: Event): void {
    if (!isAistudioHost()) return;
    const detail = (event as CustomEvent).detail as
      | { element?: HTMLElement; previousValue?: string; value?: string; insertedText?: string }
      | undefined;
    const element = detail?.element;
    if (!element) return;
    const previous = this.normalizeDraft(String(detail?.previousValue ?? ''));
    const value = this.normalizeDraft(String(detail?.value ?? ''));
    const physicalPayload = this.normalizeDraft(String(detail?.insertedText ?? ''));

    const previousOwned = previous === '' || this.isOwnedComposerValue(element, previous);
    let owned = this.ownedComposerValues.get(element);
    if (!owned) {
      owned = new Set();
      this.ownedComposerValues.set(element, owned);
    }
    if (value && previousOwned) {
      owned.add(value);
      if (owned.size > 20) {
        const oldest = owned.values().next().value;
        if (oldest) owned.delete(oldest);
      }
    }

    for (const captured of this.insertedSnapshots.values()) {
      if (!captured.pendingChip || captured.element !== element) continue;
      if (previous !== captured.draft) continue;
      if (!captured.insertedText || !physicalPayload.includes(captured.insertedText)) continue;
      captured.draft = value;
      captured.pendingChip = false;
      logger.debug('[AutomationService] Adopted extension chip flush into composer snapshot');
    }
  }

  private currentConversation(): string {
    return typeof location !== 'undefined' ? `${location.origin}${location.pathname}` : '';
  }

  /** The composer still contains exactly what the extension inserted, in the same conversation. */
  private isComposerStillInserted(detail: ToolExecutionCompleteDetail): boolean {
    if (!isAistudioHost() || !detail.invocationId) return true;
    const captured = this.insertedSnapshots.get(detail.invocationId);
    if (!captured) return true;
    if (!captured.element.isConnected) return false;
    if (!isSameAistudioConversation(captured.conversation, detail.provenance, detail.invocationId)) return false;
    return this.normalizeDraft(this.composerValue(captured.element)) === captured.draft;
  }

  private composerValue(element: HTMLElement): string {
    return element.tagName === 'TEXTAREA' || element.tagName === 'INPUT'
      ? (element as HTMLTextAreaElement).value
      : element.textContent ?? '';
  }

  private normalizeDraft(text: string): string {
    return text.replace(/\r\n?/g, '\n').trim();
  }

  private cancelDeferredSubmit(reason: string): void {
    const record = this.deferredSubmit;
    if (!record) return;
    record.cancelled = true;
    record.observer.disconnect();
    window.clearInterval(record.interval);
    record.composer.removeEventListener('input', record.inputListener);
    record.composer.removeEventListener('beforeinput', record.inputListener);
    for (const id of record.invocationIds) this.insertedSnapshots.delete(id);
    this.deferredSubmit = null;
    // Transition-only diagnostic; the readiness observer/tick never logs per poll.
    logger.debug('[AutomationService] Deferred AI Studio send cancelled', {
      reason,
      pendingInvocations: record.invocationIds.size,
    });
  }

  private isDeferredScopeValid(record: DeferredSubmit): boolean {
    if (!isAistudioHost() || record.cancelled) return false;
    const sampleDetail = record.details.values().next().value as ToolExecutionCompleteDetail | undefined;
    if (!isSameAistudioConversation(record.conversation, sampleDetail?.provenance, sampleDetail?.invocationId)) {
      return false;
    }
    if (!record.composer.isConnected) return false;
    if (this.normalizeDraft(this.composerValue(record.composer)) !== record.expectedDraft) return false;

    for (const detail of record.details) {
      if (!isAistudioDeliveryAuthorized(detail.provenance, detail.invocationId, detail.callId)) return false;
      if (!this.isEffectContextValidSync(detail, 'submit')) return false;
    }
    return true;
  }

  /**
   * Persist one scoped deferred send for the active composer. The first busy attempt has already
   * inserted the result; this record only waits for the same composer's real send control to become
   * usable, then dispatches once. It never types, clicks a disabled control, or sends a changed draft.
   */
  private queueDeferredSubmit(
    detail: ToolExecutionCompleteDetail,
    batchDetails: ToolExecutionCompleteDetail[] = [],
  ): void {
    if (!isAistudioHost() || !detail.invocationId) return;
    const captured = this.insertedSnapshots.get(detail.invocationId);
    if (!captured || captured.pendingChip) return;
    const conversation = this.currentConversation();
    if (!isSameAistudioConversation(captured.conversation, detail.provenance, detail.invocationId)) return;
    if (!captured.element.isConnected) return;
    if (this.normalizeDraft(this.composerValue(captured.element)) !== captured.draft) {
      // The user edited the composer during the busy wait. Never pin/send that draft.
      logger.debug('[AutomationService] Deferred send skipped: composer changed after insert');
      return;
    }
    const expectedDraft = captured.draft;
    if (!expectedDraft) return;
    const container = (captured.element.closest(
      '.prompt-box-container, ms-prompt-box, .prompt-input-wrapper, .input-area-container',
    ) ?? captured.element.parentElement) as HTMLElement | null;
    if (!container) return;

    const detailsToAdd = new Set<ToolExecutionCompleteDetail>([detail]);
    for (const item of batchDetails) {
      if (!item.invocationId || item === detail) continue;
      const itemSnapshot = this.insertedSnapshots.get(item.invocationId);
      if (!itemSnapshot || itemSnapshot.element !== captured.element) continue;
      if (!isAistudioDeliveryAuthorized(item.provenance, item.invocationId, item.callId)) continue;
      detailsToAdd.add(item);
    }
    for (const item of detailsToAdd) {
      if (!isAistudioDeliveryAuthorized(item.provenance, item.invocationId, item.callId)) return;
      if (!this.isEffectContextValidSync(item, 'submit')) return;
    }

    if (this.deferredSubmit) {
      const existing = this.deferredSubmit;
      if (
        !existing.cancelled &&
        existing.composer === captured.element &&
        isSameAistudioConversation(existing.conversation, detail.provenance, detail.invocationId)
      ) {
        // Another late result landed in the same composer before the send control recovered.
        // One send will carry all of them; keep a single readiness observer and one invocation set.
        for (const item of detailsToAdd) {
          existing.details.add(item);
          if (item.invocationId) existing.invocationIds.add(item.invocationId);
        }
        existing.expectedDraft = expectedDraft;
        logger.debug('[AutomationService] Added late result(s) to the deferred AI Studio send', {
          pendingInvocations: existing.invocationIds.size,
        });
        void this.maybeAttemptDeferredSubmit();
        return;
      }
      this.cancelDeferredSubmit('composer changed while waiting');
    }

    const observer = new MutationObserver(() => {
      void this.maybeAttemptDeferredSubmit();
    });
    observer.observe(container, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['disabled', 'aria-disabled', 'class'],
    });

    const invocationIds = new Set<string>();
    for (const item of detailsToAdd) if (item.invocationId) invocationIds.add(item.invocationId);
    const inputListener = (event: Event) => {
      if (event.isTrusted || this.normalizeDraft(this.composerValue(captured.element)) !== record.expectedDraft) {
        this.cancelDeferredSubmit('composer edited');
      }
    };
    const record: DeferredSubmit = {
      details: detailsToAdd,
      invocationIds,
      composer: captured.element,
      container,
      expectedDraft,
      conversation,
      observer,
      interval: window.setInterval(() => {
        void this.maybeAttemptDeferredSubmit();
      }, 250),
      inputListener,
      attempting: false,
      cancelled: false,
    };
    captured.element.addEventListener('input', inputListener);
    captured.element.addEventListener('beforeinput', inputListener);
    this.deferredSubmit = record;
    logger.debug('[AutomationService] Deferred AI Studio send queued until the composer is ready', {
      pendingInvocations: invocationIds.size,
    });
    void this.maybeAttemptDeferredSubmit();
  }

  private async maybeAttemptDeferredSubmit(): Promise<void> {
    const record = this.deferredSubmit;
    if (!record || record.cancelled || record.attempting) return;
    if (!this.isDeferredScopeValid(record)) {
      this.cancelDeferredSubmit('scope/settings/composer changed');
      return;
    }
    if (!isAistudioSendControlReady(record.composer)) return;

    record.attempting = true;
    try {
      const adapterState = await storeRefs.getCurrentAdapterState?.();
      if (!record || record.cancelled || this.deferredSubmit !== record) return;
      if (!adapterState?.isReady || !adapterState.plugin || !adapterState.submitForm) return;
      if (!this.isDeferredScopeValid(record)) {
        this.cancelDeferredSubmit('scope changed before deferred retry');
        return;
      }

      let busy = false;
      let success = false;
      try {
        success = await adapterState.submitForm({
          canProceed: () =>
            this.deferredSubmit === record &&
            this.isDeferredScopeValid(record) &&
            Array.from(record.details).every(item => this.isEffectContextValidSync(item, 'submit')),
          deferWhenBusy: true,
          submissionKind: 'tool-result',
          onBusy: () => {
            busy = true;
          },
        });
      } catch (error) {
        logger.warn('[AutomationService] Deferred AI Studio submit failed:', error);
        this.cancelDeferredSubmit('deferred submit error');
        return;
      }

      if (success) {
        const completedIds = Array.from(record.invocationIds);
        const completedDetails = Array.from(record.details);
        this.cancelDeferredSubmit('sent');
        for (const id of completedIds) completeAistudioInvocation(id);
        for (const item of completedDetails) this.markInvocationDelivered(item.invocationId);
        logger.debug('[AutomationService] Deferred AI Studio send completed', {
          sentInvocations: completedIds.length,
        });
      } else if (!busy) {
        this.cancelDeferredSubmit('deferred send failed');
      }
      // busy: keep the same record; the observer/tick resumes when the control is usable.
    } finally {
      if (this.deferredSubmit === record) record.attempting = false;
    }
  }

  /** A direct successful submit already sent the composer; retire any waiting record exactly once. */
  private finishDeferredAsSentByDirect(detail: ToolExecutionCompleteDetail): void {
    const record = this.deferredSubmit;
    if (!record) return;
    const captured = detail.invocationId ? this.insertedSnapshots.get(detail.invocationId) : undefined;
    if (captured && captured.element !== record.composer) return;
    const ids = Array.from(record.invocationIds);
    const details = Array.from(record.details);
    this.cancelDeferredSubmit('sent by direct submit');
    for (const id of ids) completeAistudioInvocation(id);
    for (const item of details) this.markInvocationDelivered(item.invocationId);
  }

  /**
   * Main handler for tool execution completion events
   */
  private async handleToolExecutionComplete(event: CustomEvent<ToolExecutionCompleteDetail>): Promise<void> {
    if (!event.detail) {
      logger.warn('[AutomationService] Tool execution complete event received without detail');
      return;
    }

    const detail = event.detail;
    // Track the result from its arrival so a Disable All (or flag off) can cancel even an effect
    // that has not started its delay yet; a later re-enable cannot resurrect this context.
    this.trackedContexts.add(detail);
    logger.debug('[AutomationService] Tool execution complete event received:', detail);

    // One logical delivery per actual invocation (or Gemini cardId+callId). Runs before any await
    // so two duplicate completion events cannot race and insert text or images twice.
    const earlyHref = typeof window !== 'undefined' ? window.location.href : '';
    const earlyOriginHref = detail.originHref || earlyHref;
    const earlySessionId =
      detail.turnSessionId !== undefined ? detail.turnSessionId : getCurrentConversationSessionId();
    const logicalDeliveryKey = this.getLogicalDeliveryKey(detail, earlyOriginHref, earlySessionId);
    if (!this.claimInvocationDelivery(logicalDeliveryKey)) return;

    // Recovery authorization is private: the renderer recorded it against this exact event object.
    const recoveryAuthority = takeGeminiRecoveryAuthority(detail);
    const wasUnknownDetail = isUnknownRecoveryDetail(detail);
    const unknownAuthority = takeUnknownRecoveryAuthority(detail);
    if (wasUnknownDetail && !unknownAuthority) {
      logger.debug('[AutomationService] Dropping replayed unknown-tool recovery event');
      return;
    }
    const releaseAutoUnknown = () => {
      if (
        unknownAuthority?.mode === 'auto' &&
        unknownAuthority.chainKey &&
        unknownAuthority.roundKey &&
        unknownAuthority.holderId
      ) {
        releaseUnknownRecoveryRound(
          unknownAuthority.chainKey,
          unknownAuthority.roundKey,
          unknownAuthority.holderId,
        );
      }
    };
    let unknownDelivered = false;
    if (unknownAuthority) {
      if (
        detail.functionName !== unknownAuthority.toolName ||
        detail.callId !== unknownAuthority.callId ||
        (detail.invocationId ?? null) !== (unknownAuthority.invocationId ?? null) ||
        detail.result !== unknownAuthority.resultText
      ) {
        logger.debug('[AutomationService] Dropping tampered unknown-tool recovery detail');
        releaseAutoUnknown();
        return;
      }
      try {
        Object.defineProperties(detail, {
          result: { value: unknownAuthority.resultText, writable: false, configurable: false, enumerable: true },
          functionName: { value: unknownAuthority.toolName, writable: false, configurable: false, enumerable: true },
        });
      } catch {
        // Ignore if already non-configurable
      }
      this.unknownAuthorities.set(detail, unknownAuthority);
    } else if ((isAistudioHost() || isAistudioAppsHost() || isGeminiHost()) && detail.functionName) {
      const enabledTools = await storeRefs.getEnabledTools?.();
      const availableTools = await storeRefs.getAvailableToolNames?.();
      const isMeta = isLocalMetaTool(
        detail.functionName,
        availableTools && availableTools.size > 0 ? availableTools : enabledTools,
      );
      if (
        !isMeta &&
        !detail.functionName.startsWith('browser_') &&
        availableTools &&
        availableTools.size > 0 &&
        !availableTools.has(detail.functionName) &&
        (!enabledTools || !enabledTools.has(detail.functionName))
      ) {
        logger.debug('[AutomationService] Dropping unauthorized unknown-tool completion on guarded host', {
          functionName: detail.functionName,
        });
        return;
      }
    }

    const arrivalHref = typeof window !== 'undefined' ? window.location.href : '';
    const originHref = detail.originHref || arrivalHref;
    const originSessionId =
      detail.turnSessionId !== undefined ? detail.turnSessionId : getCurrentConversationSessionId();
    if (detail.provenance?.host === 'aistudio' && !isAistudioHost()) {
      logger.debug('[AutomationService] Dropping AI Studio Playground result after leaving Playground');
      releaseAutoUnknown();
      return;
    }
    if (
      !detail.provenance &&
      detail.originHref &&
      arrivalHref &&
      !isSameConversationContext(detail.originHref, arrivalHref, originSessionId)
    ) {
      logger.debug('[AutomationService] Dropping tool result from abandoned conversation', {
        originHref: detail.originHref,
        currentHref: arrivalHref,
      });
      releaseAutoUnknown();
      return;
    }

    this.pendingInserts.add(detail);
    try {
      // Get current automation state from user preferences
      const automationState = await this.getAutomationState();
      
      if (!automationState) {
        logger.debug('[AutomationService] Could not get automation state, skipping automation');
        return;
      }

      // Update automation state on window for render_prescript access
      await this.exposeAutomationStateToWindow();

      if (!(await this.isEffectContextValid(detail, 'execute'))) {
        logger.debug('[AutomationService] Result is outside the current submission context; skipping automation');
        return;
      }

      logger.debug('[AutomationService] Current automation state:', automationState);

      // Handle Auto Execute (always run if enabled, independent of other actions)
      if (automationState.autoExecute) {
        this.handleAutoExecute(detail);
      }

      // Handle Auto Insert and Auto Submit logic
      // Skip auto-insert if skipAutoInsertCheck is true (for manual actions)
      const shouldAutoInsert = automationState.autoInsert && !detail.skipAutoInsertCheck;
      if (!shouldAutoInsert && logicalDeliveryKey && logicalDeliveryKey.startsWith('card:')) {
        this.invocationStates.delete(logicalDeliveryKey);
      }
      
      if (shouldAutoInsert) {
        const currentHref = typeof window !== 'undefined' ? window.location.href : arrivalHref;
        if (detail.provenance?.host === 'aistudio' && !isAistudioHost()) {
          logger.debug('[AutomationService] Conversation left AI Studio Playground before auto-insert; dropping result');
          return;
        }
        if (
          !detail.provenance &&
          originHref &&
          currentHref &&
          !isSameConversationContext(originHref, currentHref, originSessionId)
        ) {
          logger.debug('[AutomationService] Conversation changed before auto-insert; dropping result');
          return;
        }

        // Reconcile any active batch against the current URL: migrate first-turn formal ID
        // allocations (/app -> /app/<id>, /app/apps -> /apps/<uuid>, /prompts/new_chat -> /prompts/<id>)
        // while discarding stale state and tool-result chips from a genuinely different conversation.
        this.reconcileActiveBatchForCurrentHref(currentHref);
        if (currentHref) {
          inputChips.migrateFirstTurnToolResultChips(currentHref);
          inputChips.pruneChipsNotForHref(currentHref, ['tool-result']);
        }

        // Only capture a baseline composer snapshot when auto-submit is actually enabled.
        // Saving a snapshot while automation is disabled would leave stale draft state behind
        // and falsely cancel auto-submit on the next turn after automation is re-enabled.
        if (
          automationState.autoSubmit &&
          !this.submitBatchComposerSnapshot &&
          !this.isComposerHeldByUserEdit() &&
          storeRefs.getCurrentAdapterState
        ) {
          const preState = await storeRefs.getCurrentAdapterState();
          if (
            !this.submitBatchComposerSnapshot &&
            preState?.isReady &&
            typeof preState.plugin?.captureComposerSnapshot === 'function'
          ) {
            this.submitBatchComposerSnapshot = preState.plugin.captureComposerSnapshot();
          }
        }

        const insertSuccess = await this.handleAutoInsert(detail, originHref, originSessionId, recoveryAuthority);
        if (insertSuccess) {
          this.markInvocationDelivered(logicalDeliveryKey);
          this.captureInsertedComposer(detail);
          if (unknownAuthority?.mode === 'auto' && unknownAuthority.chainKey && unknownAuthority.roundKey) {
            markUnknownRecoveryRoundDelivered(unknownAuthority.chainKey, unknownAuthority.roundKey);
            unknownDelivered = true;
          }
        }
        if (
          isGeminiHost() &&
          recoveryAuthority &&
          isGeminiRecoveryErrorMeta(recoveryAuthority.meta) &&
          !recoveryAuthority.instructionsInserted
        ) {
          showGeminiRecoveryManualEntry(
            recoveryAuthority.anchor,
            recoveryAuthority.errorMarker,
            recoveryAuthority.userQueryCountAtFailure,
          );
        }

        // Only proceed with auto submit if auto insert was successful
        // and auto submit is enabled. Coalesce so a multi-call batch submits once.
        if (insertSuccess && !this.submitBatchAttachmentFailed && automationState.autoSubmit && (await this.isEffectContextValid(detail, 'submit'))) {
          const adapterState = storeRefs.getCurrentAdapterState
            ? await storeRefs.getCurrentAdapterState()
            : null;
          if (!this.checkAndHandleComposerChange(adapterState?.plugin)) {
            this.scheduleCoalescedSubmit(detail, automationState.autoSubmitDelay);
          }
        }
      } else {
        logger.debug('[AutomationService] Auto Insert disabled, skipping insert and submit actions');
        if (isGeminiHost() && recoveryAuthority && isGeminiRecoveryErrorMeta(recoveryAuthority.meta)) {
          showGeminiRecoveryManualEntry(
            recoveryAuthority.anchor,
            recoveryAuthority.errorMarker,
            recoveryAuthority.userQueryCountAtFailure,
          );
        }
      }

    } catch (error) {
      logger.error('[AutomationService] Error handling tool execution complete:', error);
    } finally {
      if (!unknownDelivered) {
        releaseAutoUnknown();
      }
      this.pendingInserts.delete(detail);
      // Never leave an orphaned composer snapshot behind when no auto-submit batch is active
      // (e.g. insert failed, autoSubmit was turned off during delay, or context invalidated).
      if (
        this.pendingInserts.size === 0 &&
        this.pendingSubmitTimer === null &&
        this.submitBatchDetails.size === 0 &&
        !this.activeSubmitPromise
      ) {
        this.submitBatchComposerSnapshot = null;
      }
    }
  }

  /**
   * Get current automation state from user preferences store
   */
  private async getAutomationState(): Promise<AutomationState | null> {
    try {
      // Access the user preferences using the store reference
      if (!storeRefs.getUserPreferences) {
        logger.error('[AutomationService] Store access not initialized');
        return null;
      }

      const preferences = await storeRefs.getUserPreferences();
      
      // Extract automation settings from preferences
      return {
        autoInsert: preferences.autoInsert || false,
        autoSubmit: preferences.autoSubmit || false,
        autoExecute: preferences.autoExecute || false,
        autoInsertDelay: preferences.autoInsertDelay || 0,
        autoSubmitDelay: preferences.autoSubmitDelay || 0,
        autoExecuteDelay: preferences.autoExecuteDelay || 0,
        autoDiscovery: preferences.autoDiscovery !== false, // Default true when unset
      };
    } catch (error) {
      logger.error('[AutomationService] Error getting automation state:', error);
      return null;
    }
  }

  private markContextCancelled(detail: ToolExecutionCompleteDetail): void {
    this.cancelledContexts.add(detail);
    this.activeEffects.delete(detail);
    this.trackedContexts.delete(detail);
  }

  private cancelActiveEffects(effect?: 'insert' | 'submit'): void {
    const affected = new Set<ToolExecutionCompleteDetail>(
      effect === 'submit' ? [] : this.trackedContexts,
    );
    for (const [detail, activeEffect] of Array.from(this.activeEffects.entries())) {
      if (!effect || activeEffect === effect) affected.add(detail);
    }
    for (const detail of affected) this.markContextCancelled(detail);
    if (!effect || effect === 'insert') {
      this.submitBatchResetGeneration++;
      if (this.submitBatchAbortController && !this.submitBatchAbortController.signal.aborted) {
        this.submitBatchAbortController.abort();
      }
    }
    if (!effect || effect === 'submit') {
      this.resetCoalescedSubmitState(true, effect !== 'submit');
    }
    if (this.deferredSubmit) this.cancelDeferredSubmit('automation cancelled');
  }

  /**
   * AI Studio: every automatic effect (queued click, delayed insert, coalesced submit, adapter
   * send/fallback) must still belong to the current submission cycle, be enabled, and still have
   * its own automation flag on. A latched cancellation cannot be undone by a quick re-enable.
   * Other hosts retain their existing behavior.
   */
  private async isEffectContextValid(
    detail: ToolExecutionCompleteDetail,
    effect: 'insert' | 'submit' | 'execute',
  ): Promise<boolean> {
    if (this.cancelledContexts.has(detail)) return false;

    const preferences = await this.getAutomationState();
    if (!preferences) {
      this.markContextCancelled(detail);
      return false;
    }
    const flagOn =
      effect === 'insert'
        ? preferences.autoInsert
        : effect === 'submit'
          ? preferences.autoSubmit
          : true;
    if (!flagOn) {
      this.markContextCancelled(detail);
      return false;
    }

    const unknownAuth = this.unknownAuthorities.get(detail);
    if (unknownAuth) {
      const currentHost: UnknownRecoveryHost | null = isAistudioHost()
        ? 'aistudio'
        : isAistudioAppsHost()
          ? 'aistudio-apps'
          : isGeminiHost()
            ? 'gemini'
            : null;
      if (currentHost !== unknownAuth.host) {
        this.markContextCancelled(detail);
        return false;
      }
      if (detail.functionName !== unknownAuth.toolName || detail.result !== unknownAuth.resultText) {
        this.markContextCancelled(detail);
        return false;
      }
      if (unknownAuth.mode === 'auto' && !preferences.autoExecute) {
        this.markContextCancelled(detail);
        return false;
      }
      const catalogState = await storeRefs.getUnknownCatalogState?.();
      const enabledTools = await storeRefs.getEnabledTools?.();
      const availableTools = await storeRefs.getAvailableToolNames?.();
      if (
        !catalogState ||
        !enabledTools ||
        enabledTools.size === 0 ||
        !availableTools ||
        !isUnknownCatalogReady(catalogState, availableTools) ||
        catalogState.catalogRevision !== unknownAuth.catalogRevision ||
        unknownAuth.toolName.startsWith('browser_') ||
        isLocalMetaTool(unknownAuth.toolName, availableTools) ||
        enabledTools.has(unknownAuth.toolName) ||
        availableTools.has(unknownAuth.toolName)
      ) {
        this.markContextCancelled(detail);
        return false;
      }
      if (currentHost === 'aistudio') {
        if (!isAistudioDeliveryAuthorized(detail.provenance, detail.invocationId, detail.callId)) {
          this.markContextCancelled(detail);
          return false;
        }
        return true;
      }
      const curHref = typeof window !== 'undefined' ? window.location.href : '';
      if (detail.originHref && curHref && !isSameConversationContext(detail.originHref, curHref, detail.turnSessionId)) {
        this.markContextCancelled(detail);
        return false;
      }
      return true;
    }

    if (!isAistudioHost()) {
      if (detail.provenance?.host === 'aistudio') {
        this.markContextCancelled(detail);
        return false;
      }
      const curHref = typeof window !== 'undefined' ? window.location.href : '';
      if (detail.originHref && curHref && !isSameConversationContext(detail.originHref, curHref, detail.turnSessionId)) {
        this.markContextCancelled(detail);
        return false;
      }
      if (detail.functionName) {
        const enabledTools = await storeRefs.getEnabledTools?.();
        if (enabledTools && enabledTools.size === 0) {
          const availableTools = await storeRefs.getAvailableToolNames?.();
          if (isLocalMetaTool(detail.functionName, availableTools && availableTools.size > 0 ? availableTools : enabledTools)) {
            this.markContextCancelled(detail);
            return false;
          }
        }
      }
      return true;
    }
    if (!isAistudioDeliveryAuthorized(detail.provenance, detail.invocationId, detail.callId)) {
      this.markContextCancelled(detail);
      return false;
    }
    if (!detail.functionName) {
      this.markContextCancelled(detail);
      return false;
    }

    const enabledTools = await storeRefs.getEnabledTools?.();
    if (!enabledTools) {
      this.markContextCancelled(detail);
      return false;
    }
    const availableTools = await storeRefs.getAvailableToolNames?.();
    const advertised = availableTools && availableTools.size > 0 ? availableTools : enabledTools;
    const isMeta = isLocalMetaTool(detail.functionName, advertised);
    if (isMeta) {
      if (enabledTools.size === 0) {
        this.markContextCancelled(detail);
        return false;
      }
      return true;
    }
    if (!enabledTools.has(detail.functionName)) {
      this.markContextCancelled(detail);
      return false;
    }
    return true;
  }

  /** Synchronous variant for adapter polling loops, using the synchronously published state. */
  private isEffectContextValidSync(
    detail: ToolExecutionCompleteDetail,
    effect: 'insert' | 'submit',
  ): boolean {
    if (this.cancelledContexts.has(detail)) return false;

    const state = (window as any).__mcpAutomationState;
    const flagOn = effect === 'submit' ? state?.autoSubmit === true : state?.autoInsert === true;
    if (!flagOn) {
      this.markContextCancelled(detail);
      return false;
    }

    const unknownAuth = this.unknownAuthorities.get(detail);
    if (unknownAuth) {
      const currentHost: UnknownRecoveryHost | null = isAistudioHost()
        ? 'aistudio'
        : isAistudioAppsHost()
          ? 'aistudio-apps'
          : isGeminiHost()
            ? 'gemini'
            : null;
      if (currentHost !== unknownAuth.host) {
        this.markContextCancelled(detail);
        return false;
      }
      if (detail.functionName !== unknownAuth.toolName || detail.result !== unknownAuth.resultText) {
        this.markContextCancelled(detail);
        return false;
      }
      if (unknownAuth.mode === 'auto' && state?.autoExecute !== true) {
        this.markContextCancelled(detail);
        return false;
      }
      const catalogState = (window as any).__mcpUnknownCatalogState as UnknownCatalogState | undefined;
      const enabledTools = (window as any).__mcpToolEnablement as string[] | undefined;
      const availableTools = (window as any).__mcpAvailableToolNames as string[] | undefined;
      if (
        !catalogState ||
        !Array.isArray(enabledTools) ||
        enabledTools.length === 0 ||
        !Array.isArray(availableTools) ||
        !isUnknownCatalogReady(catalogState, availableTools) ||
        catalogState.catalogRevision !== unknownAuth.catalogRevision ||
        unknownAuth.toolName.startsWith('browser_') ||
        isLocalMetaTool(unknownAuth.toolName, availableTools) ||
        enabledTools.includes(unknownAuth.toolName) ||
        availableTools.includes(unknownAuth.toolName) ||
        !hasNonBrowserToolName(availableTools)
      ) {
        this.markContextCancelled(detail);
        return false;
      }
      if (currentHost === 'aistudio') {
        if (!isAistudioDeliveryAuthorized(detail.provenance, detail.invocationId, detail.callId)) {
          this.markContextCancelled(detail);
          return false;
        }
        return true;
      }
      const curHref = typeof window !== 'undefined' ? window.location.href : '';
      if (detail.originHref && curHref && !isSameConversationContext(detail.originHref, curHref, detail.turnSessionId)) {
        this.markContextCancelled(detail);
        return false;
      }
      return true;
    }

    if (!isAistudioHost()) {
      if (detail.provenance?.host === 'aistudio') {
        this.markContextCancelled(detail);
        return false;
      }
      const curHref = typeof window !== 'undefined' ? window.location.href : '';
      if (detail.originHref && curHref && !isSameConversationContext(detail.originHref, curHref, detail.turnSessionId)) {
        this.markContextCancelled(detail);
        return false;
      }
      if (detail.functionName) {
        const enabledTools = (window as any).__mcpToolEnablement as string[] | undefined;
        if (Array.isArray(enabledTools) && enabledTools.length === 0) {
          if (isLocalMetaTool(detail.functionName, getKnownAdvertisedToolNames(enabledTools))) {
            this.markContextCancelled(detail);
            return false;
          }
        }
      }
      return true;
    }
    if (!isAistudioDeliveryAuthorized(detail.provenance, detail.invocationId, detail.callId)) {
      this.markContextCancelled(detail);
      return false;
    }
    if (!detail.functionName) {
      this.markContextCancelled(detail);
      return false;
    }

    const enabledTools = (window as any).__mcpToolEnablement as string[] | undefined;
    if (!Array.isArray(enabledTools)) {
      this.markContextCancelled(detail);
      return false;
    }
    const isMeta = isLocalMetaTool(detail.functionName, getKnownAdvertisedToolNames(enabledTools));
    if (isMeta) {
      if (enabledTools.length === 0) {
        this.markContextCancelled(detail);
        return false;
      }
      return true;
    }
    if (!enabledTools.includes(detail.functionName)) {
      this.markContextCancelled(detail);
      return false;
    }
    return true;
  }

  /**
   * Handle Auto Execute functionality
   * Currently just logs the execution, but extensible for future features
   */
  private async handleAutoExecute(detail: ToolExecutionCompleteDetail): Promise<void> {
    const preferences = await storeRefs.getUserPreferences?.();
    const delay = preferences?.autoExecuteDelay || 0;

    if (delay > 0) {
      logger.debug(`Auto Execute: Waiting ${delay} seconds before execution`);
      await new Promise(resolve => setTimeout(resolve, delay * 1000));
    }

    logger.debug('[AutomationService] Auto Execute: Tool execution completed', {
      functionName: detail.functionName,
      callId: detail.callId,
      hasResult: !!detail.result,
      isFileAttachment: detail.isFileAttachment,
      fileName: detail.fileName,
      appliedDelay: delay
    });

    // Emit event for potential future integrations
    // eventBus.emit('automation:execute-completed', {
    //   detail,
    //   timestamp: Date.now()
    // });
  }

  /**
   * Put the current Insert instructions into the pending Gemini message before the error result.
   * This is the recovery payload; it is added exactly once per failure chain and never replaces
   * the native error/schema text that follows it.
   */
  private async maybeInsertGeminiRecoveryInstructions(
    adapter: { captureComposerSnapshot?: () => ComposerSnapshot | null },
    recoveryAuthority: GeminiRecoveryAuthority | null,
    insertText: (text: string, options?: any) => Promise<boolean>,
    currentPreferences: AutomationState,
  ): Promise<void> {
    if (!isGeminiHost() || !recoveryAuthority || !isGeminiRecoveryErrorMeta(recoveryAuthority.meta)) return;
    if (!currentPreferences.autoExecute || !currentPreferences.autoSubmit) return;
    const sessionId = getCurrentConversationSessionId();
    const editor = adapter.captureComposerSnapshot?.();
    if (!editor) return;
    if (editor.draft.trim()) {
      // A draft typed before the error arrived already belongs to the user. Comparing two
      // snapshots taken after the error would otherwise authorize sending that same draft.
      this.abortedEditedComposer = { input: editor.input, href: editor.href, sessionId };
      inputChips.removeChipsByKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY);
      return;
    }
    if (inputChips.hasChipKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY)) {
      recoveryAuthority.instructionsInserted = true;
      return;
    }
    const instructions = resolveGeminiRecoveryInstructions();
    if (!instructions) return;
    if (!canAutoRecover(sessionId)) return;

    consumeAutoRecovery(sessionId);
    try {
      const inserted = await insertText(buildGeminiRecoveryPrompt(instructions), {
        source: 'instructions',
        label: t('chips.mcpInstructions'),
        chipKey: GEMINI_RECOVERY_INSTRUCTIONS_KEY,
      });
      if (inserted) {
        recoveryAuthority.instructionsInserted = true;
        return;
      }
    } catch (error) {
      logger.warn('[AutomationService] Failed to insert Gemini recovery instructions:', error);
    }
    // Capture may throw after adding the chip; never let a partial recovery chip survive.
    inputChips.removeChipsByKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY);
  }

  /**
   * Handle Auto Insert functionality
   * Inserts text or attaches files based on the execution result
   */
  private getImageDeliveryKey(detail: ToolExecutionCompleteDetail, originHref: string, originSessionId: number | null): string | null {
    if (!detail.callId) return null;
    const session = originSessionId ?? 'none';
    if (detail.invocationId) {
      return `${originHref}|${session}|${detail.invocationId}|${detail.callId}`;
    }
    if (detail.cardId) {
      return `${originHref}|${session}|card:${detail.cardId}|${detail.callId}`;
    }
    return null;
  }

  private claimImageDeliveryKey(key: string | null): boolean {
    if (!key) return true;
    const now = Date.now();
    for (const [k, at] of this.imageDeliveryKeys) {
      if (now - at > 30 * 60 * 1000) this.imageDeliveryKeys.delete(k);
    }
    if (this.imageDeliveryKeys.has(key)) return false;
    this.imageDeliveryKeys.set(key, now);
    return true;
  }

  private ensureSubmitBatchAbortSignal(): AbortSignal {
    if (!this.submitBatchAbortController || this.submitBatchAbortController.signal.aborted) {
      this.submitBatchAbortController = new AbortController();
    }
    return this.submitBatchAbortController.signal;
  }

  private getImageRetryKey(detail: ToolExecutionCompleteDetail): string {
    const idPart = detail.invocationId || (detail.cardId ? `card:${detail.cardId}` : '');
    return `${idPart}|${detail.callId ?? ''}`;
  }

  private async isInsertAttachmentContextStillValid(
    detail: ToolExecutionCompleteDetail,
    originHref: string,
    originSessionId: number | null,
    batchGeneration: number,
  ): Promise<boolean> {
    if (this.cancelledContexts.has(detail)) return false;
    if (batchGeneration !== this.submitBatchResetGeneration) return false;
    const nowHref = typeof window !== 'undefined' ? window.location.href : '';
    if (detail.provenance?.host === 'aistudio' && !isAistudioHost()) return false;
    if (!detail.provenance && originHref && nowHref && !isSameConversationContext(originHref, nowHref, originSessionId)) {
      inputChips.pruneChipsNotForHref(nowHref, ['tool-result']);
      return false;
    }
    return this.isEffectContextValid(detail, 'insert');
  }

  private runSerializedImageAttachment<T>(task: () => Promise<T>): Promise<T> {
    const next = this.imageAttachQueue.then(task, task);
    this.imageAttachQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  private disambiguateBatchImageFiles(
    files: File[],
  ): { files: File[]; items: Array<{ index: number; originalName: string; targetName: string; file: File }> } {
    const items = files.map((file, index) => {
      const originalName = file.name;
      const lower = originalName.toLowerCase();
      if (!this.submitBatchUsedImageNames.has(lower)) {
        this.submitBatchUsedImageNames.add(lower);
        return { index, originalName, targetName: originalName, file };
      }
      const dotIdx = originalName.lastIndexOf('.');
      const stem = dotIdx > 0 ? originalName.slice(0, dotIdx) : originalName;
      const ext = dotIdx > 0 ? originalName.slice(dotIdx) : '';
      let seq = 2;
      let candidate = `${stem}-${seq}${ext}`;
      while (this.submitBatchUsedImageNames.has(candidate.toLowerCase())) {
        seq++;
        candidate = `${stem}-${seq}${ext}`;
      }
      this.submitBatchUsedImageNames.add(candidate.toLowerCase());
      const renamed = new File([file], candidate, { type: file.type, lastModified: file.lastModified });
      return { index, originalName, targetName: candidate, file: renamed };
    });
    return { files: items.map(i => i.file), items };
  }

  private emitAttachmentStatus(payload: {
    invocationId?: string | null;
    cardId?: string;
    callId?: string;
    originHref?: string;
    turnSessionId?: number | null;
    status: 'failed' | 'blocked' | 'attached' | 'retrying';
    error?: string;
    retryable: boolean;
    failedNames?: string[];
    failedItems?: Array<{ index: number; originalName: string; targetName: string }>;
  }): void {
    if (typeof document === 'undefined') return;
    document.dispatchEvent(new CustomEvent('mcp:attachment-status', { detail: payload }));
  }

  private async handleRetryAttachmentsEvent(event: CustomEvent<ToolExecutionCompleteDetail>): Promise<void> {
    const detail = event.detail;
    if (!detail) return;
    const files = resultAttachmentAuthority.consume(detail);
    if (!files || files.length === 0) return;

    const retryKey = this.getImageRetryKey(detail);
    const savedCtx = this.pendingRetryContexts.get(retryKey);

    const preferences = await this.getAutomationState();
    if (!preferences?.autoInsert) {
      this.emitAttachmentStatus({
        invocationId: detail.invocationId,
        cardId: detail.cardId,
        callId: detail.callId,
        originHref: detail.originHref,
        turnSessionId: detail.turnSessionId,
        status: 'failed',
        error: 'Automation disabled',
        retryable: false,
      });
      return;
    }

    if (!storeRefs.getCurrentAdapterState) return;
    const { plugin: activePlugin, isReady } = await storeRefs.getCurrentAdapterState();
    if (!isReady || !activePlugin || typeof activePlugin.attachFiles !== 'function') {
      this.emitAttachmentStatus({
        invocationId: detail.invocationId,
        cardId: detail.cardId,
        callId: detail.callId,
        originHref: detail.originHref,
        turnSessionId: detail.turnSessionId,
        status: 'failed',
        error: 'Adapter does not support attachment retry',
        retryable: true,
        failedNames: files.map(f => f.name),
      });
      return;
    }

    // Abort retry if user navigated away
    const currentHref = typeof window !== 'undefined' ? window.location.href : '';
    if (detail.originHref && currentHref && !isSameConversationContext(detail.originHref, currentHref, detail.turnSessionId)) {
      this.emitAttachmentStatus({
        invocationId: detail.invocationId,
        cardId: detail.cardId,
        callId: detail.callId,
        originHref: detail.originHref,
        turnSessionId: detail.turnSessionId,
        status: 'failed',
        error: 'Conversation changed',
        retryable: false,
      });
      return;
    }

    // Abort retry if user edited the composer draft during the active batch
    if (
      savedCtx?.batchActive &&
      savedCtx.generation === this.submitBatchGeneration &&
      this.checkAndHandleComposerChange(activePlugin, savedCtx.generation)
    ) {
      this.emitAttachmentStatus({
        invocationId: detail.invocationId,
        cardId: detail.cardId,
        callId: detail.callId,
        originHref: detail.originHref,
        turnSessionId: detail.turnSessionId,
        status: 'failed',
        error: 'Draft edited by user',
        retryable: false,
      });
      return;
    }

    this.emitAttachmentStatus({
      invocationId: detail.invocationId,
      cardId: detail.cardId,
      callId: detail.callId,
      originHref: detail.originHref,
      turnSessionId: detail.turnSessionId,
      status: 'retrying',
      retryable: false,
    });

    const retryGeneration = this.submitBatchResetGeneration;
    const signal = this.ensureSubmitBatchAbortSignal();
    let retryAbortedByContext = false;
    let skippedBecauseAlreadyAttached = false;
    const res = await this.runSerializedImageAttachment(async () => {
      const retryHref = typeof window !== 'undefined' ? window.location.href : '';
      const retryPrefs = await this.getAutomationState();
      if (
        signal.aborted ||
        !retryPrefs?.autoInsert ||
        retryGeneration !== this.submitBatchResetGeneration ||
        (detail.originHref && retryHref && !isSameConversationContext(detail.originHref, retryHref, detail.turnSessionId))
      ) {
        retryAbortedByContext = true;
        return { success: false, baselineCount: 0, attachedCount: 0, error: 'aborted' };
      }
      const freshBaseline =
        typeof activePlugin.getAttachmentCount === 'function' ? activePlugin.getAttachmentCount() : 0;
      // If the host finished mounting all expected batch attachments after a readiness timeout,
      // skip calling attachFiles() again to avoid duplicating already-mounted images.
      if (
        savedCtx?.batchActive &&
        savedCtx.generation === this.submitBatchGeneration &&
        this.submitBatchBaselineCount !== null &&
        this.submitBatchExpectedAddedCount > 0 &&
        freshBaseline >= this.submitBatchBaselineCount + this.submitBatchExpectedAddedCount
      ) {
        skippedBecauseAlreadyAttached = true;
        return { success: true, baselineCount: this.submitBatchBaselineCount, attachedCount: 0 };
      }
      if (this.submitBatchRetryBaseline === null) {
        this.submitBatchRetryBaseline = freshBaseline;
      }
      return activePlugin.attachFiles(files, { baselineCount: freshBaseline, signal });
    });

    const afterRetryHref = typeof window !== 'undefined' ? window.location.href : '';
    const afterRetryPrefs = await this.getAutomationState();
    if (
      retryAbortedByContext ||
      signal.aborted ||
      !afterRetryPrefs?.autoInsert ||
      retryGeneration !== this.submitBatchResetGeneration ||
      (detail.originHref && afterRetryHref && !isSameConversationContext(detail.originHref, afterRetryHref, detail.turnSessionId))
    ) {
      return;
    }

    if (!res.success) {
      const unattached = files.slice(res.attachedCount);
      const prevRecord = this.submitBatchImageItems.get(retryKey);
      const failedItems = unattached.map((f, idx) => {
        const matched = prevRecord?.items.find(i => i.targetName === f.name || i.originalName === f.name);
        return {
          index: matched ? matched.index : res.attachedCount + idx,
          originalName: matched ? matched.originalName : f.name,
          targetName: f.name,
        };
      });
      this.emitAttachmentStatus({
        invocationId: detail.invocationId,
        cardId: detail.cardId,
        callId: detail.callId,
        originHref: detail.originHref,
        turnSessionId: detail.turnSessionId,
        status: 'failed',
        error: res.error || 'Attachment retry failed',
        retryable: true,
        failedNames: unattached.map(f => f.name),
        failedItems,
      });
      return;
    }

    const rec = this.submitBatchImageItems.get(retryKey);
    if (rec) {
      for (const it of rec.items) {
        if (skippedBecauseAlreadyAttached) {
          if (it.status === 'failed' || it.status === 'pending') it.status = 'attached';
        } else if (it.status === 'failed') {
          // Keep pending until waitForAttachmentsReady() confirms upload completion;
          // a second readiness timeout must still allow retrying unconfirmed items.
          it.status = 'pending';
        }
      }
    }
    if (!skippedBecauseAlreadyAttached) {
      this.submitBatchRetryAttachedCount += res.attachedCount;
    }
    this.submitBatchFailedRetryKeys.delete(retryKey);
    this.pendingRetryContexts.delete(retryKey);
    this.emitAttachmentStatus({
      invocationId: detail.invocationId,
      cardId: detail.cardId,
      callId: detail.callId,
      originHref: detail.originHref,
      turnSessionId: detail.turnSessionId,
      status: 'attached',
      retryable: false,
    });

    // Only restore auto-submit eligibility when ALL failed items in this batch are resolved
    // and there are no non-retryable blocked errors.
    if (
      !this.submitBatchAttachmentBlocked &&
      this.submitBatchFailedRetryKeys.size === 0 &&
      savedCtx?.batchActive &&
      savedCtx.generation === this.submitBatchGeneration &&
      preferences?.autoSubmit
    ) {
      if (!skippedBecauseAlreadyAttached) {
        this.submitBatchBaselineCount = this.submitBatchRetryBaseline ?? res.baselineCount;
        this.submitBatchExpectedAddedCount = Math.max(this.submitBatchRetryAttachedCount, res.attachedCount);
      }
      this.submitBatchAttachmentFailed = false;
      this.scheduleCoalescedSubmit(savedCtx.detail, preferences.autoSubmitDelay);
    }
  }

  private async handleAutoInsert(
    detail: ToolExecutionCompleteDetail,
    originHref = '',
    originSessionId: number | null = null,
    recoveryAuthority: GeminiRecoveryAuthority | null = null,
  ): Promise<boolean> {
    this.activeEffects.set(detail, 'insert');
    try {
    const preferences = await storeRefs.getUserPreferences?.();
    const delay = preferences?.autoInsertDelay || 0;

    if (delay > 0) {
      logger.debug(`Auto Insert: Waiting ${delay} seconds before insertion`);
      await new Promise(resolve => setTimeout(resolve, delay * 1000));
    }

    // Revalidate after the delay: the turn may have gone, the tool disabled, or the chat changed.
    const currentPreferences = await this.getAutomationState();
    if (!currentPreferences?.autoInsert) {
      logger.debug('[AutomationService] Auto insert cancelled: setting was turned off');
      return false;
    }
    if (!(await this.isEffectContextValid(detail, 'insert'))) {
      // A cancelled insert caused by leaving the conversation must not leave its tool-result
      // chips in the destination composer: the next send there would flush the stale payload.
      const leftHref = typeof window !== 'undefined' ? window.location.href : '';
      if (detail.originHref && leftHref && !isSameConversationContext(detail.originHref, leftHref, originSessionId)) {
        inputChips.pruneChipsNotForHref(leftHref, ['tool-result']);
      }
      logger.debug('[AutomationService] Auto insert cancelled: context is no longer current');
      return false;
    }
    const nowHref = typeof window !== 'undefined' ? window.location.href : '';
    if (detail.provenance?.host === 'aistudio' && !isAistudioHost()) {
      logger.debug('[AutomationService] Auto insert cancelled: left AI Studio Playground');
      return false;
    }
    if (!detail.provenance && originHref && nowHref && !isSameConversationContext(originHref, nowHref, originSessionId)) {
      logger.debug('[AutomationService] Auto insert cancelled: conversation changed before insertion');
      return false;
    }
    if (nowHref) {
      this.migrateBatchForFirstTurnId(nowHref);
    }

    logger.debug('[AutomationService] Handling auto insert', { appliedDelay: delay });

    // Additional safety check: Don't auto-insert if skipAutoInsertCheck is true
    if (detail.skipAutoInsertCheck) {
      logger.debug('[AutomationService] Skipping auto insert due to skipAutoInsertCheck flag');
      return false;
    }

    try {
      // Get current adapter from the adapter hook
      if (!storeRefs.getCurrentAdapterState) {
        logger.error('[AutomationService] Adapter store access not initialized');
        return false;
      }

      const { plugin: activePlugin, insertText, attachFile, isReady } = await storeRefs.getCurrentAdapterState();

      if (!isReady || !activePlugin) {
        logger.warn('[AutomationService] No active adapter available for auto insert');
        return false;
      }

      logger.debug('[AutomationService] Using adapter for auto insert:', activePlugin.name);

      // Handle MCP native ImageContent attachments first (does NOT suppress text insertion).
      const batchGeneration = this.submitBatchResetGeneration;
      const consumedImages = resultAttachmentAuthority.consume(detail);
      const imageErrors = Array.isArray(detail.imageSanitizationErrors) ? detail.imageSanitizationErrors : [];
      let attachmentContextCancelled = false;
      if ((consumedImages && consumedImages.length > 0) || imageErrors.length > 0) {
        await this.runSerializedImageAttachment(async () => {
          if (!(await this.isInsertAttachmentContextStillValid(detail, originHref, originSessionId, batchGeneration))) {
            attachmentContextCancelled = true;
            return;
          }
          if (this.submitBatchAttachmentFailed) {
            if (consumedImages && consumedImages.length > 0) {
              this.emitAttachmentStatus({
                invocationId: detail.invocationId,
                cardId: detail.cardId,
                callId: detail.callId,
                originHref: detail.originHref,
                turnSessionId: detail.turnSessionId,
                status: 'blocked',
                error: 'prior_batch_attachment_failed',
                retryable: false,
              });
              logger.warn('[AutomationService] Skipping subsequent image attachment after prior failure in same batch');
            }
            return;
          }

          if (imageErrors.length > 0) {
            this.submitBatchAttachmentBlocked = true;
            this.submitBatchAttachmentFailed = true;
            this.emitAttachmentStatus({
              invocationId: detail.invocationId,
              cardId: detail.cardId,
              callId: detail.callId,
              originHref: detail.originHref,
              turnSessionId: detail.turnSessionId,
              status: 'blocked',
              error: imageErrors.map(e => e.reason).join(', '),
              retryable: false,
            });
            logger.warn('[AutomationService] Image sanitization errors blocked auto-submit', { imageErrors });
          }

          // Preserve any valid images in the same result even when sibling blocks had sanitization errors.
          if (consumedImages && consumedImages.length > 0) {
            const imageDedupeKey = this.getImageDeliveryKey(detail, originHref, originSessionId);
            if (!this.claimImageDeliveryKey(imageDedupeKey)) {
              logger.debug('[AutomationService] Duplicate image attachment key skipped', { imageDedupeKey });
              return;
            }
            const maxBatchImages =
              typeof activePlugin.getMaxBatchImages === 'function'
                ? Math.min(DEFAULT_MAX_BATCH_IMAGES, activePlugin.getMaxBatchImages())
                : DEFAULT_MAX_BATCH_IMAGES;
            const incomingBytes = consumedImages.reduce((sum, f) => sum + f.size, 0);
            if (this.submitBatchExpectedAddedCount + consumedImages.length > maxBatchImages) {
              this.submitBatchAttachmentBlocked = true;
              this.submitBatchAttachmentFailed = true;
              this.emitAttachmentStatus({
                invocationId: detail.invocationId,
                cardId: detail.cardId,
                callId: detail.callId,
                originHref: detail.originHref,
                turnSessionId: detail.turnSessionId,
                status: 'blocked',
                error: `batch_image_count_exceeded (${this.submitBatchExpectedAddedCount + consumedImages.length}/${maxBatchImages})`,
                retryable: false,
              });
            } else if (this.submitBatchImageBytes + incomingBytes > MAX_BATCH_IMAGE_BYTES) {
              this.submitBatchAttachmentBlocked = true;
              this.submitBatchAttachmentFailed = true;
              this.emitAttachmentStatus({
                invocationId: detail.invocationId,
                cardId: detail.cardId,
                callId: detail.callId,
                originHref: detail.originHref,
                turnSessionId: detail.turnSessionId,
                status: 'blocked',
                error: 'batch_image_bytes_exceeded',
                retryable: false,
              });
            } else if (typeof activePlugin.attachFiles !== 'function') {
              this.submitBatchAttachmentBlocked = true;
              this.submitBatchAttachmentFailed = true;
              this.emitAttachmentStatus({
                invocationId: detail.invocationId,
                cardId: detail.cardId,
                callId: detail.callId,
                originHref: detail.originHref,
                turnSessionId: detail.turnSessionId,
                status: 'blocked',
                error: 'adapter_image_attachment_unsupported',
                retryable: false,
              });
            } else {
              const signal = this.ensureSubmitBatchAbortSignal();
              const baselineCount =
                this.submitBatchBaselineCount !== null
                  ? this.submitBatchBaselineCount
                  : typeof activePlugin.getAttachmentCount === 'function'
                    ? activePlugin.getAttachmentCount()
                    : 0;
              if (this.submitBatchBaselineImageNames === null) {
                const baseNames =
                  typeof activePlugin.getAttachedFileNames === 'function' ? activePlugin.getAttachedFileNames() : [];
                this.submitBatchBaselineImageNames = Array.isArray(baseNames)
                  ? baseNames.map(n => String(n || '').trim().toLowerCase()).filter(Boolean)
                  : [];
              }
              const { files: uniqueFiles, items: mappedItems } = this.disambiguateBatchImageFiles(consumedImages);
              const retryKey = this.getImageRetryKey(detail);
              const trackedItems = mappedItems.map(item => ({ ...item, status: 'pending' as 'pending' | 'attached' | 'failed' }));
              this.submitBatchImageItems.set(retryKey, { detail, items: trackedItems });
              const attachRes = await activePlugin.attachFiles(uniqueFiles, { baselineCount, signal });
              if (
                signal.aborted ||
                !(await this.isInsertAttachmentContextStillValid(detail, originHref, originSessionId, batchGeneration))
              ) {
                attachmentContextCancelled = true;
                return;
              }
              this.submitBatchBaselineCount = attachRes.baselineCount;
              if (attachRes.success) {
                this.submitBatchExpectedAddedCount += attachRes.attachedCount;
                this.submitBatchImageBytes += incomingBytes;
              } else {
                for (let idx = attachRes.attachedCount; idx < trackedItems.length; idx++) {
                  trackedItems[idx].status = 'failed';
                }
                this.submitBatchAttachmentFailed = true;
                this.submitBatchFailedRetryKeys.add(retryKey);
                const failedMapped = trackedItems.slice(attachRes.attachedCount);
                this.pendingRetryContexts.set(retryKey, {
                  detail,
                  generation: this.submitBatchGeneration,
                  batchActive: true,
                });
                this.emitAttachmentStatus({
                  invocationId: detail.invocationId,
                  cardId: detail.cardId,
                  callId: detail.callId,
                  originHref: detail.originHref,
                  turnSessionId: detail.turnSessionId,
                  status: 'failed',
                  error: attachRes.error || 'attachment_failed',
                  retryable: !this.submitBatchAttachmentBlocked,
                  failedNames: failedMapped.map(i => i.targetName),
                  failedItems: failedMapped.map(({ index, originalName, targetName }) => ({ index, originalName, targetName })),
                });
              }
            }
          }
        });
      }

      if (
        attachmentContextCancelled ||
        !(await this.isInsertAttachmentContextStillValid(detail, originHref, originSessionId, batchGeneration))
      ) {
        logger.debug('[AutomationService] Auto insert aborted after image attachment: context invalidated');
        return false;
      }

      // Handle file attachment
      if (detail.isFileAttachment && detail.file && attachFile) {
        logger.debug('[AutomationService] Auto inserting file:', detail.file.name);
        
        try {
          const success = await attachFile(detail.file);
          
          if (success) {
            logger.debug('[AutomationService] File attached successfully via auto insert');
            
            // Optionally insert confirmation text if provided
            if (detail.confirmationText && insertText) {
              logger.debug('[AutomationService] Inserting file confirmation text');
              // Small delay to ensure file attachment is processed
              setTimeout(async () => {
                try {
                  const currentPreferences = await this.getAutomationState();
                  if (!currentPreferences?.autoInsert) return;
                  if (!(await this.isEffectContextValid(detail, 'insert'))) return;
                  await insertText(detail.confirmationText!, { source: 'tool-result' });
                } catch (error) {
                  logger.error('[AutomationService] Error inserting confirmation text:', error);
                }
              }, 100);
            }
            
            return true;
          } else {
            logger.warn('[AutomationService] File attachment failed');
            return false;
          }
        } catch (attachError) {
          logger.error('[AutomationService] Error calling attachFile method:', attachError);
          logger.error('[AutomationService] attachFile context info:', {
            hasAttachFile: !!attachFile,
            attachFileType: typeof attachFile,
            activePluginName: activePlugin?.name,
            fileName: detail.file?.name
          });
          return false;
        }
      }
      
      // Handle text insertion
      else if (detail.result && insertText) {
        logger.debug('[AutomationService] Auto inserting text result');

        await this.maybeInsertGeminiRecoveryInstructions(activePlugin, recoveryAuthority, insertText, currentPreferences);
        
        try {
          const beforeWrite = typeof activePlugin.captureComposerSnapshot === 'function'
            ? activePlugin.captureComposerSnapshot()
            : null;
          const cleanBeforeWrite = !this.submitBatchComposerSnapshot
            || typeof activePlugin.getComposerChange !== 'function'
            || activePlugin.getComposerChange(this.submitBatchComposerSnapshot) === null;
          const success = await insertText(detail.result, { source: 'tool-result' });
          
          if (success) {
            const afterWrite = typeof activePlugin.captureComposerSnapshot === 'function'
              ? activePlugin.captureComposerSnapshot()
              : null;
            if (currentPreferences.autoSubmit && !this.submitBatchComposerSnapshot && !this.isComposerHeldByUserEdit()) {
              this.submitBatchComposerSnapshot = afterWrite;
            } else if (
              currentPreferences.autoSubmit &&
              cleanBeforeWrite &&
              beforeWrite &&
              afterWrite &&
              afterWrite.input === beforeWrite.input &&
              afterWrite.href === beforeWrite.href &&
              afterWrite.draft !== beforeWrite.draft
            ) {
              // Raw insert fallback wrote directly into the editor; adopt only our own write.
              this.submitBatchComposerSnapshot = afterWrite;
            }
            logger.debug('[AutomationService] Text inserted successfully via auto insert');
            return true;
          } else {
            logger.warn('[AutomationService] Text insertion failed');
          }
        } catch (insertError) {
          logger.error('[AutomationService] Error calling insertText method:', insertError);
          logger.error('[AutomationService] insertText context info:', {
            hasInsertText: !!insertText,
            insertTextType: typeof insertText,
            activePluginName: activePlugin?.name
          });
        }
        if (recoveryAuthority?.instructionsInserted) {
          inputChips.removeChipsByKey(GEMINI_RECOVERY_INSTRUCTIONS_KEY);
          recoveryAuthority.instructionsInserted = false;
        }
        return false;
      }
      
      // No valid insertion method found
      else {
        logger.warn('[AutomationService] No valid insertion method found for auto insert', {
          hasResult: !!detail.result,
          isFileAttachment: detail.isFileAttachment,
          hasFile: !!detail.file,
          hasInsertText: !!insertText,
          hasAttachFile: !!attachFile
        });
        return false;
      }

    } catch (error) {
      logger.error('[AutomationService] Error during auto insert:', error);
      return false;
    }
    } finally {
      this.activeEffects.delete(detail);
    }
  }

  /**
   * Coalesce auto-submit across a batch of tool results. Each result resets a
   * quiet-period timer; the submit fires only once nothing is still running,
   * queued, or streaming — so a message with several function calls produces a
   * single reply containing every <function_result> block.
   *
   * A page can carry old `.function-loading` cards whose completion transition was
   * missed. Those cards must not hold a later batch hostage, but a card that is
   * genuinely streaming now must still defer. Distinguish them with the renderer's
   * own batch/activity metadata rather than age-based guesswork:
   *  - the current result panel identifies its exact card (data-call-id -> data-block-id);
   *    sibling segments sharing a source need their own current-stream evidence;
   *  - a loading block is current while its renderer monitor still owns an attached, incomplete
   *    source (a paused token gap is fine), or it was created/updated during this batch;
   *  - pre-existing, abruptly-ended and completed blocks are historical/abandoned.
   */
  private resetCoalescedSubmitState(bumpGeneration = true, abortInsertAttachments = true): void {
    if (bumpGeneration) {
      this.submitBatchGeneration++;
      if (abortInsertAttachments) {
        this.submitBatchResetGeneration++;
      }
    }
    if (this.pendingSubmitTimer !== null) {
      window.clearTimeout(this.pendingSubmitTimer);
      this.pendingSubmitTimer = null;
    }
    this.submitDeferStart = 0;
    this.submitBatchCardIds.clear();
    this.submitBatchDetails.clear();
    this.submitBatchComposerSnapshot = null;
    this.submitBatchOriginHref = null;
    this.submitBatchSessionId = null;
    this.submitBatchStartedOnPlayground = false;
    if (abortInsertAttachments && this.submitBatchAbortController) {
      this.submitBatchAbortController.abort();
      this.submitBatchAbortController = null;
    }
    this.submitBatchBaselineCount = null;
    this.submitBatchBaselineImageNames = null;
    this.submitBatchExpectedAddedCount = 0;
    this.submitBatchImageBytes = 0;
    this.submitBatchAttachmentFailed = false;
    this.submitBatchAttachmentBlocked = false;
    this.submitBatchUsedImageNames.clear();
    this.submitBatchFailedRetryKeys.clear();
    this.submitBatchImageItems.clear();
    this.submitBatchRetryAttachedCount = 0;
    this.submitBatchRetryBaseline = null;
    this.submitBatchReadyRetryCount = 0;
    for (const ctx of this.pendingRetryContexts.values()) {
      ctx.batchActive = false;
    }
  }

  private migrateBatchForFirstTurnId(currentHref: string): void {
    if (!currentHref) return;
    if (this.submitBatchComposerSnapshot && isFirstTurnIdMigration(this.submitBatchComposerSnapshot.href, currentHref)) {
      inputChips.migrateChipsHref(this.submitBatchComposerSnapshot.href, currentHref, ['tool-result']);
      this.submitBatchComposerSnapshot = { ...this.submitBatchComposerSnapshot, href: currentHref };
    }
    if (this.submitBatchOriginHref && isFirstTurnIdMigration(this.submitBatchOriginHref, currentHref)) {
      inputChips.migrateChipsHref(this.submitBatchOriginHref, currentHref, ['tool-result']);
      this.submitBatchOriginHref = currentHref;
    }
  }

  private isBatchInSameConversation(currentHref: string): boolean {
    if (!currentHref) return true;
    if (this.submitBatchDetails.size === 0 && !this.submitBatchOriginHref && !this.submitBatchComposerSnapshot) {
      return true;
    }
    this.migrateBatchForFirstTurnId(currentHref);
    const batchHref = this.submitBatchComposerSnapshot?.href ?? this.submitBatchOriginHref;
    if (this.submitBatchStartedOnPlayground) {
      if (!isAistudioHost()) return false;
      const sample = this.submitBatchDetails.values().next().value as ToolExecutionCompleteDetail | undefined;
      if (sample && !isAistudioDeliveryAuthorized(sample.provenance, sample.invocationId, sample.callId)) {
        return false;
      }
      return !batchHref || isSameConversationContext(batchHref, currentHref, this.submitBatchSessionId);
    }
    if (isAistudioHost()) return false;
    return !batchHref || isSameConversationContext(batchHref, currentHref, this.submitBatchSessionId);
  }

  private reconcileActiveBatchForCurrentHref(currentHref: string): void {
    if (!currentHref) return;
    if (!this.isBatchInSameConversation(currentHref)) {
      const batchHref = this.submitBatchComposerSnapshot?.href ?? this.submitBatchOriginHref;
      if (batchHref) inputChips.pruneChipsForHref(batchHref, ['tool-result']);
      this.resetCoalescedSubmitState(true);
    }
  }

  private isComposerHeldByUserEdit(): boolean {
    if (!this.abortedEditedComposer) return false;
    const currentHref = typeof window !== 'undefined' ? window.location.href : '';
    const { href, input, sessionId } = this.abortedEditedComposer;
    if (!input.isConnected) {
      this.abortedEditedComposer = null;
      return false;
    }
    if (currentHref !== href) {
      if (isFirstTurnIdMigration(href, currentHref)) {
        this.abortedEditedComposer.href = currentHref;
      } else {
        this.abortedEditedComposer = null;
        return false;
      }
    }
    if (!isSameConversationContext(this.abortedEditedComposer.href, currentHref, sessionId)) {
      this.abortedEditedComposer = null;
      return false;
    }
    const currentDraft = this.composerValue(input).replace(/\s+/g, ' ').trim();
    if (!currentDraft) {
      this.abortedEditedComposer = null;
      return false;
    }
    return true;
  }

  private checkAndHandleComposerChange(
    plugin?: {
      getComposerChange?: (snapshot: ComposerSnapshot) => string | null;
    } | null,
    generation?: number,
  ): boolean {
    if (this.isComposerHeldByUserEdit()) {
      if (generation === undefined || generation === this.submitBatchGeneration) {
        logger.debug('[AutomationService] Auto submit cancelled: composer holds user-edited draft');
        this.resetCoalescedSubmitState(true);
      }
      return true;
    }
    const currentHref = typeof window !== 'undefined' ? window.location.href : '';
    if (currentHref && !this.isBatchInSameConversation(currentHref)) {
      const batchHref = this.submitBatchComposerSnapshot?.href ?? this.submitBatchOriginHref;
      if (batchHref) inputChips.pruneChipsForHref(batchHref, ['tool-result']);
      if (generation === undefined || generation === this.submitBatchGeneration) {
        logger.debug('[AutomationService] Auto submit cancelled: conversation changed while waiting (navigation)');
        this.resetCoalescedSubmitState(true);
      }
      return true;
    }
    if (!this.submitBatchComposerSnapshot || typeof plugin?.getComposerChange !== 'function') {
      return false;
    }
    const change = plugin.getComposerChange(this.submitBatchComposerSnapshot);
    if (!change) return false;

    const snapshot = this.submitBatchComposerSnapshot;
    if (change === 'navigation') {
      // Discard tool-result chips captured in the abandoned conversation so they cannot be
      // flushed alongside a subsequent conversation's tool results or manual send.
      inputChips.pruneChipsForHref(snapshot.href, ['tool-result']);
    } else if (change === 'draft text changed' && snapshot.input.isConnected) {
      const currentDraft = this.composerValue(snapshot.input).replace(/\s+/g, ' ').trim();
      if (currentDraft) {
        this.abortedEditedComposer = {
          href: typeof window !== 'undefined' ? window.location.href : snapshot.href,
          input: snapshot.input,
          sessionId: this.submitBatchSessionId ?? getCurrentConversationSessionId(),
        };
      }
    }
    if (generation === undefined || generation === this.submitBatchGeneration) {
      logger.debug(`[AutomationService] Auto submit cancelled: composer changed while waiting (${change})`);
      this.resetCoalescedSubmitState(true);
    }
    return true;
  }

  private isSubmitDeferredTooLong(): boolean {
    return this.submitDeferStart > 0 && Date.now() - this.submitDeferStart > 60000;
  }

  private isAdapterGenerating(plugin?: { isGenerating?: () => boolean } | null): boolean {
    if (typeof plugin?.isGenerating === 'function') {
      try {
        return plugin.isGenerating();
      } catch (error) {
        logger.debug('[AutomationService] Adapter isGenerating() check failed:', error);
      }
    }
    return false;
  }

  private hasPendingResults(): boolean {
    // Expected-vs-done: a card is "done" once its result body is rendered.
    // Only count a panel toward "expected" if its block actually ENTERED execution
    // (exec-running/success/error or a *current* loading block). A deduped, never-run
    // card renders a panel that stays empty forever and carries none of those
    // classes; stale loading cards are filtered the same way. Historical cards with
    // bodies still count on both sides and cancel out, so no-skip is preserved.
    const panels = document.querySelectorAll('.function-results-panel[data-call-id]');
    let expected = 0;
    let done = 0;
    panels.forEach(p => {
      const hasBody = !!p.querySelector('.function-result-success, .function-result-error');
      const block = p.closest('.function-block');
      const currentLoading = !!block
        && block.classList.contains('function-loading')
        && this.isLoadingBlockCurrent(block);
      const active = !!block && (
        block.classList.contains('exec-running') ||
        block.classList.contains('exec-success') ||
        block.classList.contains('exec-error')
      );
      if (hasBody) done++;
      if (active || currentLoading || hasBody) expected++; // || hasBody keeps done <= expected invariant
    });
    return done < expected;
  }

  private getSubmitBatchBusyReasons(plugin?: { isGenerating?: () => boolean } | null): {
    running: boolean;
    pending: boolean;
    scheduled: boolean;
    inserting: boolean;
    activeToolWork: boolean;
    streaming: boolean;
    resultsPending: boolean;
    generating: boolean;
    busy: boolean;
  } {
    const running = !!document.querySelector('.function-block.exec-running');
    const pending = ((window as any).__mcpExecPending || 0) > 0;
    const scheduled = ((window as any).__mcpAutoExecScheduled || 0) > 0;
    const inserting = this.pendingInserts.size > 0;
    const activeToolWork = running || pending || scheduled || inserting;
    // Only loading blocks with positive current-lifecycle evidence count. Historical/abandoned
    // loaders (pre-existing, abruptly ended, completed, or no live incomplete source) are ignored.
    const streaming = this.hasCurrentLoadingBlocks();
    const resultsPending = this.hasPendingResults();
    const generating = this.isAdapterGenerating(plugin);
    return {
      running,
      pending,
      scheduled,
      inserting,
      activeToolWork,
      streaming,
      resultsPending,
      generating,
      busy: activeToolWork || streaming || resultsPending || generating,
    };
  }

  private rescheduleCoalescedCheck(detail: ToolExecutionCompleteDetail, generation: number): void {
    if (generation !== this.submitBatchGeneration) return;
    if (this.pendingSubmitTimer !== null) {
      window.clearTimeout(this.pendingSubmitTimer);
    }
    this.pendingSubmitTimer = window.setTimeout(() => {
      void this.runCoalescedSubmitCheck(detail, generation);
    }, 500);
  }

  private async runCoalescedSubmitCheck(detail: ToolExecutionCompleteDetail, generation: number): Promise<void> {
    if (generation !== this.submitBatchGeneration) return;
    this.pendingSubmitTimer = null;

    const currentPreferences = await this.getAutomationState();
    if (generation !== this.submitBatchGeneration) return;
    if (!currentPreferences?.autoSubmit) {
      logger.debug('[AutomationService] Auto submit cancelled: setting was turned off');
      this.resetCoalescedSubmitState(true);
      return;
    }
    if (!(await this.isEffectContextValid(detail, 'submit'))) {
      if (generation === this.submitBatchGeneration) {
        logger.debug('[AutomationService] Auto submit cancelled: context is no longer current');
        this.resetCoalescedSubmitState(true);
      }
      return;
    }
    if (generation !== this.submitBatchGeneration) return;

    const adapterState = storeRefs.getCurrentAdapterState
      ? await storeRefs.getCurrentAdapterState()
      : null;
    if (generation !== this.submitBatchGeneration) return;
    if (this.checkAndHandleComposerChange(adapterState?.plugin, generation)) return;

    const busyState = this.getSubmitBatchBusyReasons(adapterState?.plugin);
    // ponytail: hard cap so a stuck spinner / un-run manual card can't hold the reply hostage.
    // Active tool execution/scheduling/insertion is real in-flight work and must never be
    // bypassed by the 60s cap (which only breaks out of stuck passive UI indicators).
    const deferredTooLong = this.isSubmitDeferredTooLong();

    if (busyState.activeToolWork || (busyState.busy && !deferredTooLong)) {
      this.rescheduleCoalescedCheck(detail, generation);
      return;
    }

    const batchDetails = Array.from(this.submitBatchDetails);
    void this.handleAutoSubmit(detail, batchDetails, generation, deferredTooLong);
  }

  private scheduleCoalescedSubmit(detail: ToolExecutionCompleteDetail, autoSubmitDelay: number): void {
    const generation = ++this.submitBatchGeneration;
    if (this.pendingSubmitTimer !== null) {
      window.clearTimeout(this.pendingSubmitTimer);
      this.pendingSubmitTimer = null;
    }
    if (this.submitDeferStart === 0) {
      // First result of a new batch — start the hard-cap clock.
      this.submitDeferStart = Date.now();
      this.submitBatchCardIds.clear();
      this.submitBatchDetails.clear();
      this.submitBatchOriginHref = typeof window !== 'undefined' ? window.location.href : null;
      this.submitBatchSessionId = getCurrentConversationSessionId();
      this.submitBatchStartedOnPlayground = isAistudioHost();
    }
    this.submitBatchDetails.add(detail);

    // Anchor the batch to the exact card that produced this result. The callId is supplied by
    // the renderer event; source-level identity is used separately for stream monitoring.
    const resultCardId = this.findCardIdForCall(detail.callId);
    if (resultCardId) this.submitBatchCardIds.add(resultCardId);

    const baseDelay = 1000 + (autoSubmitDelay || 0) * 1000;
    this.pendingSubmitTimer = window.setTimeout(() => {
      void this.runCoalescedSubmitCheck(detail, generation);
    }, baseDelay);
  }

  /** Base renderer block id for a card/segment id (`block-s1` -> `block`). */
  private getBlockBaseId(block: Element | null): string | null {
    const rawId = block?.getAttribute('data-block-id');
    return rawId ? rawId.replace(/-s\d+$/, '') : null;
  }

  /** Renderer block ids are `block-<createdAtMs>-<random>`; other ids have no creation time. */
  private getBlockCreatedAt(baseId: string): number | null {
    const match = /^block-(\d{10,})-/.exec(baseId);
    if (!match) return null;
    const createdAt = Number(match[1]);
    return Number.isFinite(createdAt) ? createdAt : null;
  }

  /** Exact renderer card that owns the result panel for this call. */
  private findCardIdForCall(callId?: string): string | null {
    if (!callId) return null;
    const panels = document.querySelectorAll<HTMLElement>('.function-results-panel[data-call-id]');
    for (const panel of Array.from(panels)) {
      if (panel.getAttribute('data-call-id') === callId) {
        return panel.closest('.function-block')?.getAttribute('data-block-id') ?? null;
      }
    }
    return null;
  }

  /**
   * True when a loading block is current work for this batch.
   * Current is established positively: batch membership, creation during this batch, a live
   * renderer monitor on an attached incomplete source, or activity after the batch began.
   * A paused stream (its timestamp can predate the first result) remains current as long as the
   * renderer still owns a live, incomplete source for it. Historical/abandoned cards are excluded
   * by their own markers (pre-existing, abruptly ended, completed) rather than by idle time.
   */
  private isLoadingBlockCurrent(block: Element): boolean {
    // A block that already completed (result body or success/error status) is not current work even
    // if a stale loading class was left behind by a remount. Genuinely incomplete sources have no
    // result body and still follow the positive-evidence checks below.
    if (block.classList.contains('exec-success') || block.classList.contains('exec-error')) return false;
    if (block.querySelector('.function-result-success, .function-result-error')) return false;

    const baseId = this.getBlockBaseId(block);
    if (!baseId) return true;
    if (this.submitBatchCardIds.has(block.getAttribute('data-block-id') ?? '')) return true;

    // A block created during this batch is current work even before the observer records activity.
    const createdAt = this.getBlockCreatedAt(baseId);
    if (createdAt !== null && createdAt >= this.submitDeferStart) return true;

    if (this.hasLiveMonitoredIncompleteSource(baseId)) return true;

    if (preExistingIncompleteBlocks.has(baseId)) return false;
    if (abruptlyEndedStreams.has(baseId)) return false;
    if (completedStreams.has(baseId)) return false;

    // Activity after this batch began is positive current evidence. Absence of recent activity is
    // not proof of abandonment (the paused-stream case above), so it is never used negatively.
    const lastUpdated = streamingLastUpdated.get(baseId);
    return lastUpdated !== undefined && lastUpdated >= this.submitDeferStart;
  }

  /**
   * Positive current-stream evidence from the renderer lifecycle: the monitor exists for this
   * block, its source is still attached, the source still has unclosed call markup, and the
   * renderer has not marked the block completed or abruptly ended.
   */
  private hasLiveMonitoredIncompleteSource(baseId: string): boolean {
    if (!streamingObservers.has(baseId)) return false;
    if (completedStreams.has(baseId)) return false;
    if (abruptlyEndedStreams.has(baseId)) return false;
    if (!streamingLastUpdated.has(baseId)) return false;
    const source = this.findMonitoredSource(baseId);
    if (!source || !source.isConnected) return false;
    return this.isStreamMarkupIncomplete(source);
  }

  /** Source node the renderer's monitorNode attached to this block (attribute it owns). */
  private findMonitoredSource(baseId: string): HTMLElement | null {
    const monitored = document.querySelectorAll<HTMLElement>('[data-monitored-node]');
    for (const node of Array.from(monitored)) {
      if (node.getAttribute('data-monitored-node') === baseId) return node;
    }
    return null;
  }

  /** True while the source still carries unclosed function-call markup (XML or JSON stream). */
  private isStreamMarkupIncomplete(source: HTMLElement): boolean {
    const text = source.textContent ?? '';
    if (!text) return false;
    const openFunctionCalls = text.includes('<function_calls>') && !text.includes('</function_calls>');
    const openInvoke = text.includes('<invoke') && !text.includes('</invoke>');
    const parameterOpens = (text.match(/<parameter[^>]*>/g) || []).length;
    const parameterCloses = (text.match(/<\/parameter>/g) || []).length;
    const jsonStarts = (text.match(/function_call_start/g) || []).length;
    const jsonEnds = (text.match(/function_call_end/g) || []).length;
    return openFunctionCalls || openInvoke || parameterOpens > parameterCloses || jsonStarts > jsonEnds;
  }

  private hasCurrentLoadingBlocks(): boolean {
    const loadingBlocks = document.querySelectorAll<HTMLElement>('.function-block.function-loading');
    return Array.from(loadingBlocks).some(block => this.isLoadingBlockCurrent(block));
  }

  /**
   * Handle Auto Submit functionality
   * Submits the current form after auto insertion
   */
  private async handleAutoSubmit(
    detail: ToolExecutionCompleteDetail,
    batchDetails: ToolExecutionCompleteDetail[] = [],
    generation: number = this.submitBatchGeneration,
    deferredTooLong = false,
  ): Promise<boolean> {
    if (generation !== this.submitBatchGeneration) {
      logger.debug('[AutomationService] Auto submit preempted before start');
      return false;
    }
    this.activeEffects.set(detail, 'submit');
    try {
    if (!(await this.isEffectContextValid(detail, 'submit'))) {
      if (generation === this.submitBatchGeneration) {
        logger.debug('[AutomationService] Auto submit cancelled: context is no longer current');
        this.resetCoalescedSubmitState(true);
      }
      return false;
    }
    if (generation !== this.submitBatchGeneration) return false;

    const currentPreferences = await this.getAutomationState();
    if (generation !== this.submitBatchGeneration) return false;
    if (!currentPreferences?.autoSubmit) {
      logger.debug('[AutomationService] Auto submit cancelled: setting was turned off');
      this.resetCoalescedSubmitState(true);
      return false;
    }

    // The coalesced scheduler already waited 1000ms + autoSubmitDelay before calling this stage.
    const settleDelayMs = 800;
    logger.debug('[AutomationService] Handling auto submit', { settleDelayMs });

    try {
      // Get current adapter from the adapter hook
      if (!storeRefs.getCurrentAdapterState) {
        logger.error('[AutomationService] Adapter store access not initialized');
        if (generation === this.submitBatchGeneration) this.resetCoalescedSubmitState(true);
        return false;
      }

      const { plugin: activePlugin, submitForm, isReady } = await storeRefs.getCurrentAdapterState();
      if (generation !== this.submitBatchGeneration) return false;

      if (!isReady || !activePlugin || !submitForm) {
        logger.warn('[AutomationService] No active adapter or submit capability available for auto submit');
        this.resetCoalescedSubmitState(true);
        return false;
      }
      if (this.checkAndHandleComposerChange(activePlugin, generation)) return false;

      logger.debug('[AutomationService] Using adapter for auto submit:', activePlugin.name);

      if (this.submitBatchAttachmentFailed) {
        logger.warn('[AutomationService] Auto submit blocked because an attachment failed or was rejected');
        return false;
      }
      if (this.submitBatchExpectedAddedCount > 0 && typeof activePlugin.waitForAttachmentsReady === 'function') {
        const signal = this.ensureSubmitBatchAbortSignal();
        const ready = await activePlugin.waitForAttachmentsReady({
          baselineCount: this.submitBatchBaselineCount ?? 0,
          expectedAddedCount: this.submitBatchExpectedAddedCount,
          signal,
        });
        if (!ready || generation !== this.submitBatchGeneration) {
          logger.warn('[AutomationService] Attachment readiness fence failed or aborted; blocking auto-submit');
          if (!signal.aborted && generation === this.submitBatchGeneration) {
            const baseline = this.submitBatchBaselineCount ?? 0;
            const currentHostCount =
              typeof activePlugin.getAttachmentCount === 'function' ? activePlugin.getAttachmentCount() : baseline;
            const attachmentsMounted = currentHostCount >= baseline + this.submitBatchExpectedAddedCount;

            // P1-2: Split "attachments mounted" from "composer ready to send".
            // If all expected attachments are already present in the composer (timeout was due to
            // spinner/Send settle), do NOT mark attachments as permanently failed; retry send-readiness
            // a bounded number of times instead.
            if (attachmentsMounted && this.submitBatchExpectedAddedCount > 0) {
              for (const record of this.submitBatchImageItems.values()) {
                for (const entry of record.items) {
                  if (entry.status === 'pending') entry.status = 'attached';
                }
              }
              if (this.submitBatchReadyRetryCount < 3) {
                this.submitBatchReadyRetryCount++;
                logger.debug('[AutomationService] Attachments mounted but composer not yet send-ready; retrying readiness check', {
                  attempt: this.submitBatchReadyRetryCount,
                });
                this.scheduleCoalescedSubmit(detail, Math.max(currentPreferences.autoSubmitDelay || 0, 0.2));
                return false;
              }
              logger.warn('[AutomationService] Composer stayed unready after bounded readiness retries; leaving attachments intact for manual send');
              this.resetCoalescedSubmitState(true, false);
              return false;
            }

            this.submitBatchAttachmentFailed = true;
            this.submitBatchRetryAttachedCount = 0;
            this.submitBatchRetryBaseline = null;
            if (this.submitBatchImageItems.size > 0) {
              // P1-3: Confirm individual items by host-reported preview names when available.
              // Never guess file identity from aggregate host count by Map insertion order when
              // multiple items are unconfirmed and host exposes no filenames.
              const rawHostNames =
                typeof activePlugin.getAttachedFileNames === 'function'
                  ? activePlugin.getAttachedFileNames()
                  : [];
              const availableHostNames = Array.isArray(rawHostNames)
                ? rawHostNames.map(n => String(n || '').trim().toLowerCase()).filter(Boolean)
                : [];
              // Deduct baseline names that already existed before this batch started
              for (const baseName of this.submitBatchBaselineImageNames ?? []) {
                const bIdx = availableHostNames.indexOf(baseName);
                if (bIdx >= 0) availableHostNames.splice(bIdx, 1);
              }
              const matchesExactOrToken = (hostLabel: string, fileName: string): boolean => {
                const f = fileName.trim().toLowerCase();
                if (!hostLabel || !f) return false;
                if (hostLabel === f) return true;
                const escaped = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                return new RegExp(`(?:^|[^a-z0-9._-])${escaped}(?:$|[^a-z0-9._-])`).test(hostLabel);
              };
              const consumeHostName = (targetName: string, originalName: string): boolean => {
                const t = targetName.trim().toLowerCase();
                const o = originalName.trim().toLowerCase();
                const isDisambiguated = Boolean(t && o && t !== o);
                const idx = availableHostNames.findIndex(hn =>
                  isDisambiguated
                    ? matchesExactOrToken(hn, t)
                    : matchesExactOrToken(hn, t) || matchesExactOrToken(hn, o),
                );
                if (idx >= 0) {
                  availableHostNames.splice(idx, 1);
                  return true;
                }
                return false;
              };

              let attachedTotal = 0;
              let pendingTotal = 0;
              for (const item of this.submitBatchImageItems.values()) {
                for (const entry of item.items) {
                  if (entry.status === 'attached') attachedTotal++;
                  else pendingTotal++;
                }
              }
              const canInferSingleUnambiguous =
                availableHostNames.length === 0 && pendingTotal === 1 && currentHostCount > baseline + attachedTotal;

              for (const [retryKey, item] of this.submitBatchImageItems.entries()) {
                const unconfirmedItems: Array<{ index: number; originalName: string; targetName: string }> = [];
                for (const entry of item.items) {
                  if (entry.status === 'attached') continue;
                  if (availableHostNames.length > 0 && consumeHostName(entry.targetName, entry.originalName)) {
                    entry.status = 'attached';
                  } else if (canInferSingleUnambiguous) {
                    entry.status = 'attached';
                  } else {
                    entry.status = 'failed';
                    unconfirmedItems.push({
                      index: entry.index,
                      originalName: entry.originalName,
                      targetName: entry.targetName,
                    });
                  }
                }
                if (unconfirmedItems.length > 0) {
                  this.submitBatchFailedRetryKeys.add(retryKey);
                  this.pendingRetryContexts.set(retryKey, {
                    detail: item.detail,
                    generation: this.submitBatchGeneration,
                    batchActive: true,
                  });
                  this.emitAttachmentStatus({
                    invocationId: item.detail.invocationId,
                    cardId: item.detail.cardId,
                    callId: item.detail.callId,
                    originHref: item.detail.originHref,
                    turnSessionId: item.detail.turnSessionId,
                    status: 'failed',
                    error: 'attachment_upload_timeout',
                    retryable: !this.submitBatchAttachmentBlocked,
                    failedNames: unconfirmedItems.map(i => i.targetName),
                    failedItems: unconfirmedItems,
                  });
                }
              }
            } else {
              const retryKey = this.getImageRetryKey(detail);
              this.submitBatchFailedRetryKeys.add(retryKey);
              this.pendingRetryContexts.set(retryKey, {
                detail,
                generation: this.submitBatchGeneration,
                batchActive: true,
              });
              this.emitAttachmentStatus({
                invocationId: detail.invocationId,
                cardId: detail.cardId,
                callId: detail.callId,
                originHref: detail.originHref,
                turnSessionId: detail.turnSessionId,
                status: 'failed',
                error: 'attachment_upload_timeout',
                retryable: !this.submitBatchAttachmentBlocked,
              });
            }
          }
          return false;
        }
        for (const record of this.submitBatchImageItems.values()) {
          for (const entry of record.items) {
            if (entry.status === 'pending') entry.status = 'attached';
          }
        }
      } else {
        // Add a small delay to ensure any prior insertion has settled in the UI
        await new Promise(resolve => setTimeout(resolve, settleDelayMs));
      }
      if (generation !== this.submitBatchGeneration) {
        logger.debug('[AutomationService] Auto submit preempted during settle delay');
        return false;
      }

      // Serialize behind any superseded in-flight submitForm so a newer generation never collides
      // with adapter.submitInFlight and causes both old and new submits to exit.
      while (this.activeSubmitPromise) {
        try {
          await this.activeSubmitPromise;
        } catch {
          // Prior submit handles and logs its own errors.
        }
        if (generation !== this.submitBatchGeneration) {
          logger.debug('[AutomationService] Auto submit preempted while awaiting prior submit');
          return false;
        }
      }

      if (!(await this.isEffectContextValid(detail, 'submit'))) {
        if (generation === this.submitBatchGeneration) {
          logger.debug('[AutomationService] Auto submit cancelled after settle delay');
          this.resetCoalescedSubmitState(true);
        }
        return false;
      }
      if (generation !== this.submitBatchGeneration) return false;

      const prefsBeforeClick = await this.getAutomationState();
      if (generation !== this.submitBatchGeneration) return false;
      if (!prefsBeforeClick?.autoSubmit) {
        logger.debug('[AutomationService] Auto submit cancelled after settle delay: setting off');
        this.resetCoalescedSubmitState(true);
        return false;
      }
      if (this.checkAndHandleComposerChange(activePlugin, generation)) return false;

      const busyAfterSettle = this.getSubmitBatchBusyReasons(activePlugin);
      if (busyAfterSettle.activeToolWork || (!deferredTooLong && !this.isSubmitDeferredTooLong() && busyAfterSettle.busy)) {
        logger.debug('[AutomationService] Auto submit deferred after settle delay: batch busy', busyAfterSettle);
        this.rescheduleCoalescedCheck(detail, generation);
        return false;
      }

      const userQueryCountBeforeSend =
        typeof document !== 'undefined' ? countGeminiUserQueries() : 0;

      try {
        let busy = false;
        let preemptedByBusyWork = false;
        let preemptedByActiveWork = false;
        const submitPromise = submitForm({
          submissionKind: 'tool-result',
          canProceed: () => {
            if (generation !== this.submitBatchGeneration) return false;
            if (!this.isEffectContextValidSync(detail, 'submit') || !this.isComposerStillInserted(detail)) {
              return false;
            }
            const curHref = typeof window !== 'undefined' ? window.location.href : '';
            if (curHref && !this.isBatchInSameConversation(curHref)) {
              const batchHref = this.submitBatchComposerSnapshot?.href ?? this.submitBatchOriginHref;
              if (batchHref) inputChips.pruneChipsForHref(batchHref, ['tool-result']);
              return false;
            }
            const busyNow = this.getSubmitBatchBusyReasons(activePlugin);
            if (busyNow.activeToolWork) {
              preemptedByActiveWork = true;
              return false;
            }
            if (!deferredTooLong && !this.isSubmitDeferredTooLong() && busyNow.busy) {
              preemptedByBusyWork = true;
              return false;
            }
            return true;
          },
          composerSnapshot: this.submitBatchComposerSnapshot ?? undefined,
          onChipsFlushed: (flushedSnapshot: ComposerSnapshot | null) => {
            if (
              flushedSnapshot &&
              this.submitBatchComposerSnapshot &&
              flushedSnapshot.href === this.submitBatchComposerSnapshot.href &&
              flushedSnapshot.input === this.submitBatchComposerSnapshot.input
            ) {
              this.submitBatchComposerSnapshot = flushedSnapshot;
            }
          },
          deferWhenBusy: isAistudioHost(),
          onBusy: () => {
            busy = true;
          },
        });
        this.activeSubmitPromise = submitPromise;
        let success = false;
        try {
          success = await submitPromise;
        } finally {
          if (this.activeSubmitPromise === submitPromise) {
            this.activeSubmitPromise = null;
          }
        }

        if (success) {
          logger.debug('[AutomationService] Form submitted successfully via auto submit');
          if (isGeminiHost()) {
            markGeminiToolResultSent({
              href: typeof window !== 'undefined' ? window.location.href : undefined,
              sessionId: getCurrentConversationSessionId(),
              invocationId: detail.invocationId,
              callId: detail.callId,
              userQueryCountAtSend: userQueryCountBeforeSend,
            });
          }
          if (generation === this.submitBatchGeneration) {
            this.resetCoalescedSubmitState(true);
          }
          this.finishDeferredAsSentByDirect(detail);
          if (detail.invocationId) this.insertedSnapshots.delete(detail.invocationId);
          completeAistudioInvocation(detail.invocationId);
          return true;
        }
        if (generation !== this.submitBatchGeneration) {
          logger.debug('[AutomationService] Stale in-flight auto submit preempted by newer batch');
          return false;
        }
        if (this.checkAndHandleComposerChange(activePlugin, generation)) {
          return false;
        }
        if (preemptedByActiveWork || (preemptedByBusyWork && !this.isSubmitDeferredTooLong())) {
          logger.debug('[AutomationService] Auto submit preempted before flush by active work; rescheduling');
          this.rescheduleCoalescedCheck(detail, generation);
          return false;
        }
        if (busy) {
          this.resetCoalescedSubmitState(true);
          this.queueDeferredSubmit(detail, batchDetails);
          return false;
        }
        logger.warn('[AutomationService] Form submission failed');
        this.resetCoalescedSubmitState(true);
        this.cancelDeferredSubmit('direct submit failed');
        return false;
      } catch (submitError) {
        logger.error('[AutomationService] Error calling submitForm method:', submitError);
        logger.error('[AutomationService] submitForm context info:', {
          hasSubmitForm: !!submitForm,
          submitFormType: typeof submitForm,
          activePluginName: activePlugin?.name
        });
        if (generation === this.submitBatchGeneration) this.resetCoalescedSubmitState(true);
        return false;
      }

    } catch (error) {
      logger.error('[AutomationService] Error during auto submit:', error);
      if (generation === this.submitBatchGeneration) this.resetCoalescedSubmitState(true);
      return false;
    }
    } finally {
      this.activeEffects.delete(detail);
    }
  }

  /**
   * Check if automation service is initialized
   */
  public isServiceInitialized(): boolean {
    return this.isInitialized;
  }

  /**
   * Get current automation state (public method for external access)
   */
  public async getCurrentAutomationState(): Promise<AutomationState | null> {
    return await this.getAutomationState();
  }

  /**
   * Force trigger automation for testing/debugging purposes
   */
  public async triggerTestAutomation(detail: ToolExecutionCompleteDetail): Promise<void> {
    logger.debug('[AutomationService] Triggering test automation');
    await this.handleToolExecutionComplete(new CustomEvent('mcp:tool-execution-complete', { detail }));
  }

  /**
   * Expose current automation state to window object for access by render_prescript
   */
  private async exposeAutomationStateToWindow(): Promise<void> {
    try {
      const automationState = await this.getAutomationState();
      if (automationState) {
        const enabledTools = await storeRefs.getEnabledTools?.();
        const availableTools = await storeRefs.getAvailableToolNames?.();
        const unknownCatalogState = await storeRefs.getUnknownCatalogState?.();
        const windowState = {
          ...automationState,
          enabledTools: enabledTools ? Array.from(enabledTools) : [],
        };
        (window as any).__mcpAutomationState = windowState;
        if (enabledTools) (window as any).__mcpToolEnablement = Array.from(enabledTools);
        if (availableTools) (window as any).__mcpAvailableToolNames = Array.from(availableTools);
        if (unknownCatalogState) (window as any).__mcpUnknownCatalogState = unknownCatalogState;
        logger.debug('[AutomationService] Exposed automation state to window:', windowState);
      }
    } catch (error) {
      logger.error('[AutomationService] Error exposing automation state to window:', error);
    }
  }

  /**
   * Update automation state on window object when preferences change
   */
  public async updateAutomationStateOnWindow(): Promise<void> {
    await this.exposeAutomationStateToWindow();
  }
}

// Export singleton instance
export const automationService = AutomationService.getInstance();

// Export initialization function for easy setup
export async function initializeAutomationService(): Promise<void> {
  await automationService.initialize();
}

// Export cleanup function
export function cleanupAutomationService(): void {
  automationService.cleanup();
}

// Default export for convenience
export default automationService;

// Development utilities
if (typeof window !== 'undefined' && process.env.NODE_ENV === 'development') {
  // Expose automation service for debugging
  (window as any).__automationService = {
    service: automationService,
    getState: async () => await automationService.getCurrentAutomationState(),
    testAutoInsert: async (text: string) => {
      return automationService.triggerTestAutomation({
        result: text,
        isFileAttachment: false,
        skipAutoInsertCheck: false
      });
    },
    testAutoSubmit: async () => {
      return automationService.triggerTestAutomation({
        result: 'Test result for auto submit',
        isFileAttachment: false,
        skipAutoInsertCheck: true // Force insert so submit can run
      });
    },
    testFileAttachment: async (fileName: string = 'test.txt', content: string = 'Test file content') => {
      const file = new File([content], fileName, { type: 'text/plain' });
      return automationService.triggerTestAutomation({
        isFileAttachment: true,
        file,
        fileName,
        confirmationText: `File ${fileName} attached successfully`,
        skipAutoInsertCheck: false
      });
    }
  };
  
  logger.debug('[AutomationService] Debug utilities exposed on window.__automationService');
}
