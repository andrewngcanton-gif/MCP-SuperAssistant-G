// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Gemini shorthand-call recovery.
 *
 * Gemini sometimes answers a follow-up after a real tool result with a standalone
 * {"tool": "...", "args": {...}} code block. The extension never executes that JSON; this module
 * only surfaces one recovery affordance for the current assistant reply and, only under the full
 * automatic setup, asks the existing adapter to send a short format reminder.
 */

import { createLogger } from '@extension/shared/lib/logger';
import { t } from '@extension/shared';
import {
  getGeminiToolResultSent,
  hasVisibleGeminiStopControl,
  isGeminiHost,
  isGeminiResponseHistorical,
} from '../provenance/geminiTurnGate';
import {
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

const logger = createLogger('GeminiShorthandRecovery');

export const SHORTHAND_HINT_ATTR = 'data-mcp-shorthand-hint';
export const GEMINI_MANUAL_RECOVERY_ATTR = 'data-mcp-recovery-manual';
const HINT_STATE_SENDING = 'sending';
const HINT_STATE_FAILED = 'failed';

export interface GeminiShorthandMatch {
  pre: HTMLPreElement;
  response: Element;
  tool: string;
  args: Record<string, unknown>;
}

let handledResponses = new WeakSet<Element>();
let autoAttemptToken: number | null = null;
let autoInFlight = false;
let idleRescanTimer: number | null = null;
const hintOrigins = new WeakMap<HTMLElement, { href: string; sessionId: number | null }>();
const manualOrigins = new WeakMap<HTMLElement, { href: string; sessionId: number | null }>();
let idleRescanDeadline = 0;

const stopIdleRescan = (): void => {
  if (idleRescanTimer !== null) {
    window.clearInterval(idleRescanTimer);
    idleRescanTimer = null;
  }
};

function scanAllShorthandPres(): void {
  document.querySelectorAll<HTMLElement>('pre').forEach(pre => scanGeminiShorthandRecovery(pre));
}

/** The block may complete while Gemini still shows Stop; rescan once the turn is idle. */
const scheduleIdleRescan = (): void => {
  if (idleRescanTimer !== null || typeof window === 'undefined') return;
  idleRescanDeadline = Date.now() + 30000;
  idleRescanTimer = window.setInterval(() => {
    if (!hasVisibleGeminiStopControl()) {
      stopIdleRescan();
      scanAllShorthandPres();
      return;
    }
    if (Date.now() > idleRescanDeadline) stopIdleRescan();
  }, 400);
};

/**
 * Parse exactly one complete shorthand object. `tool` must be a non-empty string and `args` a
 * plain object; extra top-level fields are rejected so a normal response containing same-named
 * fields never matches. JSONL call streams fail JSON.parse and stay on the normal path.
 */
export const parseGeminiShorthand = (text: string): { tool: string; args: Record<string, unknown> } | null => {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 2 || !keys.includes('tool') || !keys.includes('args')) return null;
  if (typeof record.tool !== 'string' || record.tool.trim().length === 0) return null;
  const args = record.args;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  return { tool: record.tool.trim(), args: args as Record<string, unknown> };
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

const isKnownTool = (tool: string): boolean => advertisedTools().includes(tool);
const isEnabledTool = (tool: string): boolean => enabledTools().includes(tool);

const lastModelResponse = (): Element | null => {
  const responses = queryGeminiModelResponses();
  return responses.length > 0 ? responses[responses.length - 1] : null;
};

const isInsideRecoveryUi = (el: Element): boolean =>
  !!el.closest(`.function-block, #mcp-input-chips-host, [${SHORTHAND_HINT_ATTR}]`);

const countTopLevelPres = (root: Element): HTMLPreElement[] =>
  Array.from(root.querySelectorAll<HTMLPreElement>('pre')).filter(pre => !pre.parentElement?.closest('pre'));

/**
 * Automatic recovery is stricter than the manual hint: the reply may contain one or more
 * shorthand blocks but no prose, examples, normal tool cards, thinking or UI labels.
 */
export const isGeminiShorthandOnlyResponse = (response: Element, pre: HTMLPreElement): boolean => {
  if (response.querySelector('.function-block')) return false;
  const pres = countTopLevelPres(response);
  if (pres.length === 0 || !pres.includes(pre)) return false;
  let sawKnownTool = false;
  for (const candidate of pres) {
    const parsed = parseGeminiShorthand(candidate.textContent || '');
    if (!parsed) return false;
    if (isKnownTool(parsed.tool)) sawKnownTool = true;
  }
  if (!sawKnownTool) return false;

  const clone = response.cloneNode(true) as Element;
  clone
    .querySelectorAll(
      [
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
        '[class*="thinking" i]',
        '[class*="thought" i]',
        '[class*="toolbar" i]',
        '[class*="action" i]',
        '[class*="footer" i]',
        '[class*="label" i]',
        '[aria-hidden="true"]',
        '.cdk-visually-hidden',
        '.sr-only',
        `[${SHORTHAND_HINT_ATTR}]`,
      ].join(','),
    )
    .forEach(node => node.remove());
  return (clone.textContent || '').replace(/\s+/g, '').length === 0;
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

  const parsed = parseGeminiShorthand(element.textContent || '');
  if (!parsed) return null;
  if (!isKnownTool(parsed.tool)) return null;
  return { pre: element, response, tool: parsed.tool, args: parsed.args };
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

const createHint = (match: GeminiShorthandMatch): HTMLElement => {
  const { pre } = match;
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
  const anchor = pre.closest('code-block, .code-block, [data-testid="code-block"]') ?? pre;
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
  if (!isGeminiShorthandOnlyResponse(match.response, match.pre)) return;
  if (!isEnabledTool(match.tool)) return;
  const sent = getGeminiToolResultSent();
  if (!sent || !trustedSendMatches()) return;
  if (autoAttemptToken === sent.token) return; // one repair per real tool result
  const sessionId = getCurrentConversationSessionId();
  if (!canAutoRecover(sessionId)) return; // one automatic full-instructions retry per failure chain

  autoAttemptToken = sent.token;
  autoInFlight = true;
  consumeAutoRecovery(sessionId);
  logger.debug('Automatic Gemini shorthand recovery requested', { tool: match.tool, token: sent.token });
  requestRetry(match, hint, false);
};

/**
 * Called from the real detection entry for every non-tool target block. Cheap and idempotent.
 */
export const scanGeminiShorthandRecovery = (element: HTMLElement): void => {
  if (!isGeminiHost()) return;
  const response = closestGeminiModelResponse(element);
  if (response && (response.querySelector(`[${SHORTHAND_HINT_ATTR}]`) || handledResponses.has(response))) return;
  if (hasVisibleGeminiStopControl()) {
    if (parseGeminiShorthand(element.textContent || '')) scheduleIdleRescan();
    return;
  }
  const match = findMatch(element);
  if (!match) return;
  const hint = ensureHint(match);
  maybeRequestAutomaticRetry(match, hint);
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
  block.parentNode?.insertBefore(entry, block.nextSibling);
};

export const resetGeminiShorthandRecoveryForTests = (): void => {
  handledResponses = new WeakSet<Element>();
  autoAttemptToken = null;
  autoInFlight = false;
  stopIdleRescan();
  document.querySelectorAll(`[${SHORTHAND_HINT_ATTR}], [${GEMINI_MANUAL_RECOVERY_ATTR}]`).forEach(node => node.remove());
};
