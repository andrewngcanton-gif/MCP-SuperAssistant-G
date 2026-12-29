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
import { readJsonObjectRecords, type JsonRecordEntry } from '../parser/jsonRecordReader';

const logger = createLogger('GeminiShorthandRecovery');

export const SHORTHAND_HINT_ATTR = 'data-mcp-shorthand-hint';
export const GEMINI_MANUAL_RECOVERY_ATTR = 'data-mcp-recovery-manual';
const HINT_STATE_SENDING = 'sending';
const HINT_STATE_FAILED = 'failed';

export interface GeminiShorthandCall {
  tool: string;
  args: Record<string, unknown>;
  kind: 'bare' | 'tool_call' | 'function_call';
  id?: string | number;
  /** Only used when kind === 'function_call': true if followed by parameter / description / function_call_end */
  hasProtocolFollowUp?: boolean;
}

export interface GeminiShorthandMatch {
  pre: HTMLPreElement;
  response: Element;
  calls: GeminiShorthandCall[];
  /** 兼容保留：首条调用的工具名与参数 */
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
 * Parse exactly one complete shorthand object. The tool name must be a non-empty string and the
 * payload field (`args`, `arguments`, `params`, or `parameters` for `tool`; `args` or `arguments`
 * for `name`) a plain object; extra top-level fields are rejected so a normal response containing
 * same-named fields never matches. JSONL call streams fail JSON.parse and stay on the normal path.
 */
const TOOL_ARGS_KEYS = ['args', 'arguments', 'params', 'parameters'] as const;
const NAME_ARGS_KEYS = ['args', 'arguments'] as const;

/** Cheap pre-filter shared with mutationObserver so candidate blocks stay in sync with the parser. */
export const mightBeGeminiShorthandText = (text: string): boolean => {
  if (text.includes('"tool"')) {
    if (text.includes('"type"') && text.includes('"function_call"')) return true;
    return TOOL_ARGS_KEYS.some(k => text.includes(`"${k}"`));
  }
  if (text.includes('"name"')) {
    if (text.includes('"type"')) {
      if (text.includes('"function_call"')) return true;
      return TOOL_ARGS_KEYS.some(k => text.includes(`"${k}"`));
    }
    return NAME_ARGS_KEYS.some(k => text.includes(`"${k}"`));
  }
  return false;
};

const parseSingleShorthandRecord = (parsed: unknown): GeminiShorthandCall | null => {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);

  const isPlainArgs = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === 'object' && !Array.isArray(v);

  const extractArgs = (allowedKeys: readonly string[]): Record<string, unknown> | null => {
    const matched = allowedKeys.filter(k => keys.includes(k));
    if (matched.length !== 1) return null;
    const val = record[matched[0]];
    return isPlainArgs(val) ? val : null;
  };

  if (keys.length === 2) {
    if (keys.includes('tool')) {
      if (typeof record.tool !== 'string' || record.tool.trim().length === 0) return null;
      const args = extractArgs(TOOL_ARGS_KEYS);
      if (!args) return null;
      return { tool: record.tool.trim(), args, kind: 'bare' };
    }
    if (keys.includes('name')) {
      if (typeof record.name !== 'string' || record.name.trim().length === 0) return null;
      const args = extractArgs(NAME_ARGS_KEYS);
      if (!args) return null;
      return { tool: record.name.trim(), args, kind: 'bare' };
    }
  }

  const hasType = keys.includes('type');
  const toolKey = keys.includes('tool') ? 'tool' : keys.includes('name') ? 'name' : null;
  if (hasType && toolKey && !(keys.includes('tool') && keys.includes('name'))) {
    const args = extractArgs(TOOL_ARGS_KEYS);
    const hasId = keys.includes('id');
    const isThreeKeyToolCall = keys.length === 3 && !hasId && !!args;
    const isFourKeyToolCall = keys.length === 4 && hasId && !!args;
    if (isThreeKeyToolCall || isFourKeyToolCall) {
      if (record.type !== 'tool_call') return null;
      const rawTool = record[toolKey];
      if (typeof rawTool !== 'string' || rawTool.trim().length === 0) return null;
      if (isFourKeyToolCall) {
        const id = record.id;
        const validId =
          typeof id === 'string'
            ? id.trim().length > 0
            : typeof id === 'number' && Number.isFinite(id);
        if (!validId) return null;
        return {
          tool: rawTool.trim(),
          args,
          kind: 'tool_call',
          id: typeof id === 'string' ? id.trim() : (id as number),
        };
      }
      return { tool: rawTool.trim(), args, kind: 'tool_call' };
    }
  }

  return null;
};

const isValidDriftId = (id: unknown): id is string | number =>
  (typeof id === 'string' && id.trim().length > 0) || (typeof id === 'number' && Number.isFinite(id));

const normalizeDriftId = (id: string | number): string | number => (typeof id === 'string' ? id.trim() : id);

/**
 * Parse pseudo-JSONL drift blocks using `type: "function_call"` + `parameter`/`description`/`function_call_end`.
 * Rejects any block containing `function_call_start`, unknown types, or extra keys (such as `args`).
 */
const parsePseudoJsonlDrift = (records: readonly JsonRecordEntry[]): GeminiShorthandCall[] | null => {
  if (records.length === 0) return null;
  if (records.some(r => r.parsed?.type === 'function_call_start')) return null;
  if (records[0].parsed?.type !== 'function_call') return null;

  const calls: GeminiShorthandCall[] = [];
  let current: GeminiShorthandCall | null = null;

  for (const entry of records) {
    const rec = entry.parsed;
    if (!rec) return null;
    const keys = Object.keys(rec);
    const type = rec.type;

    if (type === 'function_call') {
      const hasName = keys.includes('name');
      const hasTool = keys.includes('tool');
      if (hasName === hasTool) return null;
      const toolKey = hasName ? 'name' : 'tool';
      const rawTool = rec[toolKey];
      if (typeof rawTool !== 'string' || rawTool.trim().length === 0) return null;

      const hasCallId = keys.includes('call_id');
      const hasId = keys.includes('id');
      if (hasCallId && hasId) return null;
      const idKey = hasCallId ? 'call_id' : hasId ? 'id' : null;
      let id: string | number | undefined;
      if (idKey) {
        if (!isValidDriftId(rec[idKey])) return null;
        id = normalizeDriftId(rec[idKey] as string | number);
      }

      const expectedKeyCount = 2 + (idKey ? 1 : 0);
      if (keys.length !== expectedKeyCount) return null;

      current = {
        tool: rawTool.trim(),
        args: {},
        kind: 'function_call',
        hasProtocolFollowUp: false,
        ...(id !== undefined ? { id } : {}),
      };
      calls.push(current);
      continue;
    }

    if (!current) return null;

    if (type === 'description') {
      if (typeof rec.text !== 'string') return null;
      const hasCallId = keys.includes('call_id');
      if (hasCallId && !isValidDriftId(rec.call_id)) return null;
      if (keys.length !== (hasCallId ? 3 : 2)) return null;
      current.hasProtocolFollowUp = true;
      continue;
    }

    if (type === 'parameter') {
      if (typeof rec.key !== 'string' || rec.key.trim().length === 0) return null;
      if (!Object.prototype.hasOwnProperty.call(rec, 'value')) return null;
      const hasCallId = keys.includes('call_id');
      if (hasCallId && !isValidDriftId(rec.call_id)) return null;
      if (keys.length !== (hasCallId ? 4 : 3)) return null;
      current.args[rec.key] = rec.value;
      current.hasProtocolFollowUp = true;
      continue;
    }

    if (type === 'function_call_end') {
      const hasCallId = keys.includes('call_id');
      if (hasCallId && !isValidDriftId(rec.call_id)) return null;
      if (keys.length !== (hasCallId ? 2 : 1)) return null;
      current.hasProtocolFollowUp = true;
      current = null;
      continue;
    }

    return null;
  }

  return calls.length >= 1 ? calls : null;
};

/**
 * Strict whole-block parser for Gemini shorthand / tool_call / pseudo-JSONL function_call drift blocks.
 * Consumes Layer 1 readJsonObjectRecords and rejects any unexpected text, trailing unclosed fragment, or parse error.
 */
export const parseGeminiShorthandBlock = (text: string): GeminiShorthandCall[] | null => {
  const read = readJsonObjectRecords(text);
  if (
    read.records.length === 0 ||
    read.hasUnexpectedText ||
    read.trailingFragment !== null ||
    read.records.some(r => !r.parsed || r.error !== null)
  ) {
    return null;
  }

  if (read.records[0].parsed?.type === 'function_call') {
    return parsePseudoJsonlDrift(read.records);
  }

  const calls: GeminiShorthandCall[] = [];
  for (const entry of read.records) {
    const call = parseSingleShorthandRecord(entry.parsed);
    if (!call) return null;
    calls.push(call);
  }

  return calls.length >= 1 ? calls : null;
};

export const parseGeminiShorthand = (text: string): { tool: string; args: Record<string, unknown> } | null => {
  const calls = parseGeminiShorthandBlock(text);
  if (!calls || calls.length !== 1 || calls[0].kind !== 'bare') return null;
  return { tool: calls[0].tool, args: calls[0].args };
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

const NAMESPACE_SEPARATORS = ['.', ':', '/', '__'] as const;

/**
 * Resolve a drift call's tool name against advertised & enabled tools.
 * Exact match always wins. Bare-name suffix inference is restricted to strong protocol drift
 * (`tool_call` or `function_call` with protocol follow-up records) and requires a unique enabled match
 * on a namespace separator boundary.
 */
export const resolveDriftToolMatch = (
  call: Pick<GeminiShorthandCall, 'tool' | 'kind' | 'hasProtocolFollowUp'>,
  advertised: readonly string[],
  enabled: readonly string[],
): { matchedTool: string; isEnabled: boolean } | null => {
  if (advertised.includes(call.tool) || enabled.includes(call.tool)) {
    return { matchedTool: call.tool, isEnabled: enabled.includes(call.tool) };
  }

  const allowBareInference =
    call.kind === 'tool_call' || (call.kind === 'function_call' && call.hasProtocolFollowUp === true);
  if (!allowBareInference) return null;

  if (NAMESPACE_SEPARATORS.some(sep => call.tool.includes(sep))) return null;

  const matches = enabled.filter(fullName =>
    NAMESPACE_SEPARATORS.some(sep => fullName.endsWith(`${sep}${call.tool}`)),
  );
  if (matches.length !== 1) return null;

  return { matchedTool: matches[0], isEnabled: true };
};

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
  const advertised = advertisedTools();
  const enabled = enabledTools();
  for (const candidate of pres) {
    const calls = parseGeminiShorthandBlock(candidate.textContent || '');
    if (!calls || calls.length === 0) return false;
    if (!calls.every(c => resolveDriftToolMatch(c, advertised, enabled) !== null)) return false;
  }

  const clone = response.cloneNode(true) as Element;
  if (clone.matches('app-chat-turns-agent')) {
    clone.querySelectorAll(':scope > h3').forEach(node => node.remove());
  }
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
        'model-thoughts',
        'app-thinking-timeline',
        'app-chat-turns-response-footer',
        'ai-element-action-bar',
        '[data-test-id*="thought" i]',
        '[class*="thinking" i]',
        '[class*="thought" i]',
        '[class*="toolbar" i]',
        '[class*="action" i]',
        '[class*="footer" i]',
        '[data-test-id="status-footer"]',
        '[data-test-id="status-container"][role="status"]',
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

  const calls = parseGeminiShorthandBlock(element.textContent || '');
  if (!calls || calls.length === 0) return null;
  const advertised = advertisedTools();
  const enabled = enabledTools();
  if (!calls.every(c => resolveDriftToolMatch(c, advertised, enabled) !== null)) return null;
  return { pre: element, response, calls, tool: calls[0].tool, args: calls[0].args };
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
  const sent = getGeminiToolResultSent();
  if (!sent || autoAttemptToken === sent.token) return; // one repair per real tool result
  const sessionId = getCurrentConversationSessionId();
  if (!canAutoRecover(sessionId)) return; // one automatic full-instructions retry per failure chain
  if (!trustedSendMatches()) return;
  if (!isGeminiShorthandOnlyResponse(match.response, match.pre)) return;
  const allCalls: GeminiShorthandCall[] = [];
  for (const candidate of countTopLevelPres(match.response)) {
    const parsed = parseGeminiShorthandBlock(candidate.textContent || '');
    if (!parsed || parsed.length === 0) return;
    allCalls.push(...parsed);
  }
  const advertised = advertisedTools();
  const enabled = enabledTools();
  if (
    allCalls.length === 0 ||
    !match.calls.every(c => resolveDriftToolMatch(c, advertised, enabled)?.isEnabled === true) ||
    !allCalls.every(c => resolveDriftToolMatch(c, advertised, enabled)?.isEnabled === true)
  ) {
    return;
  }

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
  if (hasVisibleGeminiStopControl()) {
    if (parseGeminiShorthandBlock(element.textContent || '')) scheduleIdleRescan();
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
