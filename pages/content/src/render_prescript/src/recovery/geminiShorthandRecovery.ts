// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Gemini shorthand / drift / malformed-protocol recovery.
 *
 * Gemini sometimes answers a follow-up after a real tool result with a drifted JSON block
 * (bare shorthand, inline tool_call/function_call, pseudo-JSONL, or malformed JSONL protocol).
 * The extension never executes drifted/malformed JSON; this module surfaces one recovery
 * affordance for the current assistant reply and, only under the full automatic setup and
 * all existing safety gates, asks the existing adapter to send a short format reminder.
 */

import { createLogger } from '@extension/shared/lib/logger';
import { t } from '@extension/shared';
import {
  getGeminiToolResultSent,
  hasVisibleGeminiStopControl,
  isGeminiHost,
  isGeminiResponseHistorical,
  onGeminiTurnIdleOnce,
} from '../provenance/geminiTurnGate';
import {
  GEMINI_MODEL_RESPONSE_TURN_ID_ATTR,
  GEMINI_USER_PROMPT_BUBBLE_SELECTOR,
  GEMINI_USER_QUERY_SELECTOR,
  closestGeminiModelResponse,
  countGeminiUserQueries,
  queryGeminiModelResponses,
} from '../provenance/geminiDom';
import { getKnownAdvertisedToolNames } from '../utils/metaToolNames';
import { getCurrentConversationSessionId, isSameConversationContext } from '../provenance/conversationRoute';
import { canAutoRecover, consumeAutoRecovery } from './geminiRecoveryBudget';
import { requestGeminiRecovery } from './geminiRecoveryBridge';
import { isUnknownCatalogReady, type UnknownCatalogState } from './unknownToolPolicy';
import {
  classifyGeminiDrift,
  mightBeGeminiDriftText,
  mightBeGeminiShorthandText,
  parseGeminiShorthand,
  parseGeminiShorthandBlock,
  resolveDriftToolMatch,
  type DriftClassification,
  type DriftKind,
  type DriftToolMatch,
  type GeminiShorthandCall,
  type ResolveDriftToolMatchOptions,
} from './driftClassifier';

export {
  classifyGeminiDrift,
  mightBeGeminiDriftText,
  mightBeGeminiShorthandText,
  parseGeminiShorthand,
  parseGeminiShorthandBlock,
  resolveDriftToolMatch,
  type DriftClassification,
  type DriftKind,
  type DriftToolMatch,
  type GeminiShorthandCall,
  type ResolveDriftToolMatchOptions,
};

const logger = createLogger('GeminiShorthandRecovery');

export const SHORTHAND_HINT_ATTR = 'data-mcp-shorthand-hint';
export const GEMINI_MANUAL_RECOVERY_ATTR = 'data-mcp-recovery-manual';
const HINT_STATE_SENDING = 'sending';
const HINT_STATE_FAILED = 'failed';

export interface GeminiShorthandMatch {
  pre: HTMLPreElement;
  response: Element;
  calls: GeminiShorthandCall[];
  driftKind: DriftKind;
  /** Optional incomplete card anchoring the hint when the source <pre> is hidden */
  anchorCard?: HTMLElement | null;
  /** 兼容保留：首条调用的工具名与参数 */
  tool: string;
  args: Record<string, unknown>;
}

let handledResponses = new WeakSet<Element>();
let autoAttemptToken: number | null = null;
let autoInFlight = false;
let idleWakeupUnsub: (() => void) | null = null;
const hintOrigins = new WeakMap<HTMLElement, { href: string; sessionId: number | null }>();
const manualOrigins = new WeakMap<HTMLElement, { href: string; sessionId: number | null }>();

const stopIdleRescan = (): void => {
  if (idleWakeupUnsub !== null) {
    idleWakeupUnsub();
    idleWakeupUnsub = null;
  }
};

const isCompletedFunctionCard = (card: Element): boolean =>
  !card.classList.contains('function-loading') &&
  !card.classList.contains('function-stalled') &&
  !card.querySelector('.stalled-indicator');

const isIncompleteFunctionCard = (card: Element): boolean =>
  !isCompletedFunctionCard(card) &&
  (card.classList.contains('function-loading') || card.classList.contains('function-stalled'));

const findCardsForSource = (response: Element, pre: HTMLPreElement): HTMLElement[] => {
  const blockId = pre.getAttribute('data-block-id');
  return Array.from(response.querySelectorAll<HTMLElement>('.function-block')).filter(card => {
    if ((card as HTMLElement & { _mcpSource?: HTMLElement })._mcpSource === pre) return true;
    if (!blockId) return false;
    const cid = card.getAttribute('data-block-id');
    return cid === blockId || Boolean(cid && cid.startsWith(`${blockId}-s`));
  });
};

function scanAllRecoveryCandidates(): void {
  const candidates = new Set<HTMLElement>();
  document.querySelectorAll<HTMLElement>('pre').forEach(pre => candidates.add(pre));
  document
    .querySelectorAll<HTMLElement>('.function-block.function-loading, .function-block.function-stalled')
    .forEach(card => {
      const src = (card as HTMLElement & { _mcpSource?: HTMLElement })._mcpSource;
      if (src && src.isConnected) {
        candidates.add(src);
      }
    });
  candidates.forEach(pre => scanGeminiShorthandRecovery(pre));
}

/**
 * The block may complete while Gemini still shows Stop; subscribe once to the
 * turn gate's existing DOM observer so long turns (>30s) still wake up cleanly.
 */
const handleTurnIdleWakeup = (): void => {
  idleWakeupUnsub = null;
  scanAllRecoveryCandidates();
};

const scheduleIdleRescan = (): void => {
  if (typeof window === 'undefined') return;
  idleWakeupUnsub = onGeminiTurnIdleOnce(handleTurnIdleWakeup);
};

const advertisedTools = (): string[] => {
  const advertised = getKnownAdvertisedToolNames();
  if (advertised instanceof Set) return Array.from(advertised);
  if (Array.isArray(advertised)) {
    return advertised.map(entry => (typeof entry === 'string' ? entry : entry.name));
  }
  return [];
};

const enabledTools = (): string[] => {
  const enabled = typeof window !== 'undefined' ? ((window as any).__mcpToolEnablement as string[] | undefined) : undefined;
  return Array.isArray(enabled) ? enabled : [];
};

const isCatalogReadyForNamespaceRecovery = (advertised: readonly string[]): boolean => {
  if (typeof window === 'undefined') return false;
  const catalogState = (window as any).__mcpUnknownCatalogState as UnknownCatalogState | undefined;
  return isUnknownCatalogReady(catalogState, advertised);
};

const lastModelResponse = (): Element | null => {
  const responses = queryGeminiModelResponses();
  return responses.length > 0 ? responses[responses.length - 1] : null;
};

const isInsideRecoveryUi = (el: Element): boolean =>
  !!el.closest(`.function-block, #mcp-input-chips-host, [${SHORTHAND_HINT_ATTR}]`);

const countTopLevelPres = (root: Element): HTMLPreElement[] =>
  Array.from(root.querySelectorAll<HTMLPreElement>('pre')).filter(
    pre => !isInsideRecoveryUi(pre) && !pre.parentElement?.closest('pre'),
  );

/**
 * Scope body prose checks to the actual message body container (Legacy `message-content`,
 * Capsule `[data-model-response-turn-id]`) when it contains all top-level source `<pre>` nodes.
 * Falls back to `response` root for minimal test DOMs.
 */
const resolveResponseBodyRoot = (response: Element, pres: readonly HTMLPreElement[]): Element => {
  const legacyBody = response.querySelector('message-content');
  if (legacyBody && pres.every(p => legacyBody.contains(p))) {
    return legacyBody;
  }
  const capsuleBody = response.querySelector(`[${GEMINI_MODEL_RESPONSE_TURN_ID_ATTR}]`);
  if (capsuleBody && pres.every(p => capsuleBody.contains(p))) {
    return capsuleBody;
  }
  return response;
};

const cardBelongsToPres = (card: Element, pres: readonly HTMLPreElement[]): boolean => {
  const src = (card as HTMLElement & { _mcpSource?: HTMLElement })._mcpSource;
  if (src && pres.includes(src as HTMLPreElement)) return true;
  const cid = card.getAttribute('data-block-id');
  if (!cid) return false;
  return pres.some(p => {
    const bid = p.getAttribute('data-block-id');
    return Boolean(bid && (cid === bid || cid.startsWith(`${bid}-s`)));
  });
};

const hasResponseBodyProse = (response: Element, pres: readonly HTMLPreElement[]): boolean => {
  const bodyRoot = resolveResponseBodyRoot(response, pres);
  const clone = bodyRoot.cloneNode(true) as Element;
  clone
    .querySelectorAll(
      [
        '.function-block',
        'pre',
        'code',
        'code-block',
        '.code-block',
        '[data-testid="code-block"]',
        '[class*="code-block" i]',
        'button',
        '[role="button"]',
        'svg',
        'mat-icon',
        '.mat-icon',
        'model-thoughts',
        '[data-test-id*="thought" i]',
        '[class*="thinking" i]',
        '[class*="thought" i]',
        '[class*="toolbar" i]',
        '[class*="action" i]',
        '[class*="footer" i]',
        '[data-test-id="status-footer"]',
        '[data-test-id="status-container"][role="status"]',
        '[role="status"]',
        '[role="alert"]',
        '[class*="notice" i]',
        '[class*="banner" i]',
        '[data-test-id*="notice" i]',
        '[data-test-id*="banner" i]',
        '[data-testid*="notice" i]',
        '[data-testid*="banner" i]',
        '[class*="label" i]',
        '[aria-hidden="true"]',
        '.cdk-visually-hidden',
        '.sr-only',
        `[${SHORTHAND_HINT_ATTR}]`,
      ].join(','),
    )
    .forEach(node => node.remove());
  return (clone.textContent || '').replace(/\s+/g, '').length > 0;
};

const inspectRecoveryResponse = (
  response: Element,
  pre: HTMLPreElement,
): { pres: HTMLPreElement[]; allMalformedProtocol: boolean; allCallsEnabled: boolean } | null => {
  const pres = countTopLevelPres(response);
  if (pres.length === 0 || !pres.includes(pre)) return null;

  const cards = Array.from(response.querySelectorAll('.function-block'));
  // Mixed-call guard: if any card in this response already completed, keep recovery manual-only.
  if (cards.some(isCompletedFunctionCard)) return null;
  // Allow only incomplete loading/stalled cards belonging to the candidate source <pre>s.
  if (cards.some(card => !isIncompleteFunctionCard(card) || !cardBelongsToPres(card, pres))) {
    return null;
  }

  const advertised = advertisedTools();
  const enabled = enabledTools();
  const catalogReady = isCatalogReadyForNamespaceRecovery(advertised);
  let allMalformedProtocol = true;
  let allCallsEnabled = true;
  for (const candidate of pres) {
    const classification = classifyGeminiDrift(candidate.textContent || '');
    if (!classification || classification.calls.length === 0) return null;
    if (classification.driftKind !== 'malformed_protocol') {
      allMalformedProtocol = false;
    }
    for (const call of classification.calls) {
      const resolved = resolveDriftToolMatch(call, advertised, enabled, { catalogReady });
      if (resolved === null) return null;
      if (resolved.isEnabled !== true) {
        allCallsEnabled = false;
      }
    }
  }
  return { pres, allMalformedProtocol, allCallsEnabled };
};

/**
 * Strict shorthand-only response check: the reply may contain one or more
 * drift/malformed blocks (and their unexecuted loading/stalled cards), but no completed
 * tool cards (mixed-call stays manual-only), no prose, and no unrelated content.
 */
export const isGeminiShorthandOnlyResponse = (response: Element, pre: HTMLPreElement): boolean => {
  const inspected = inspectRecoveryResponse(response, pre);
  return inspected !== null && !hasResponseBodyProse(response, inspected.pres);
};

const automationFullyOn = (): boolean => {
  if (typeof window === 'undefined') return false;
  const state = (window as any).__mcpAutomationState;
  return state?.autoExecute === true && state?.autoInsert === true && state?.autoSubmit === true;
};

const trustedSendMatches = (): boolean => {
  const sent = getGeminiToolResultSent();
  if (!sent) return false;
  if (typeof location === 'undefined') return false;
  if (!isSameConversationContext(sent.href, window.location.href, sent.sessionId)) return false;
  // The extension's send adds one user bubble (the result). More than that means the user has
  // already moved on to another turn, which this repair must not answer.
  return countGeminiUserQueries() <= sent.userQueryCountAtSend + 1;
};

const findMatch = (element: HTMLElement): GeminiShorthandMatch | null => {
  if (!(element instanceof HTMLPreElement)) return null;
  if (isInsideRecoveryUi(element)) return null;
  if (element.parentElement?.closest('pre')) return null;
  if (
    element.closest(
      `${GEMINI_USER_QUERY_SELECTOR}, ${GEMINI_USER_PROMPT_BUBBLE_SELECTOR}, blockquote, q, [class*="quote" i]`,
    )
  ) {
    return null;
  }

  const response = closestGeminiModelResponse(element);
  if (!response) return null;
  if (response !== lastModelResponse()) return null;
  if (isGeminiResponseHistorical(element)) return null;

  const sourceCards = findCardsForSource(response, element);
  if (sourceCards.length > 0 && sourceCards.every(isCompletedFunctionCard)) {
    return null;
  }

  const classification = classifyGeminiDrift(element.textContent || '');
  if (!classification || classification.calls.length === 0) return null;
  const advertised = advertisedTools();
  const enabled = enabledTools();
  const catalogReady = isCatalogReadyForNamespaceRecovery(advertised);
  if (!classification.calls.every(c => resolveDriftToolMatch(c, advertised, enabled, { catalogReady }) !== null)) {
    return null;
  }

  const incompleteCards = sourceCards.filter(isIncompleteFunctionCard);
  const anchorCard = incompleteCards.length > 0 ? incompleteCards[incompleteCards.length - 1] : null;

  return {
    pre: element,
    response,
    calls: classification.calls,
    driftKind: classification.driftKind,
    anchorCard,
    tool: classification.calls[0].tool,
    args: classification.calls[0].args,
  };
};

const setHintState = (hint: HTMLElement, state: string | null): void => {
  if (state) hint.setAttribute('data-state', state);
  else hint.removeAttribute('data-state');
  const button = hint.querySelector<HTMLButtonElement>('[data-mcp-shorthand-retry]');
  if (button) {
    button.disabled = state === HINT_STATE_SENDING;
    if (button instanceof HTMLButtonElement) button.style.opacity = state === HINT_STATE_SENDING ? '0.6' : '1';
    button.style.cursor = state === HINT_STATE_SENDING ? 'default' : 'pointer';
  }
};

const CODE_BLOCK_WRAPPER_SELECTOR = 'code-block, .code-block, [data-testid="code-block"]';
const QUOTED_OR_USER_SELECTOR = `${GEMINI_USER_QUERY_SELECTOR}, ${GEMINI_USER_PROMPT_BUBBLE_SELECTOR}, blockquote, q, [class*="quote" i]`;

const isContainerHidden = (el: HTMLElement): boolean => {
  if (el.style.display === 'none' || el.hidden) return true;
  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    return window.getComputedStyle(el).display === 'none';
  }
  return false;
};

/**
 * Anchor recovery banners outside Gemini's always-dark code-block shell whenever a visible
 * wrapper lives inside `response`, so `color: inherit` matches the page surface in both light
 * and dark themes and multi-call cards stay contiguous. Never inspect the source `<pre>`'s
 * own display state because the renderer intentionally hides `<pre>` while its wrapper is visible.
 */
const resolveBannerAnchor = (
  primary: HTMLElement,
  response: Element,
  fallback?: HTMLElement | null,
): HTMLElement => {
  const wrapper = primary.closest<HTMLElement>(CODE_BLOCK_WRAPPER_SELECTOR);
  if (wrapper && wrapper.isConnected && response.contains(wrapper) && !isContainerHidden(wrapper)) {
    return wrapper;
  }
  if (fallback && fallback.isConnected && response.contains(fallback)) {
    const fallbackWrapper = fallback.closest<HTMLElement>(CODE_BLOCK_WRAPPER_SELECTOR);
    if (
      fallbackWrapper &&
      fallbackWrapper.isConnected &&
      response.contains(fallbackWrapper) &&
      !isContainerHidden(fallbackWrapper)
    ) {
      return fallbackWrapper;
    }
    return fallback;
  }
  return primary;
};

const createHint = (match: GeminiShorthandMatch): HTMLElement => {
  const { pre, response, anchorCard } = match;
  const hint = document.createElement('div');
  hint.setAttribute(SHORTHAND_HINT_ATTR, '1');
  hint.setAttribute('role', 'note');
  Object.assign(hint.style, {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    margin: '6px 0 10px',
    padding: '6px 8px',
    borderRadius: '10px',
    border: '1px solid rgba(128, 128, 128, 0.35)',
    background: 'rgba(128, 128, 128, 0.08)',
    font: '12px system-ui, -apple-system, sans-serif',
    color: 'inherit',
    maxWidth: '100%',
  } as Partial<CSSStyleDeclaration>);

  const label = document.createElement('span');
  label.textContent = t('shorthand.detected');
  label.style.opacity = '0.85';

  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('data-mcp-shorthand-retry', '1');
  button.textContent = t('shorthand.retry');
  Object.assign(button.style, {
    font: 'inherit',
    fontWeight: '600',
    padding: '4px 10px',
    borderRadius: '999px',
    border: '1px solid rgba(26, 115, 232, 0.45)',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
  } as Partial<CSSStyleDeclaration>);
  button.addEventListener('click', event => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopPropagation();
    requestRetry(match, hint, true);
  });

  hint.append(label, button);
  const anchor = resolveBannerAnchor(pre, response, pre.isConnected ? pre : anchorCard);
  anchor.parentNode?.insertBefore(hint, anchor.nextSibling);
  hintOrigins.set(hint, {
    href: typeof location !== 'undefined' ? window.location.href : '',
    sessionId: getCurrentConversationSessionId(),
  });
  return hint;
};

const requestRetry = (match: GeminiShorthandMatch, hint: HTMLElement, manual: boolean): void => {
  if (hint.getAttribute('data-state') === HINT_STATE_SENDING) return;
  setHintState(hint, HINT_STATE_SENDING);
  // If no adapter/service answers (e.g. automation is still starting), leave the hint retryable.
  window.setTimeout(() => {
    if (hint.isConnected && hint.getAttribute('data-state') === HINT_STATE_SENDING) {
      setHintState(hint, HINT_STATE_FAILED);
    }
  }, 10000);
  const origin = hintOrigins.get(hint) ?? {
    href: typeof location !== 'undefined' ? window.location.href : '',
    sessionId: getCurrentConversationSessionId(),
  };
  const handled = requestGeminiRecovery({
    element: match.pre,
    response: match.response,
    hint,
    manual,
    mode: 'shorthand',
    href: origin.href,
    sessionId: origin.sessionId,
  });
  if (!handled) setHintState(hint, HINT_STATE_FAILED);
};

const ensureHint = (match: GeminiShorthandMatch): HTMLElement | null => {
  const existing = match.response.querySelector<HTMLElement>(`[${SHORTHAND_HINT_ATTR}]`);
  if (existing) return existing;
  if (handledResponses.has(match.response)) return null;
  handledResponses.add(match.response);
  return createHint(match);
};

const maybeRequestAutomaticRetry = (match: GeminiShorthandMatch, hint: HTMLElement | null): void => {
  if (!hint || autoInFlight) return;
  if (!automationFullyOn()) return;
  if (hasVisibleGeminiStopControl()) return;
  const sent = getGeminiToolResultSent();
  if (!sent || autoAttemptToken === sent.token) return; // one repair per real tool result
  const sessionId = getCurrentConversationSessionId();
  if (!canAutoRecover(sessionId)) return; // one automatic full-instructions retry per failure chain
  if (!trustedSendMatches()) return;
  const inspected = inspectRecoveryResponse(match.response, match.pre);
  if (!inspected || !inspected.allCallsEnabled) return;
  if (!inspected.allMalformedProtocol && hasResponseBodyProse(match.response, inspected.pres)) return;

  autoAttemptToken = sent.token;
  autoInFlight = true;
  consumeAutoRecovery(sessionId);
  logger.debug('Automatic Gemini shorthand recovery requested', {
    tool: match.tool,
    driftKind: match.driftKind,
    token: sent.token,
  });
  requestRetry(match, hint, false);
};

/**
 * Called from the real detection entry for every non-tool target block and incomplete
 * loading/stalled card source. Cheap and idempotent.
 */
export const scanGeminiShorthandRecovery = (element: HTMLElement): void => {
  if (!isGeminiHost()) return;
  if (hasVisibleGeminiStopControl()) {
    const response = closestGeminiModelResponse(element);
    const hasIncomplete =
      element instanceof HTMLPreElement && response
        ? findCardsForSource(response, element).some(isIncompleteFunctionCard)
        : false;
    if (hasIncomplete || classifyGeminiDrift(element.textContent || '')) {
      scheduleIdleRescan();
    }
    return;
  }
  const match = findMatch(element);
  if (!match) return;
  const existingHint = match.response.querySelector<HTMLElement>(`[${SHORTHAND_HINT_ATTR}]`);
  if (!existingHint && handledResponses.has(match.response)) return;
  const hint = existingHint ?? ensureHint(match);
  if (hint && hint.getAttribute('data-state') !== HINT_STATE_SENDING) {
    maybeRequestAutomaticRetry(match, hint);
  }
};

if (typeof document !== 'undefined' && !(document as any).__mcpGeminiShorthandResultListenerBound) {
  (document as any).__mcpGeminiShorthandResultListenerBound = true;
  document.addEventListener('mcp:gemini-shorthand-retry-result', (event: Event) => {
    const detail = (event as CustomEvent<{ element?: HTMLElement; hint?: HTMLElement; ok?: boolean }>).detail;
    const element = detail?.element;
    if (!element) return;
    autoInFlight = false;
    const hint =
      detail?.hint instanceof HTMLElement
        ? detail.hint
        : closestGeminiModelResponse(element)?.querySelector<HTMLElement>(`[${SHORTHAND_HINT_ATTR}]`) ?? null;
    if (!hint) return;
    if (detail?.ok) hint.remove();
    else setHintState(hint, HINT_STATE_FAILED);
  });
}

if (typeof document !== 'undefined' && !(document as any).__mcpGeminiAbruptStreamRecoveryListenerBound) {
  (document as any).__mcpGeminiAbruptStreamRecoveryListenerBound = true;
  document.addEventListener('stream-abruptly-ended', (event: Event) => {
    if (!isGeminiHost()) return;
    const card = (event as CustomEvent<{ element?: HTMLElement }>).detail?.element;
    const source = (card as (HTMLElement & { _mcpSource?: HTMLElement }) | undefined)?._mcpSource;
    if (source && source.isConnected) {
      scanGeminiShorthandRecovery(source);
    }
  });
}

const hasRemainingRecoveryNeed = (response: Element): boolean => {
  const cards = Array.from(response.querySelectorAll('.function-block'));
  if (cards.some(isIncompleteFunctionCard)) {
    return true;
  }
  const advertised = advertisedTools();
  const enabled = enabledTools();
  const catalogReady = isCatalogReadyForNamespaceRecovery(advertised);
  for (const pre of countTopLevelPres(response)) {
    if (pre.closest(QUOTED_OR_USER_SELECTOR)) continue;
    const sourceCards = findCardsForSource(response, pre);
    if (sourceCards.length > 0 && sourceCards.every(isCompletedFunctionCard)) {
      continue;
    }
    const classification = classifyGeminiDrift(pre.textContent || '');
    if (!classification || classification.calls.length === 0) continue;
    if (classification.calls.every(c => resolveDriftToolMatch(c, advertised, enabled, { catalogReady }) !== null)) {
      return true;
    }
  }
  return false;
};

const retireStaleShorthandHint = (card: HTMLElement): void => {
  if (!isGeminiHost() || !card.isConnected) return;
  const response = closestGeminiModelResponse(card);
  if (!response) return;
  const hint = response.querySelector<HTMLElement>(`[${SHORTHAND_HINT_ATTR}]`);
  if (!hint) return;
  if (hasRemainingRecoveryNeed(response)) return;
  hint.remove();
  handledResponses.delete(response);
};

if (typeof document !== 'undefined' && !(document as any).__mcpGeminiCompletedRecoveryCleanupBound) {
  (document as any).__mcpGeminiCompletedRecoveryCleanupBound = true;
  document.addEventListener('mcp:function-call-completed', (event: Event) => {
    if (!isGeminiHost()) return;
    const card = (event as CustomEvent<{ card?: HTMLElement }>).detail?.card;
    if (!card) return;
    queueMicrotask(() => {
      retireStaleShorthandHint(card);
    });
  });
}

/**
 * Manual full-instructions entry anchored to the exact card that failed. Never look up a card by
 * callId: Gemini can reuse the same callId in a later turn, and the first match may be historical.
 * One entry per response/turn.
 */
export const showGeminiRecoveryManualEntry = (
  block: HTMLElement | null,
  errorMarker: string,
  baselineUserQueries: number,
): void => {
  if (!isGeminiHost() || !block || !block.isConnected) return;
  const response = closestGeminiModelResponse(block);
  if (!response) return;
  // A new failure supersedes older turns' entries; only the current failure turn keeps one.
  document.querySelectorAll(`[${GEMINI_MANUAL_RECOVERY_ATTR}]`).forEach(node => {
    if (closestGeminiModelResponse(node) !== response) node.remove();
  });
  if (
    response.querySelector(`[${GEMINI_MANUAL_RECOVERY_ATTR}]`) ||
    block.querySelector(`[${GEMINI_MANUAL_RECOVERY_ATTR}]`) ||
    block.nextElementSibling?.hasAttribute(GEMINI_MANUAL_RECOVERY_ATTR)
  ) {
    return;
  }

  const entry = document.createElement('div');
  entry.setAttribute(GEMINI_MANUAL_RECOVERY_ATTR, '1');
  Object.assign(entry.style, {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '8px',
    margin: '6px 0 10px',
    padding: '6px 8px',
    borderRadius: '10px',
    border: '1px solid rgba(128, 128, 128, 0.35)',
    background: 'rgba(128, 128, 128, 0.08)',
    font: '12px system-ui, -apple-system, sans-serif',
    color: 'inherit',
    maxWidth: '100%',
  } as Partial<CSSStyleDeclaration>);

  const label = document.createElement('span');
  label.textContent = t('recovery.manualHint');
  label.style.opacity = '0.85';

  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('data-mcp-recovery-manual-retry', '1');
  button.textContent = t('recovery.manualFullInstructions');
  Object.assign(button.style, {
    font: 'inherit',
    fontWeight: '600',
    padding: '4px 10px',
    borderRadius: '999px',
    border: '1px solid rgba(26, 115, 232, 0.45)',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
  } as Partial<CSSStyleDeclaration>);
  button.addEventListener('click', event => {
    if (!event.isTrusted) return;
    event.preventDefault();
    event.stopPropagation();
    const origin = manualOrigins.get(entry) ?? {
      href: typeof location !== 'undefined' ? window.location.href : '',
      sessionId: getCurrentConversationSessionId(),
    };
    const handled = requestGeminiRecovery({
      element: block,
      response: closestGeminiModelResponse(block),
      hint: entry,
      manual: true,
      mode: 'error-manual',
      href: origin.href,
      sessionId: origin.sessionId,
      guard: {
        response,
        baselineUserQueries,
        errorMarker: errorMarker.trim() || 'ERROR:',
      },
    });
    if (!handled) entry.setAttribute('data-state', 'failed');
  });

  entry.append(label, button);
  manualOrigins.set(entry, {
    href: typeof location !== 'undefined' ? window.location.href : '',
    sessionId: getCurrentConversationSessionId(),
  });
  const anchor = resolveBannerAnchor(block, response, block);
  anchor.parentNode?.insertBefore(entry, anchor.nextSibling);
};

export const resetGeminiShorthandRecoveryForTests = (): void => {
  handledResponses = new WeakSet<Element>();
  autoAttemptToken = null;
  autoInFlight = false;
  stopIdleRescan();
  document.querySelectorAll(`[${SHORTHAND_HINT_ATTR}], [${GEMINI_MANUAL_RECOVERY_ATTR}]`).forEach(node => node.remove());
};
