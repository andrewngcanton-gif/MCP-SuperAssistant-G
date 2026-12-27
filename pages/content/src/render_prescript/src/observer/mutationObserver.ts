import { CONFIG } from '../core/config';
import { debounce } from '../utils/index';
import {
  renderFunctionCall,
  renderedFunctionBlocks,
  processedElements,
  executionTracker,
  performanceCleanup,
} from '../renderer/index';
import {
  monitorNode,
  streamingObservers,
  updateQueue,
  streamingLastUpdated,
  startProgressiveUpdates,
  abruptlyEndedStreams,
  completedStreams,
  cleanupStreamMonitoring,
} from './streamObserver';
import { streamingContentLengths } from '../parser/index';
import { isGeminiHost } from '../provenance/geminiTurnGate';
import { mightBeGeminiDriftText, scanGeminiShorthandRecovery } from '../recovery/geminiShorthandRecovery';
import {
  preExistingIncompleteBlocks,
  stalledStreams,
  stalledStreamRetryCount,
  startStalledStreamDetection,
  stopStalledStreamDetection,
} from './stalledStreamHandler';
import { createLogger } from '@extension/shared/lib/logger';

// State for processing and observers
let isProcessing = false;
let functionCallObserver: MutationObserver | null = null;
let updateThrottleTimer: ReturnType<typeof setTimeout> | null = null;

const logger = createLogger('MutationObserver');

// Extend window type
declare global {
  interface Window {
    _isProcessing?: boolean;
    _updateQueue?: Map<string, HTMLElement>;
    _stalledStreams?: Set<string>;
    _stalledStreamRetryCount?: Map<string, number>;
    _processUpdateQueue?: () => void;
    preExistingIncompleteBlocks?: Set<string>;
  }
}

/**
 * Process queued updates with stabilization for smoothness
 */
export const processUpdateQueue = (): void => {
  const validUpdates = new Map<string, HTMLElement>();
  updateQueue.forEach((node, blockId) => {
    if (document.body.contains(node)) {
      validUpdates.set(blockId, node);
      // Update the last updated timestamp
      streamingLastUpdated.set(blockId, Date.now());
      // If previously marked as stalled, remove that marker
      if (window._stalledStreams && window._stalledStreams.has(blockId)) {
        window._stalledStreams.delete(blockId);
        const stalledIndicator = document.querySelector(`.stalled-indicator[data-stalled-for="${blockId}"]`);
        if (stalledIndicator) stalledIndicator.remove();
      }
    } else {
      if (CONFIG.debug) logger.debug(`Node for block ${blockId} removed, skipping update and cleaning up.`);
      cleanupStreamMonitoring(blockId);
      renderedFunctionBlocks.delete(blockId);
      // Also drop per-segment cards (multi-call blocks render blockId-s1, blockId-s2, …).
      Array.from(renderedFunctionBlocks.keys())
        .filter(k => k.startsWith(`${blockId}-s`))
        .forEach(k => renderedFunctionBlocks.delete(k));
      if (window._stalledStreams) window._stalledStreams.delete(blockId);
      // Clean up keys starting with blockId- from streamingContentLengths
      Array.from(streamingContentLengths.keys())
        .filter(key => key.startsWith(`${blockId}-`))
        .forEach(key => streamingContentLengths.delete(key));
    }
  });

  if (validUpdates.size === 0) {
    updateQueue.clear();
    if (isProcessing) {
      isProcessing = false;
      window._isProcessing = false;
    }
    return;
  }

  updateQueue.clear();
  validUpdates.forEach((node, blockId) => updateQueue.set(blockId, node));

  if (isProcessing) return;
  isProcessing = true;
  window._isProcessing = true;

  try {
    updateQueue.forEach((node, blockId) => {
      if (CONFIG.debug) logger.debug(`Processing update for block: ${blockId}`);
      renderFunctionCall(node as HTMLPreElement, { current: isProcessing });
    });

    updateQueue.clear();

    const hasLargeStreaming = Array.from(streamingContentLengths.values()).some(
      length => length > CONFIG.largeContentThreshold,
    );

    if (hasLargeStreaming) {
      startProgressiveUpdates();
    }
  } catch (e) {
    logger.error('Error processing update queue:', e);
  } finally {
    isProcessing = false;
    window._isProcessing = false;
  }
};

// Expose shared state to window
if (typeof window !== 'undefined') {
  window._isProcessing = isProcessing;
  window._updateQueue = updateQueue;
  window._stalledStreams = window._stalledStreams || new Set<string>();
  window._stalledStreamRetryCount = window._stalledStreamRetryCount || new Map<string, number>();
  window.preExistingIncompleteBlocks = preExistingIncompleteBlocks;
  window._processUpdateQueue = processUpdateQueue;
}

/**
 * Process all function calls in the document
 */
export const processFunctionCalls = (): number => {
  const processedCount = checkForUnprocessedFunctionCalls();
  return processedCount;
};

// element -> textContent at which renderFunctionCall last declined it (not a tool call).
const nonToolText = new WeakMap<Element, string>();

const isGeminiDriftText = (text: string): boolean =>
  isGeminiHost() && mightBeGeminiDriftText(text);

const hasConnectedRenderedCard = (blockId: string | null): boolean => {
  if (!blockId) return false;
  const cached = renderedFunctionBlocks.get(blockId);
  if (cached && cached.isConnected) return true;
  const domCard = document.querySelector<HTMLElement>(
    `.function-block[data-block-id="${blockId}"], .function-block[data-block-id^="${blockId}-s"]`,
  );
  return Boolean(domCard && domCard.isConnected);
};

interface CachedCardEntry {
  id: string;
  card: HTMLDivElement;
}

const parseSegmentIndex = (id: string, baseBlockId: string): number | null => {
  if (id === baseBlockId) return 0;
  if (!id.startsWith(`${baseBlockId}-s`)) return null;
  const suffix = id.slice(baseBlockId.length + 2);
  if (!/^\d+$/.test(suffix)) return null;
  return Number(suffix);
};

/**
 * Single linear pass over renderedFunctionBlocks.
 * Zero allocations on the common hot path when every cached card is connected;
 * only groups cached cards by `_mcpSource` when at least one card is detached.
 */
const buildDetachedCardGroups = (): Map<HTMLElement, CachedCardEntry[]> | null => {
  let detachedSources: Set<HTMLElement> | null = null;
  for (const card of renderedFunctionBlocks.values()) {
    if (!card.isConnected) {
      const src = card._mcpSource;
      if (src && src.isConnected) {
        if (!detachedSources) detachedSources = new Set<HTMLElement>();
        detachedSources.add(src);
      }
    }
  }
  if (!detachedSources) return null;

  const groups = new Map<HTMLElement, CachedCardEntry[]>();
  for (const [id, card] of renderedFunctionBlocks.entries()) {
    const src = card._mcpSource;
    if (!src || !detachedSources.has(src)) continue;
    let list = groups.get(src);
    if (!list) {
      list = [];
      groups.set(src, list);
    }
    list.push({ id, card });
  }
  return groups;
};

/**
 * Re-attach detached cached `.function-block` card(s) belonging to `element` in segment order
 * without disturbing connected sibling cards, in-flight RPC result panels, or execution dedup state.
 */
const reattachDetachedCachedCards = (
  element: HTMLElement,
  baseBlockId: string,
  entries: readonly CachedCardEntry[],
): boolean => {
  const parent = element.parentNode;
  if (!element.isConnected || !parent) return false;

  const matching: Array<{ index: number; card: HTMLDivElement }> = [];
  let hasDetached = false;
  for (const entry of entries) {
    if (entry.card._mcpSource !== element) continue;
    const index = parseSegmentIndex(entry.id, baseBlockId);
    if (index === null) continue;
    matching.push({ index, card: entry.card });
    if (!entry.card.isConnected) hasDetached = true;
  }
  if (!hasDetached || matching.length === 0) return false;

  matching.sort((a, b) => a.index - b.index);
  let anchor: Node = element;
  let reattached = false;
  for (let i = matching.length - 1; i >= 0; i--) {
    const { card } = matching[i];
    if (card.isConnected && card.parentNode === parent) {
      anchor = card;
    } else if (!card.isConnected) {
      parent.insertBefore(card, anchor);
      anchor = card;
      reattached = true;
    }
  }

  if (reattached) {
    element.style.display = 'none';
  }
  return reattached;
};

/**
 * Check for unprocessed function calls in the document
 */
export const checkForUnprocessedFunctionCalls = (): number => {
  let processedCount = 0;

  // Sites that swap a code block's element after hydration (ChatGPT renders a placeholder, then the
  // final data-code-block node) leave the first card behind with no source; the new node gets its own
  // card below, so drop cards whose source is gone. Multi-call cards use `${blockId}-s${i}`.
  document.querySelectorAll<HTMLElement>('.function-block[data-block-id^="block-"]').forEach(card => {
    // Fast path: the card's own source is still attached. Only fall back to the document-wide
    // query (O(DOM) per card) when it isn't, e.g. the site replaced it with a same-id node.
    if (card._mcpSource?.isConnected) return;
    const sourceId = card.getAttribute('data-block-id')!.replace(/-s\d+$/, '');
    if (!document.querySelector(`[data-block-id="${sourceId}"]:not(.function-block)`)) card.remove();
  });

  // Get all pre/code elements in the document that might contain function calls
  const getTargetElements = (): HTMLElement[] => {
    const elements: HTMLElement[] = [];
    for (const selector of CONFIG.targetSelectors) {
      const found = document.querySelectorAll<HTMLElement>(selector);
      elements.push(...Array.from(found));
    }
    return elements;
  };

  // Single-pass cache grouping only when a cached card is actually detached.
  const detachedCardGroups = buildDetachedCardGroups();

  // Process each target element
  const elements = getTargetElements();
  for (const element of elements) {
    if (processedElements.has(element) && !element.closest('.function-block')) {
      const existingBlockId = element.getAttribute('data-block-id');
      const detachedEntries = existingBlockId ? detachedCardGroups?.get(element) : undefined;
      if (existingBlockId && detachedEntries && reattachDetachedCachedCards(element, existingBlockId, detachedEntries)) {
        processedCount++;
      }
      if (!hasConnectedRenderedCard(existingBlockId)) {
        // Fallback when no cached card could be re-attached and no card is connected in DOM:
        // recycle UI & stream monitoring refs and re-render, NEVER clearing executionTracker,
        // turn claims, or recovery budget (keep data-block-id so dedup stays intact).
        if (existingBlockId) {
          cleanupStreamMonitoring(existingBlockId);
          const matchesBlock = (id: string): boolean =>
            id === existingBlockId || id.startsWith(`${existingBlockId}-s`);
          Array.from(renderedFunctionBlocks.keys())
            .filter(matchesBlock)
            .forEach(id => renderedFunctionBlocks.delete(id));
          Array.from(stalledStreams)
            .filter(matchesBlock)
            .forEach(id => stalledStreams.delete(id));
          if (window._stalledStreams) {
            Array.from(window._stalledStreams)
              .filter(matchesBlock)
              .forEach(id => window._stalledStreams!.delete(id));
          }
          Array.from(streamingContentLengths.keys())
            .filter(key => key.startsWith(`${existingBlockId}-`))
            .forEach(key => streamingContentLengths.delete(key));
        }
        element.removeAttribute('data-monitored-node');
        processedElements.delete(element);
        nonToolText.delete(element);
        element.style.display = '';
      }
    }

    if (!processedElements.has(element) && !element.closest('.function-block')) {
      // Ordinary code blocks never enter processedElements; skip re-parsing them until their text changes.
      const text = element.textContent ?? '';
      const mayBeDrift = isGeminiDriftText(text);
      if (nonToolText.get(element) === text && !mayBeDrift) continue;

      const blockId =
        element.getAttribute('data-block-id') || `block-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

      const result = renderFunctionCall(element as HTMLPreElement, { current: false });
      if (result) {
        processedCount++;
        const actualBlockId = element.getAttribute('data-block-id') || blockId;
        monitorNode(element, actualBlockId);
        if (isGeminiHost()) {
          const hasIncompleteCard = Array.from(
            document.querySelectorAll<HTMLElement>(
              `.function-block[data-block-id="${actualBlockId}"], .function-block[data-block-id^="${actualBlockId}-s"]`,
            ),
          ).some(
            card =>
              !card.classList.contains('function-complete') &&
              (card.classList.contains('function-loading') || card.classList.contains('function-stalled')),
          );
          if (hasIncompleteCard) scanGeminiShorthandRecovery(element);
        }
      } else if (!processedElements.has(element)) {
        // Gemini-only: shorthand / inline / pseudo-JSONL / malformed protocol blocks are never
        // executed directly, but the current reply may need one recovery affordance.
        if (mayBeDrift) scanGeminiShorthandRecovery(element);
        nonToolText.set(element, text);
      }
    }
  }

  return processedCount;
};

// XML or (lenient, possibly partial/streaming) JSON function-call text. textContent is read once by
// the caller; the regex avoids trim() copying large subtrees' text.
const hasCallPattern = (text: string, allowArray = false): boolean =>
  text.includes('<function_calls>') ||
  text.includes('<invoke') ||
  (text.includes('"type"') && (text.includes('function_call') || text.includes('parameter'))) ||
  isGeminiDriftText(text) ||
  (text.length < 50 && (allowArray ? /^\s*[{[]/ : /^\s*\{/).test(text));

/**
 * Start direct monitoring of content for function calls
 */
export const startDirectMonitoring = (): void => {
  if (!CONFIG.enableDirectMonitoring) return;

  // Start with a clean slate
  stopDirectMonitoring();

  // Process any existing function calls
  processFunctionCalls();

  // Set up stalled stream detection
  startStalledStreamDetection();

  // Define a function to observe DOM changes and process new function calls
  const handleDomChanges = debounce(() => {
    if (!isProcessing) {
      const processedCount = checkForUnprocessedFunctionCalls();
      if (processedCount > 0 && CONFIG.debug) {
        logger.debug(`Processed ${processedCount} new function blocks`);
      }
    }
  }, CONFIG.updateThrottle);

  // Create a mutation observer to watch for changes to the DOM
  functionCallObserver = new MutationObserver(mutations => {
    const targetSel = CONFIG.targetSelectors;
    const targetSelJoined = targetSel.join(',');
    const streamSel = CONFIG.streamingContainerSelectors;
    const streamSelJoined = streamSel.join(',');
    let shouldProcess = false;
    let potentialFunctionCall = false;
    const checkedEnclosingTargets = new Set<Element>();

    for (const mutation of mutations) {
      // Per-block observers own already-monitored subtrees; the doc observer only needs
      // to detect *new* blocks. Skip mutations inside a monitored node or rendered block
      // so streaming chunks don't trigger a full-document rescan (O(n²) with chat length).
      const t: Node = mutation.target;
      const el = t.nodeType === Node.ELEMENT_NODE ? (t as Element) : t.parentElement;
      if (el && (el.closest('[data-monitored-node]') || el.closest('.function-block'))) continue;

      // Check if any added nodes might contain function calls
      if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
        for (const node of Array.from(mutation.addedNodes)) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            const element = node as Element;
            if (element.classList.contains('function-block')) continue; // our own card

            // Cheapest checks first; querySelector stops at the first match (querySelectorAll walked all).
            if (
              targetSel.some(sel => element.matches(sel)) ||
              element.querySelector(targetSelJoined) ||
              streamSel.some(sel => element.matches(sel)) ||
              element.querySelector(streamSelJoined) ||
              hasCallPattern(element.textContent || '')
            ) {
              potentialFunctionCall = true;
              shouldProcess = true;
              break;
            }
          } else if (node.nodeType === Node.TEXT_NODE && hasCallPattern(node.textContent || '')) {
            potentialFunctionCall = true;
            shouldProcess = true;
            break;
          }
        }
      } else if (mutation.type === 'characterData' && hasCallPattern(mutation.target.textContent || '', true)) {
        potentialFunctionCall = true;
        shouldProcess = true;
      }

      if (!shouldProcess && mutation.type === 'childList' && mutation.removedNodes.length > 0) {
        const hasDetachedLiveSource = (card: Element): boolean => {
          const src = (card as HTMLElement & { _mcpSource?: HTMLElement })._mcpSource;
          return !!src && src.isConnected && src.hasAttribute('data-block-id');
        };
        for (const node of Array.from(mutation.removedNodes)) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          const removedEl = node as Element;
          if (removedEl.classList.contains('function-block')) {
            if (hasDetachedLiveSource(removedEl)) {
              shouldProcess = true;
              break;
            }
          } else if (
            removedEl.querySelector('.function-block') &&
            Array.from(removedEl.querySelectorAll('.function-block')).some(hasDetachedLiveSource)
          ) {
            shouldProcess = true;
            break;
          }
        }
      }

      if (!shouldProcess && el && (mutation.type === 'childList' || mutation.type === 'characterData')) {
        const enclosingTarget = el.closest(targetSelJoined);
        if (enclosingTarget && !checkedEnclosingTargets.has(enclosingTarget)) {
          checkedEnclosingTargets.add(enclosingTarget);
          if (hasCallPattern(enclosingTarget.textContent || '', true)) {
            potentialFunctionCall = true;
            shouldProcess = true;
          }
        }
      }

      if (shouldProcess) break;
    }

    if (shouldProcess) {
      if (potentialFunctionCall && CONFIG.debug) {
        logger.debug('Potential function call detected, processing DOM changes');
      }
      // MutationObserver callbacks run before the next paint: rendering here (not after a
      // debounce) swaps raw call text for the card before it is ever painted. Already-rendered
      // blocks are skipped above, so this only scans until a new block gets its card.
      if (!isProcessing) checkForUnprocessedFunctionCalls();
      else handleDomChanges();
    }
  });

  // Configure the observer to watch for changes to the document
  functionCallObserver.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true, // Also watch for text content changes
  });

  if (CONFIG.debug) logger.debug('Direct monitoring started for function calls');
};

/**
 * Stop direct monitoring of content for function calls
 */
export const stopDirectMonitoring = (): void => {
  // Disconnect the main mutation observer
  if (functionCallObserver) {
    functionCallObserver.disconnect();
    functionCallObserver = null;
  }

  // Disconnect all streaming observers, periodic checkers, and debouncers
  Array.from(streamingObservers.keys()).forEach(id => cleanupStreamMonitoring(id));

  // Clear the streaming update timer
  if (updateThrottleTimer) {
    clearTimeout(updateThrottleTimer);
    updateThrottleTimer = null;
  }

  // Stop stalled stream detection
  stopStalledStreamDetection();

  if (CONFIG.debug) logger.debug('Direct monitoring stopped for function calls');
};

/**
 * Initialize the observer for function calls
 */
export const initializeObserver = (): void => {
  if (CONFIG.enableDirectMonitoring) {
    startDirectMonitoring();
  }
};

if (typeof document !== 'undefined' && !(document as any).__mcpGeminiReusedPreListenerBound) {
  (document as any).__mcpGeminiReusedPreListenerBound = true;
  document.addEventListener('mcp:gemini-reused-pre-mutated', (event: Event) => {
    const pre = (event as CustomEvent<{ element?: HTMLElement }>).detail?.element;
    if (!pre || !pre.isConnected) return;

    const oldBlockId = pre.getAttribute('data-block-id') || pre.getAttribute('data-monitored-node');
    if (oldBlockId) {
      cleanupStreamMonitoring(oldBlockId);

      document
        .querySelectorAll(`.function-block[data-block-id="${oldBlockId}"], .function-block[data-block-id^="${oldBlockId}-s"]`)
        .forEach(card => card.remove());

      renderedFunctionBlocks.delete(oldBlockId);
      Array.from(renderedFunctionBlocks.keys())
        .filter(k => k.startsWith(`${oldBlockId}-s`))
        .forEach(k => renderedFunctionBlocks.delete(k));

      executionTracker.executed.delete(oldBlockId);
      Array.from(executionTracker.executed)
        .filter(k => k.startsWith(`${oldBlockId}-s`))
        .forEach(k => executionTracker.executed.delete(k));

      performanceCleanup.clearBlockCache(oldBlockId);
    }

    pre.removeAttribute('data-block-id');
    pre.removeAttribute('data-monitored-node');
    processedElements.delete(pre);
    nonToolText.delete(pre);
    pre.style.display = '';

    if (!isProcessing) {
      checkForUnprocessedFunctionCalls();
    }
  });
}

let postRollbackRescanPending = false;

const schedulePostRollbackRescan = (): void => {
  if (postRollbackRescanPending) return;
  postRollbackRescanPending = true;
  const run = (): void => {
    if (isProcessing) {
      setTimeout(run, 0);
      return;
    }
    postRollbackRescanPending = false;
    checkForUnprocessedFunctionCalls();
  };
  if (typeof queueMicrotask === 'function') {
    queueMicrotask(run);
  } else {
    setTimeout(run, 0);
  }
};

/**
 * Safely roll back an incomplete/loading function block card when its source <pre> is confirmed
 * not to be an MCP call (or timed out while still unconfirmed), restoring the original <pre>
 * and queuing an asynchronous deduplicated rescan.
 */
export const rollbackLoadingFunctionBlock = (block: HTMLElement, blockId: string): boolean => {
  const cards = Array.from(
    document.querySelectorAll<HTMLElement>(
      `.function-block[data-block-id="${blockId}"], .function-block[data-block-id^="${blockId}-s"]`,
    ),
  );

  // Never roll back a card that has already completed
  if (cards.some(card => card.classList.contains('function-complete'))) {
    return false;
  }

  // 1-2 & 4 (partial): stop observers, periodicChecker, debouncer, and streaming maps
  cleanupStreamMonitoring(blockId);

  // 3: clear stalled stream state for base blockId and any segment ids
  const matchesBlock = (id: string): boolean => id === blockId || id.startsWith(`${blockId}-s`);
  Array.from(stalledStreams).filter(matchesBlock).forEach(id => stalledStreams.delete(id));
  Array.from(stalledStreamRetryCount.keys()).filter(matchesBlock).forEach(id => stalledStreamRetryCount.delete(id));
  if (window._stalledStreams) {
    Array.from(window._stalledStreams).filter(matchesBlock).forEach(id => window._stalledStreams!.delete(id));
  }
  if (window._stalledStreamRetryCount) {
    Array.from(window._stalledStreamRetryCount.keys())
      .filter(matchesBlock)
      .forEach(id => window._stalledStreamRetryCount!.delete(id));
  }

  // 4: clear streamingContentLengths for blockId-*
  Array.from(streamingContentLengths.keys())
    .filter(key => key.startsWith(`${blockId}-`))
    .forEach(key => streamingContentLengths.delete(key));

  // 5: remove cards from DOM and renderedFunctionBlocks
  cards.forEach(card => card.remove());
  Array.from(renderedFunctionBlocks.keys()).filter(matchesBlock).forEach(id => renderedFunctionBlocks.delete(id));

  // 6: clear executionTracker and performance cache
  Array.from(executionTracker.executed).filter(matchesBlock).forEach(id => executionTracker.executed.delete(id));
  performanceCleanup.clearBlockCache(blockId);

  // 7-8: restore original <pre> attributes, sets, and visibility
  block.removeAttribute('data-block-id');
  block.removeAttribute('data-monitored-node');
  processedElements.delete(block);
  nonToolText.delete(block);
  block.style.display = '';

  // Queue deduplicated async rescan so recovered <pre> immediately enters normal & shorthand scans
  schedulePostRollbackRescan();
  return true;
};

if (typeof document !== 'undefined' && !(document as any).__mcpRollbackLoadingBlockListenerBound) {
  (document as any).__mcpRollbackLoadingBlockListenerBound = true;
  document.addEventListener('mcp:rollback-loading-block', (event: Event) => {
    const detail = (event as CustomEvent<{ element?: HTMLElement; blockId?: string }>).detail;
    if (!detail?.element || !detail?.blockId) return;
    rollbackLoadingFunctionBlock(detail.element, detail.blockId);
  });
}
