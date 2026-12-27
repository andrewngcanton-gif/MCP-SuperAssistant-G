import { dispatchUserSubmissionBoundary } from './userSubmissionBoundary';
// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  noteSubmissionGesture,
  registerSpaRouteListener,
  resetSpaNavigationForTests,
  wasUserInitiatedRouteChange,
} from "./spaNavigation";
import { analyzeJSONSegment, extractJSONParameters, splitJSONFunctionSegments } from "../parser/jsonFunctionParser";
import { noteGeminiNewUserTask } from "../recovery/geminiRecoveryBudget";
import { noteUnknownNewTask } from "../recovery/unknownToolPolicy";
import {
  findVisibleGeminiStopControl,
  isGeminiComposerEditorTarget,
  isGeminiControlDisabled,
  isGeminiStopControl,
  looksLikeGeminiSendControl,
  resolveActiveGeminiComposer,
} from "./geminiControls";
import {
  GEMINI_MODEL_RESPONSE_SELECTOR,
  GEMINI_MODEL_RESPONSE_TURN_ID_ATTR,
  GEMINI_TURN_WRAPPER_BOUNDARY_SELECTOR,
  GEMINI_USER_QUERY_SELECTOR,
  closestGeminiModelResponse,
  collectGeminiModelResponseIds,
  countGeminiUserQueries,
  isInsideGeminiUserMessage,
  queryGeminiModelResponses,
  queryGeminiUserQueries,
} from "./geminiDom";

export type GeminiSubmissionKind = "user" | "tool-result" | "recovery";

const GEMINI_HOST = "gemini.google.com";

const REGENERATE_CONTROL_RE =
  /\b(?:regenerate|redo|try again)\b|重新生成|重新產生|再试一次|再試一次/i;

const isBrowser = (): boolean =>
  typeof window !== "undefined" && typeof document !== "undefined" && typeof location !== "undefined";

export const isGeminiHost = (): boolean => {
  if (!isBrowser()) return false;
  const host = location.hostname.toLowerCase();
  return host === GEMINI_HOST || host.endsWith(`.${GEMINI_HOST}`);
};

export interface GeminiTurnIdentity {
  sessionId: number;
  turnId: string;
}

interface GeminiAutoClaim {
  invocationId: string;
  logicalKey: string;
  kind: "automatic" | "manual";
  createdAt: number;
}

interface HistoricalResponseSnapshot {
  element: Element;
  containerIds: string[];
  precedingUserQueryText: string | null;
  callKeys: Set<string>;
}

interface LandingTurnOrigin {
  path: string;
  composer: Element | null;
  baselineResponses: WeakSet<Element>;
  turnElements: Set<Element>;
  modelResponses: Set<Element>;
}

interface MigratedTurnOrigin {
  fromPath: string;
  toPath: string;
  composer: Element | null;
  baselineResponses: WeakSet<Element>;
  turnElements: Set<Element>;
  modelResponses: Set<Element>;
}

let initialized = false;
let currentPath = "";
let armed = false;
let sessionGeneration = 0;
let turnSequence = 0;
let invocationSequence = 0;
let activeSubmissionTurnId: string | null = null;
let activeSubmissionObserved = false;
let activeTurnModelResponse: Element | null = null;
let activeTurnCompletedSources = new Set<HTMLElement>();
let activeTurnSawStopClear = false;
let liveCompletedSources = new Set<HTMLElement>();
let geminiGateDomObserver: MutationObserver | null = null;
const idleTurnWakeupListeners = new Set<() => void>();
let pendingRegenPreObserver: MutationObserver | null = null;
const deferredTurnListeners = new Set<() => void>();
let baselineUserQueryCount = 0;
let baselineResponseCount = 0;
let answeredUserQueries = new WeakSet<Element>();
let answeredUserQueryTexts = new Set<string>();
let historicalTurnContainers = new WeakSet<Element>();
let historicalTurnContainerIds = new Set<string>();
let historicalResponseSnapshots: HistoricalResponseSnapshot[] = [];
let submissionBaselineResponses = new WeakSet<Element>();
let historicalResponses = new WeakSet<Element>();
let historicalBlocks = new WeakSet<Element>();
let liveStreamingBlocks = new WeakSet<Element>();
let liveStreamingResponses = new WeakSet<Element>();
let responseTurnIds = new WeakMap<Element, string>();
let blockTurnIds = new WeakMap<Element, string>();
const autoClaims = new Map<string, GeminiAutoClaim>();
let landingOrigin: LandingTurnOrigin | null = null;
let migratedTurnOrigin: MigratedTurnOrigin | null = null;
let unsubSpaRoute: (() => void) | null = null;
/** Ignore the synthetic click echo of an extension-driven send so it cannot reset recovery budget. */
let suppressUserTaskResetUntil = 0;

/**
 * Proof that this extension successfully submitted a tool result into the current conversation.
 * The shorthand-format recovery uses it instead of inferring from page text. It is page-session
 * scoped and only written on a real, completed send.
 */
interface GeminiToolResultSent {
  href: string;
  sessionId: number | null;
  at: number;
  invocationId?: string | null;
  callId?: string | null;
  token: number;
  /** User bubbles present when the extension sent; a later user message must block auto recovery. */
  userQueryCountAtSend: number;
}
let lastToolResultSent: GeminiToolResultSent | null = null;
let toolResultSentSequence = 0;

export const markGeminiToolResultSent = (detail: {
  href?: string;
  sessionId?: number | null;
  invocationId?: string | null;
  callId?: string | null;
  userQueryCountAtSend?: number;
}): void => {
  if (!isGeminiHost()) return;
  lastToolResultSent = {
    href: detail.href || `${location.origin}${location.pathname}${location.search}`,
    sessionId: detail.sessionId ?? (isBrowser() ? sessionGeneration : null),
    at: Date.now(),
    invocationId: detail.invocationId ?? null,
    callId: detail.callId ?? null,
    token: ++toolResultSentSequence,
    userQueryCountAtSend:
      detail.userQueryCountAtSend ?? (isBrowser() ? countGeminiUserQueries() : 0),
  };
};

export const getGeminiToolResultSent = (): Readonly<GeminiToolResultSent> | null => lastToolResultSent;

export const isGeminiNewChatPath = (path: string): boolean => /^(?:\/u\/\d+)?\/app\/?(?:\?.*)?$/i.test(path);
export const isGeminiConcreteChatPath = (path: string): boolean => /^(?:\/u\/\d+)?\/app\/[^/?#]+/i.test(path);

const getGeminiUserPrefix = (path: string): string => {
  const match = /^\/u\/(\d+)(?:\/|$)/i.exec(path);
  return match ? match[1] : "";
};

const isSameGeminiLandingToConcrete = (fromPath: string, toPath: string): boolean =>
  getGeminiUserPrefix(fromPath) === getGeminiUserPrefix(toPath) &&
  isGeminiNewChatPath(fromPath) &&
  isGeminiConcreteChatPath(toPath);

const hasIncompleteToolCallText = (raw: string | null | undefined): boolean => {
  const text = raw ?? "";
  if (!text) return false;
  const jsonStarts = (text.match(/function_call_start/g) || []).length;
  const jsonEnds = (text.match(/function_call_end/g) || []).length;
  if (jsonStarts > jsonEnds) return true;
  if (text.includes("<function_calls>") && !text.includes("</function_calls>")) return true;
  if (text.includes("<invoke") && !text.includes("</invoke>")) return true;
  return false;
};

const hasCompleteToolCallText = (raw: string | null | undefined): boolean => {
  const text = raw ?? "";
  if (!text) return false;
  const jsonStarts = (text.match(/function_call_start/g) || []).length;
  const jsonEnds = (text.match(/function_call_end/g) || []).length;
  if (jsonStarts > 0 && jsonEnds >= jsonStarts) return true;
  if (text.includes("<function_calls>") && text.includes("</function_calls>")) return true;
  if (text.includes("<invoke") && text.includes("</invoke>")) return true;
  return false;
};

const snapshotExistingDomAsHistorical = (
  preserveLiveStreaming = false,
  baselineResponses: WeakSet<Element> = submissionBaselineResponses,
): void => {
  if (!isBrowser()) return;
  const liveResponses = new WeakSet<Element>();
  const liveBlocks = new WeakSet<Element>();
  const liveBlockIds = new Set<string>();
  if (preserveLiveStreaming && hasVisibleGeminiStopControl()) {
    for (const mr of queryGeminiModelResponses()) {
      if (historicalResponses.has(mr) || baselineResponses.has(mr)) continue;
      if (hasSubsequentUserQuery(mr)) continue;
      if (mr.getAttribute("data-turn-status") === "settled") continue;

      const blocks = Array.from(mr.querySelectorAll("pre, code")).filter(
        el => !el.closest(".function-block") && !(el.tagName === "CODE" && el.closest("pre")),
      );
      const hasCompletedCard = Boolean(mr.querySelector(".function-block.function-complete"));
      const hasAnyCompleteBlock = hasCompletedCard || blocks.some(el => hasCompleteToolCallText(el.textContent));
      const hasAnyIncompleteBlock = blocks.some(
        el => !historicalBlocks.has(el) && hasIncompleteToolCallText(el.textContent),
      );

      // Spare a fresh generating response shell (empty/prose/empty-<pre>) or a response
      // actively streaming an incomplete call so subsequent live updates can still be verified
      // by observeGeminiBlock. Because `armed` is cleared on invalidation, a spared shell still
      // cannot auto-execute unless a real incomplete -> complete stream is observed under Stop.
      if (!hasAnyCompleteBlock || hasAnyIncompleteBlock) {
        liveResponses.add(mr);
        for (const el of blocks) {
          if (historicalBlocks.has(el)) continue;
          if (hasCompleteToolCallText(el.textContent)) continue;
          liveBlocks.add(el);
          const blockId = el.getAttribute("data-block-id");
          if (blockId) liveBlockIds.add(blockId);
        }
      }
    }

    // Defensive: only spare an actively streaming incomplete block outside any model-response
    // container (blocks inside a model-response are already classified exclusively above).
    document.querySelectorAll("pre, code").forEach(el => {
      if (el.closest(".function-block") || (el.tagName === "CODE" && el.closest("pre"))) return;
      if (historicalBlocks.has(el) || liveBlocks.has(el)) return;
      if (isInsideGeminiUserMessage(el)) return;
      if (closestGeminiModelResponse(el)) return;
      if (!hasIncompleteToolCallText(el.textContent)) return;
      if (hasSubsequentUserQuery(el)) return;
      liveBlocks.add(el);
      const blockId = el.getAttribute("data-block-id");
      if (blockId) liveBlockIds.add(blockId);
    });
  }
  queryGeminiModelResponses().forEach(el => {
    if (liveResponses.has(el)) return;
    historicalResponses.add(el);
  });
  document.querySelectorAll("pre, code, .function-block").forEach(el => {
    if (liveBlocks.has(el)) return;
    const src = (el as any)._mcpSource as Element | undefined;
    if (src && liveBlocks.has(src)) return;
    const elBlockId = el.getAttribute("data-block-id");
    if (
      elBlockId &&
      Array.from(liveBlockIds).some(id => elBlockId === id || elBlockId.startsWith(`${id}-s`))
    ) {
      return;
    }
    historicalBlocks.add(el);
  });
};

const snapshotSubmissionBaselineResponses = (): void => {
  submissionBaselineResponses = new WeakSet<Element>();
  if (!isBrowser()) return;
  queryGeminiModelResponses().forEach(el => submissionBaselineResponses.add(el));
};

const hasFreshModelResponseSinceLastSubmit = (): boolean => {
  if (!isBrowser()) return false;
  for (const mr of queryGeminiModelResponses()) {
    if (!submissionBaselineResponses.has(mr)) return true;
  }
  return false;
};

const normalizeText = (text: string | null | undefined): string =>
  (text ?? "").replace(/\s+/g, " ").trim();

const findPrecedingUserQuery = (target: Element): Element | null => {
  if (!isBrowser()) return null;
  const queries = queryGeminiUserQueries();
  let lastBefore: Element | null = null;
  for (const q of queries) {
    if (q === target || q.contains(target)) return null;
    if ((q.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
      lastBefore = q;
    } else {
      break;
    }
  }
  return lastBefore;
};

const NON_TURN_WRAPPER_SELECTOR = GEMINI_TURN_WRAPPER_BOUNDARY_SELECTOR;
const COMPOSER_DESCENDANT_SELECTOR =
  ".ql-editor, .input-area, .input-area-container, .chat-input-container, textarea, [contenteditable='true']";
const GENERIC_WRAPPER_ID_RE =
  /^(?:app|root|main|chat|history|messages|conversation|conversations|container|content|wrapper)$/i;

const isSingleTurnContainer = (el: Element | null): el is Element => {
  if (!el || el.matches(NON_TURN_WRAPPER_SELECTOR)) return false;
  if (el.querySelector(COMPOSER_DESCENDANT_SELECTOR)) return false;
  if (el.querySelectorAll(GEMINI_MODEL_RESPONSE_SELECTOR).length > 1) return false;
  if (el.querySelectorAll(GEMINI_USER_QUERY_SELECTOR).length > 1) return false;
  return true;
};

const resolveTurnContainer = (mr: Element | null): Element | null => {
  if (!mr) return null;
  // The response's own IDs are collected separately. Include its enclosing turn
  // even when the response also carries a data-response-id.
  const explicit = mr.parentElement?.closest(
    ".conversation-container, [data-turn-id], [data-response-id], [data-message-id]",
  ) ?? null;
  if (isSingleTurnContainer(explicit)) return explicit;

  let parent = mr.parentElement;
  for (let depth = 0; parent && depth < 3; depth++, parent = parent.parentElement) {
    if (!isSingleTurnContainer(parent)) break;
    const id = parent.getAttribute("id")?.trim();
    if (id && !GENERIC_WRAPPER_ID_RE.test(id)) {
      return parent;
    }
  }
  return null;
};

const collectTurnIds = (mr: Element | null, container: Element | null): string[] =>
  collectGeminiModelResponseIds(mr, container);

const blockSnapshotKeys = (element: Element): string[] => {
  const content = element.textContent ?? "";
  if (!content.includes('"function_call_start"')) {
    const text = normalizeText(content);
    return text ? [text] : [];
  }
  const keys: string[] = [];
  for (const segment of splitJSONFunctionSegments(content)) {
    const { functionName, callId, isComplete } = analyzeJSONSegment(segment);
    if (!isComplete || !functionName) continue;
    // A remount can expose one call before its siblings. Compare each invocation
    // using the actual parameter values, independent of JSON presentation.
    keys.push(JSON.stringify([functionName, callId, extractJSONParameters(segment)], (_key, value) => {
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    }));
  }
  return keys;
};

const collectResponseCallKeys = (root: Element): Set<string> => {
  const keys = new Set<string>();
  root.querySelectorAll("pre, code").forEach(el => {
    if (el.closest(".function-block") || (el.tagName === "CODE" && el.closest("pre"))) return;
    for (const key of blockSnapshotKeys(el)) keys.add(key);
  });
  return keys;
};

const stopPendingRegenPreObserver = (): void => {
  if (pendingRegenPreObserver) {
    pendingRegenPreObserver.disconnect();
    pendingRegenPreObserver = null;
  }
};

const syncActiveTurnStopCleared = (): void => {
  if (!armed || !activeSubmissionObserved || activeTurnSawStopClear) return;
  if (!hasVisibleGeminiStopControl()) {
    activeTurnSawStopClear = true;
  }
};

const clearPendingSubmissionTracking = (): void => {
  stopPendingRegenPreObserver();
  activeTurnModelResponse = null;
  activeTurnCompletedSources.clear();
  activeTurnSawStopClear = false;
  liveCompletedSources.clear();
  baselineUserQueryCount = 0;
  baselineResponseCount = 0;
  answeredUserQueries = new WeakSet<Element>();
  answeredUserQueryTexts.clear();
  historicalTurnContainers = new WeakSet<Element>();
  historicalTurnContainerIds.clear();
  historicalResponseSnapshots = [];
};

const snapshotPendingSubmissionState = (excludeResponse?: Element | null): void => {
  historicalResponseSnapshots = [];
  if (!isBrowser()) {
    baselineUserQueryCount = 0;
    baselineResponseCount = 0;
    return;
  }
  baselineUserQueryCount = countGeminiUserQueries();
  const responses = queryGeminiModelResponses();
  baselineResponseCount = responses.length;
  for (const mr of responses) {
    if (excludeResponse && mr === excludeResponse) continue;
    const prevUq = findPrecedingUserQuery(mr);
    const prevUqText = prevUq ? normalizeText(prevUq.textContent) : null;
    if (prevUq) answeredUserQueries.add(prevUq);
    if (prevUqText) answeredUserQueryTexts.add(prevUqText);
    const container = resolveTurnContainer(mr);
    const containerIds = collectTurnIds(mr, container);
    if (container) historicalTurnContainers.add(container);
    for (const id of containerIds) historicalTurnContainerIds.add(id);
    historicalResponseSnapshots.push({
      element: mr,
      containerIds,
      precedingUserQueryText: prevUqText || null,
      callKeys: collectResponseCallKeys(mr),
    });
  }
};

const hasDisconnectedUnidentifiedHistoricalResponse = (): boolean =>
  historicalResponseSnapshots.some(snap => snap.containerIds.length === 0 && !snap.element.isConnected);

const matchesDisconnectedHistoricalSnapshot = (
  source: HTMLElement,
  isStreamingCall: boolean,
  prevUqText: string | null,
  options: { unidentifiedOnly: boolean; requireMatchingQueryText: boolean },
): boolean => {
  let sourceKeys: string[] | undefined;
  for (const snap of historicalResponseSnapshots) {
    if (snap.element.isConnected) continue;
    if (options.unidentifiedOnly && snap.containerIds.length > 0) continue;
    if (options.requireMatchingQueryText) {
      if (!prevUqText || snap.precedingUserQueryText !== prevUqText) continue;
    }
    // With ambiguous turn ownership, wait for the complete arguments before
    // binding the source to a turn. A sibling example is not this invocation.
    if (isStreamingCall) return true;
    sourceKeys ??= blockSnapshotKeys(source);
    if (sourceKeys.length > 0 && sourceKeys.every(key => snap.callKeys.has(key))) return true;
  }
  return false;
};

const isHistoricalRemountForPendingSubmission = (
  element: HTMLElement,
  source: HTMLElement,
  modelResponse: Element | null,
  isStreamingCall: boolean,
): boolean => {
  if (!armed) return false;
  if (modelResponse && modelResponse === activeTurnModelResponse) return false;
  if (blockTurnIds.has(source) || blockTurnIds.has(element)) return false;

  const container = resolveTurnContainer(modelResponse);
  const turnIds = collectTurnIds(modelResponse, container);
  if (
    (container && historicalTurnContainers.has(container)) ||
    turnIds.some(id => historicalTurnContainerIds.has(id))
  ) {
    return true;
  }

  const prevUq = findPrecedingUserQuery(modelResponse || source);
  const prevUqText = prevUq ? normalizeText(prevUq.textContent) : null;

  // Independent response/turn ID that is NOT in historicalTurnContainerIds positively identifies
  // a new model response, unless an unidentified prior response is currently disconnected and
  // this candidate still looks like that prior response remounting with a late-assigned ID.
  if (turnIds.length > 0) {
    if (!hasDisconnectedUnidentifiedHistoricalResponse()) {
      return false;
    }
    if (prevUq && answeredUserQueries.has(prevUq)) {
      return true;
    }
    if (prevUq) {
      return countGeminiUserQueries() <= baselineUserQueryCount &&
        matchesDisconnectedHistoricalSnapshot(source, isStreamingCall, prevUqText, {
          unidentifiedOnly: true, requireMatchingQueryText: true,
        });
    }
    return baselineResponseCount > 0 &&
      queryGeminiModelResponses().length <= baselineResponseCount &&
      matchesDisconnectedHistoricalSnapshot(source, isStreamingCall, null, {
        unidentifiedOnly: true, requireMatchingQueryText: false,
      });
  }

  if (prevUq && answeredUserQueries.has(prevUq)) {
    return true;
  }

  if (prevUq) {
    const currentUqCount = countGeminiUserQueries();
    if (currentUqCount <= baselineUserQueryCount && prevUqText && answeredUserQueryTexts.has(prevUqText)) {
      return true;
    }
  }

  if (!prevUq && baselineResponseCount > 0) {
    const currentResponseCount = queryGeminiModelResponses().length;
    if (
      currentResponseCount <= baselineResponseCount &&
      matchesDisconnectedHistoricalSnapshot(source, isStreamingCall, null, {
        unidentifiedOnly: false,
        requireMatchingQueryText: false,
      })
    ) {
      return true;
    }
  }

  return false;
};

const hasSubsequentUserQuery = (target: Element): boolean => {
  if (!target.isConnected) return false;
  const queries = queryGeminiUserQueries();
  if (queries.length === 0) return false;
  const last = queries[queries.length - 1];
  return (target.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
};

const hasForeignModelResponse = (origin: { baselineResponses?: WeakSet<Element>; modelResponses: Set<Element> }): boolean => {
  if (origin.modelResponses.size === 0) return false;
  for (const mr of queryGeminiModelResponses()) {
    if (origin.modelResponses.has(mr)) continue;
    if (origin.baselineResponses?.has(mr)) continue;
    if (historicalResponses.has(mr)) return true;
    if (!hasVisibleGeminiStopControl()) return true;
  }
  return false;
};

const areOriginElementsIntact = (
  composer: Element | null,
  turnElements: Set<Element>,
  modelResponses: Set<Element>,
  baselineResponses?: WeakSet<Element>,
): boolean => {
  const composerIntact = !composer || composer.isConnected;
  // Replacing the landing composer/editor during /app -> /app/<id> is only allowed to
  // preserve migration when this submission's own modelResponse already mounted on /app
  // and remains connected with no foreign responses.
  const hasSurvivingOriginResponse = modelResponses.size > 0;
  if (!composerIntact && !hasSurvivingOriginResponse) return false;
  for (const mr of modelResponses) {
    if (!mr.isConnected || hasSubsequentUserQuery(mr)) return false;
  }
  if (turnElements.size > 0) {
    const anyConnected = Array.from(turnElements).some(el => el.isConnected);
    if (!anyConnected) return false;
  }
  if (hasForeignModelResponse({ baselineResponses, modelResponses })) return false;
  return true;
};

const invalidateMigratedTurn = (preserveLiveStreaming = false): void => {
  const prevBaseline = submissionBaselineResponses;
  migratedTurnOrigin = null;
  landingOrigin = null;
  armed = false;
  activeSubmissionTurnId = null;
  activeSubmissionObserved = false;
  submissionBaselineResponses = new WeakSet<Element>();
  clearPendingSubmissionTracking();
  autoClaims.clear();
  idleTurnWakeupListeners.clear();
  sessionGeneration++;
  snapshotExistingDomAsHistorical(preserveLiveStreaming, prevBaseline);
};

const verifyMigratedTurnOrigin = (): void => {
  if (!migratedTurnOrigin) return;
  const userInitiated = wasUserInitiatedRouteChange(migratedTurnOrigin.fromPath, migratedTurnOrigin.toPath);
  if (
    userInitiated ||
    !areOriginElementsIntact(
      migratedTurnOrigin.composer,
      migratedTurnOrigin.turnElements,
      migratedTurnOrigin.modelResponses,
      migratedTurnOrigin.baselineResponses,
    )
  ) {
    invalidateMigratedTurn(!userInitiated);
  }
};

const syncGeminiUrl = (): void => {
  if (!isBrowser()) return;
  if (!isGeminiHost()) {
    const rawNext = location.pathname + location.search;
    if (rawNext !== currentPath) {
      if (armed || migratedTurnOrigin) {
        sessionGeneration++;
      }
      armed = false;
      activeSubmissionTurnId = null;
      activeSubmissionObserved = false;
      submissionBaselineResponses = new WeakSet<Element>();
      clearPendingSubmissionTracking();
      autoClaims.clear();
      idleTurnWakeupListeners.clear();
      landingOrigin = null;
      migratedTurnOrigin = null;
      currentPath = rawNext;
    }
    return;
  }
  verifyMigratedTurnOrigin();
  const nextPath = location.pathname + location.search;
  if (nextPath === currentPath) return;

  const userInitiated = wasUserInitiatedRouteChange(currentPath, nextPath);
  const isLandingToConcrete = isSameGeminiLandingToConcrete(currentPath, nextPath);

  const canMigrate =
    armed &&
    !migratedTurnOrigin &&
    landingOrigin !== null &&
    landingOrigin.path === currentPath &&
    isLandingToConcrete &&
    !userInitiated &&
    areOriginElementsIntact(
      landingOrigin.composer,
      landingOrigin.turnElements,
      landingOrigin.modelResponses,
      landingOrigin.baselineResponses,
    );

  if (canMigrate && landingOrigin) {
    migratedTurnOrigin = {
      fromPath: currentPath,
      toPath: nextPath,
      composer: landingOrigin.composer,
      baselineResponses: landingOrigin.baselineResponses,
      turnElements: new Set(landingOrigin.turnElements),
      modelResponses: new Set(landingOrigin.modelResponses),
    };
    landingOrigin = null;
    currentPath = nextPath;
    return;
  }

  const prevBaseline = submissionBaselineResponses;
  sessionGeneration++;
  armed = false;
  activeSubmissionTurnId = null;
  activeSubmissionObserved = false;
  submissionBaselineResponses = new WeakSet<Element>();
  clearPendingSubmissionTracking();
  autoClaims.clear();
  idleTurnWakeupListeners.clear();
  landingOrigin = null;
  migratedTurnOrigin = null;
  snapshotExistingDomAsHistorical(isLandingToConcrete && !userInitiated, prevBaseline);
  currentPath = nextPath;
};

const ensureGeminiRouteListener = (): void => {
  if (!isBrowser() || unsubSpaRoute) return;
  unsubSpaRoute = registerSpaRouteListener(() => {
    syncGeminiUrl();
  });
};

const ensureGeminiGateDomObserver = (): void => {
  if (!isBrowser() || !document.body || geminiGateDomObserver) return;
  geminiGateDomObserver = new MutationObserver(mutations => {
    if (!isGeminiHost()) return;
    if (armed && activeSubmissionObserved && !activeTurnSawStopClear) {
      syncActiveTurnStopCleared();
    }
    if (idleTurnWakeupListeners.size > 0 && !hasVisibleGeminiStopControl()) {
      const pending = Array.from(idleTurnWakeupListeners);
      idleTurnWakeupListeners.clear();
      for (const listener of pending) {
        try {
          listener();
        } catch {
          // Keep observer healthy if a listener throws.
        }
      }
    }
    if (deferredTurnListeners.size > 0 && armed) {
      const relevant = mutations.some(
        m =>
          (m.type === "childList" && m.addedNodes.length > 0) ||
          (m.type === "attributes" &&
            (m.attributeName === "id" ||
              m.attributeName === "data-response-id" ||
              m.attributeName === "data-turn-id" ||
              m.attributeName === "data-message-id" ||
              m.attributeName === GEMINI_MODEL_RESPONSE_TURN_ID_ATTR)),
      );
      if (relevant) {
        deferredTurnListeners.forEach(listener => {
          try {
            listener();
          } catch {
            // Keep observer healthy if a listener throws.
          }
        });
      }
    }
  });
  geminiGateDomObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      "id",
      "data-response-id",
      "data-turn-id",
      "data-message-id",
      GEMINI_MODEL_RESPONSE_TURN_ID_ATTR,
      "data-test-id",
      "data-testid",
      "class",
      "style",
      "hidden",
      "aria-label",
      "disabled",
      "fonticon",
      "data-mat-icon-name",
    ],
  });
};

export const getGeminiSessionGeneration = (): number => getGeminiTurnSessionId();

export const getGeminiTurnSessionId = (): number => {
  if (!isGeminiHost()) return 0;
  ensureGeminiRouteListener();
  if (!currentPath && isBrowser()) {
    currentPath = location.pathname + location.search;
  }
  syncGeminiUrl();
  return sessionGeneration;
};

export const isGeminiFirstTurnMigrationAllowed = (fromPath: string, toPath: string): boolean => {
  if (!isGeminiHost()) return false;
  if (!isSameGeminiLandingToConcrete(fromPath, toPath)) return false;
  syncGeminiUrl();
  if (!migratedTurnOrigin) return false;
  return migratedTurnOrigin.fromPath === fromPath && migratedTurnOrigin.toPath === toPath;
};

export const hasVisibleGeminiStopControl = (): boolean => {
  if (!isBrowser()) return false;
  const composer = resolveActiveGeminiComposer();
  if (!composer) return false;
  return findVisibleGeminiStopControl(composer.root) !== null;
};

const looksLikeGeminiSendButton = (button: HTMLButtonElement): boolean =>
  looksLikeGeminiSendControl(button);

const resolveGeminiComposerElement = (hint?: Element | null): Element | null => {
  const composer = resolveActiveGeminiComposer();
  if (composer && (!hint || composer.root.contains(hint))) {
    return composer.input;
  }
  if (hint) {
    const direct = hint.closest(".ql-editor, [contenteditable=true], textarea");
    if (direct && isGeminiComposerEditorTarget(direct)) return direct;
  }
  return composer?.input ?? null;
};

export const notifyGeminiSubmission = (
  composerHint?: Element | null,
  submissionKind: GeminiSubmissionKind = "user",
): void => {
  if (!isGeminiHost()) return;
  ensureGeminiRouteListener();
  ensureGeminiGateDomObserver();
  noteSubmissionGesture();
  if (!currentPath && isBrowser()) {
    currentPath = location.pathname + location.search;
  }
  syncGeminiUrl();
  if (submissionKind !== "user") {
    suppressUserTaskResetUntil = Date.now() + 1500;
  }
  const isSyntheticUserEcho = submissionKind === "user" && Date.now() < suppressUserTaskResetUntil;
  if (submissionKind === "user" && !isSyntheticUserEcho) {
    noteGeminiNewUserTask(sessionGeneration);
    noteUnknownNewTask(`gemini:${sessionGeneration}`);
  }
  const shouldStartNewTurn =
    !armed ||
    !activeSubmissionTurnId ||
    activeSubmissionObserved ||
    hasFreshModelResponseSinceLastSubmit();
  snapshotExistingDomAsHistorical();
  migratedTurnOrigin = null;
  armed = true;
  if (shouldStartNewTurn) {
    stopPendingRegenPreObserver();
    snapshotPendingSubmissionState();
    snapshotSubmissionBaselineResponses();
    activeSubmissionTurnId = `submit-${++turnSequence}`;
    activeSubmissionObserved = false;
    activeTurnModelResponse = null;
    activeTurnCompletedSources.clear();
    activeTurnSawStopClear = false;
  }
  if (submissionKind === "user" && !isSyntheticUserEcho) {
    dispatchUserSubmissionBoundary({
      host: 'gemini',
      kind: 'user',
      sessionId: sessionGeneration,
      turnId: activeSubmissionTurnId,
      href: isBrowser() ? location.href : undefined,
    });
  }
  if (isGeminiNewChatPath(currentPath)) {
    const baselineResponses = new WeakSet<Element>();
    queryGeminiModelResponses().forEach(el => baselineResponses.add(el));
    landingOrigin = {
      path: currentPath,
      composer: resolveGeminiComposerElement(composerHint),
      baselineResponses,
      turnElements: new Set(),
      modelResponses: new Set(),
    };
  } else {
    landingOrigin = null;
  }
};

const looksLikeGeminiRegenerateControl = (control: Element): boolean => {
  if (control.closest(".function-block, #mcp-input-chips-host")) return false;
  if (control instanceof HTMLButtonElement && (isGeminiControlDisabled(control) || looksLikeGeminiSendButton(control))) {
    return false;
  }
  if (control.getAttribute("disabled") !== null || control.getAttribute("aria-disabled") === "true") {
    return false;
  }
  if (isGeminiStopControl(control)) return false;
  const className = typeof (control as HTMLElement).className === "string" ? (control as HTMLElement).className : "";
  const vocab = [
    control.getAttribute("aria-label"),
    control.getAttribute("title"),
    control.getAttribute("data-test-id"),
    control.getAttribute("data-testid"),
    className,
    control.textContent,
  ]
    .filter(Boolean)
    .join(" ");
  return REGENERATE_CONTROL_RE.test(vocab);
};

export const notifyGeminiRegeneration = (controlHint?: Element | null): void => {
  if (!isGeminiHost()) return;
  ensureGeminiRouteListener();
  ensureGeminiGateDomObserver();
  stopPendingRegenPreObserver();
  if (!currentPath && isBrowser()) {
    currentPath = location.pathname + location.search;
  }
  syncGeminiUrl();

  let targetResponse: Element | null = closestGeminiModelResponse(controlHint ?? null);
  if (!targetResponse && controlHint) {
    const turnContainer = controlHint.closest(
      ".conversation-container, [data-turn-id], [data-response-id], [data-message-id], [data-testid='latest-turn-exchange']",
    );
    targetResponse = turnContainer?.querySelector(GEMINI_MODEL_RESPONSE_SELECTOR) || null;
  }
  if (!targetResponse && controlHint) {
    let parent = controlHint.parentElement;
    for (let depth = 0; parent && depth < 4; depth++, parent = parent.parentElement) {
      if (!isSingleTurnContainer(parent)) break;
      const found = parent.querySelector(GEMINI_MODEL_RESPONSE_SELECTOR);
      if (found) {
        targetResponse = found;
        break;
      }
    }
  }
  if (!targetResponse && isBrowser()) {
    const allResponses = queryGeminiModelResponses();
    targetResponse = allResponses.length > 0 ? allResponses[allResponses.length - 1] : null;
  }

  if (isBrowser()) {
    queryGeminiModelResponses().forEach(el => {
      if (el !== targetResponse) historicalResponses.add(el);
    });
    document.querySelectorAll("pre, code, .function-block").forEach(el => historicalBlocks.add(el));
  }
  if (targetResponse) {
    historicalResponses.delete(targetResponse);
    responseTurnIds.delete(targetResponse);
    liveStreamingResponses.delete(targetResponse);
  }
  snapshotSubmissionBaselineResponses();

  answeredUserQueries = new WeakSet<Element>();
  answeredUserQueryTexts.clear();
  historicalTurnContainers = new WeakSet<Element>();
  historicalTurnContainerIds.clear();
  snapshotPendingSubmissionState(targetResponse);

  if (targetResponse) {
    const prevUq = findPrecedingUserQuery(targetResponse);
    const prevUqText = prevUq ? normalizeText(prevUq.textContent) : null;
    if (prevUq) answeredUserQueries.delete(prevUq);
    if (prevUqText) answeredUserQueryTexts.delete(prevUqText);
    const container = resolveTurnContainer(targetResponse);
    const containerIds = collectTurnIds(targetResponse, container);
    if (container) historicalTurnContainers.delete(container);
    for (const id of containerIds) historicalTurnContainerIds.delete(id);
    historicalResponseSnapshots = historicalResponseSnapshots.filter(snap => snap.element !== targetResponse);

    const trackedPres = new Map<HTMLElement, string>();
    targetResponse.querySelectorAll<HTMLElement>("pre, code").forEach(el => {
      if (el.tagName === "CODE" && el.closest("pre")) return;
      trackedPres.set(el, normalizeText(el.textContent));
    });
    if (trackedPres.size > 0) {
      pendingRegenPreObserver = new MutationObserver(() => {
        for (const [pre, oldText] of Array.from(trackedPres.entries())) {
          if (!pre.isConnected) {
            trackedPres.delete(pre);
            continue;
          }
          if (normalizeText(pre.textContent) !== oldText) {
            trackedPres.delete(pre);
            historicalBlocks.delete(pre);
            blockTurnIds.delete(pre);
            document.dispatchEvent(new CustomEvent("mcp:gemini-reused-pre-mutated", { detail: { element: pre } }));
          }
        }
        if (trackedPres.size === 0) {
          stopPendingRegenPreObserver();
        }
      });
      pendingRegenPreObserver.observe(targetResponse, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  }

  migratedTurnOrigin = null;
  armed = true;
  activeSubmissionTurnId = `regen-${++turnSequence}`;
  activeSubmissionObserved = false;
  activeTurnModelResponse = null;
  activeTurnCompletedSources.clear();
  activeTurnSawStopClear = false;
  dispatchUserSubmissionBoundary({
    host: 'gemini',
    kind: 'regenerate',
    sessionId: sessionGeneration,
    turnId: activeSubmissionTurnId,
    href: isBrowser() ? location.href : undefined,
  });
};

const recordActiveLandingTurnElements = (element: HTMLElement, source: HTMLElement, modelResponse: Element | null): void => {
  if (!armed || !isGeminiNewChatPath(currentPath)) return;
  if (!landingOrigin || landingOrigin.path !== currentPath) return;
  landingOrigin.turnElements.add(element);
  landingOrigin.turnElements.add(source);
  if (modelResponse && !landingOrigin.baselineResponses.has(modelResponse) && !historicalResponses.has(modelResponse)) {
    landingOrigin.modelResponses.add(modelResponse);
  }
};

const onWindowKeydown = (e: KeyboardEvent): void => {
  if (!isGeminiHost()) return;
  if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
  const target = e.target instanceof Element ? e.target : null;
  if (!isGeminiComposerEditorTarget(target)) return;
  notifyGeminiSubmission(target);
};

const onWindowClick = (e: MouseEvent): void => {
  if (!isGeminiHost()) return;
  const target = e.target instanceof Element ? e.target : null;
  const button = target?.closest("button");
  if (button instanceof HTMLButtonElement && !isGeminiControlDisabled(button) && looksLikeGeminiSendButton(button)) {
    notifyGeminiSubmission(button);
    return;
  }
  const regenControl = target?.closest('button, [role="menuitem"], [role="option"]');
  if (regenControl && looksLikeGeminiRegenerateControl(regenControl)) {
    notifyGeminiRegeneration(regenControl);
  }
};

export const initializeGeminiTurnGate = (): void => {
  if (!isGeminiHost() || initialized) return;
  initialized = true;
  currentPath = location.pathname + location.search;
  armed = false;
  activeSubmissionTurnId = null;
  activeSubmissionObserved = false;
  clearPendingSubmissionTracking();
  landingOrigin = null;
  migratedTurnOrigin = null;
  snapshotExistingDomAsHistorical();
  snapshotSubmissionBaselineResponses();

  window.addEventListener("keydown", onWindowKeydown, true);
  window.addEventListener("click", onWindowClick, true);
  ensureGeminiRouteListener();
  ensureGeminiGateDomObserver();
};

export const observeGeminiBlock = (
  block: HTMLElement,
  isComplete: boolean,
  isPreExistingIncomplete: boolean,
): void => {
  if (!isGeminiHost()) return;
  syncGeminiUrl();
  syncActiveTurnStopCleared();
  if (!isComplete && !isPreExistingIncomplete && (armed || hasVisibleGeminiStopControl())) {
    const modelResponse = closestGeminiModelResponse(block);
    if (
      historicalBlocks.has(block) ||
      (modelResponse && historicalResponses.has(modelResponse)) ||
      hasSubsequentUserQuery(modelResponse || block)
    ) {
      return;
    }
    if (armed && isHistoricalRemountForPendingSubmission(block, block, modelResponse, true)) {
      return;
    }

    liveStreamingBlocks.add(block);
    if (armed && activeSubmissionTurnId) {
      const isRegenOfActiveTurn =
        activeTurnSawStopClear &&
        hasVisibleGeminiStopControl() &&
        activeSubmissionObserved &&
        activeTurnCompletedSources.size > 0 &&
        ((!!modelResponse && !!activeTurnModelResponse && modelResponse !== activeTurnModelResponse) ||
          (!activeTurnCompletedSources.has(block) &&
            Array.from(activeTurnCompletedSources).some(src => !src.isConnected)));
      if (isRegenOfActiveTurn) {
        if (activeTurnModelResponse && activeTurnModelResponse !== modelResponse) {
          historicalResponses.add(activeTurnModelResponse);
        }
        activeTurnCompletedSources.forEach(src => historicalBlocks.add(src));
        activeSubmissionTurnId = `regen-${++turnSequence}`;
        activeTurnModelResponse = modelResponse;
        activeTurnCompletedSources.clear();
        activeTurnSawStopClear = false;
      }
      activeSubmissionObserved = true;
      if (modelResponse && !activeTurnModelResponse) {
        activeTurnModelResponse = modelResponse;
      }
      blockTurnIds.set(block, activeSubmissionTurnId);
      if (modelResponse) responseTurnIds.set(modelResponse, activeSubmissionTurnId);
    } else {
      const existingResponseTurnId = modelResponse ? responseTurnIds.get(modelResponse) : undefined;
      const isInPlaceLiveRegen =
        !!existingResponseTurnId &&
        liveCompletedSources.size > 0 &&
        !liveCompletedSources.has(block) &&
        Array.from(liveCompletedSources).some(src => !src.isConnected);
      let streamTurnId: string;
      if (isInPlaceLiveRegen) {
        liveCompletedSources.forEach(src => historicalBlocks.add(src));
        liveCompletedSources.clear();
        streamTurnId = `stream-${++turnSequence}`;
      } else {
        streamTurnId = existingResponseTurnId || blockTurnIds.get(block) || `stream-${++turnSequence}`;
      }
      blockTurnIds.set(block, streamTurnId);
      if (modelResponse) {
        liveStreamingResponses.add(modelResponse);
        responseTurnIds.set(modelResponse, streamTurnId);
      }
    }
    recordActiveLandingTurnElements(block, block, modelResponse);
  }
};

export const getGeminiTurnIdentity = (element: HTMLElement | null): GeminiTurnIdentity | null => {
  if (!isGeminiHost()) return null;
  if (!element) return null;
  ensureGeminiRouteListener();
  ensureGeminiGateDomObserver();
  if (!currentPath && isBrowser()) {
    currentPath = location.pathname + location.search;
  }
  syncGeminiUrl();

  const source = (element as any)._mcpSource instanceof HTMLElement ? (element as any)._mcpSource : element;
  const modelResponse = closestGeminiModelResponse(source) || closestGeminiModelResponse(element);

  if (hasSubsequentUserQuery(modelResponse || source)) {
    historicalBlocks.add(source);
    historicalBlocks.add(element);
    if (modelResponse) historicalResponses.add(modelResponse);
    return null;
  }

  if (historicalBlocks.has(source) || historicalBlocks.has(element) || (modelResponse && historicalResponses.has(modelResponse))) {
    return null;
  }

  if (armed) {
    if (isHistoricalRemountForPendingSubmission(element, source, modelResponse, false)) {
      return null;
    }
    if (!activeSubmissionTurnId) {
      activeSubmissionTurnId = `submit-${++turnSequence}`;
    }
    const turnId =
      (modelResponse && responseTurnIds.get(modelResponse)) ||
      blockTurnIds.get(source) ||
      blockTurnIds.get(element) ||
      activeSubmissionTurnId;
    activeSubmissionObserved = true;
    if (modelResponse && !activeTurnModelResponse) {
      activeTurnModelResponse = modelResponse;
    }
    activeTurnCompletedSources.add(source);
    if (!hasVisibleGeminiStopControl()) {
      activeTurnSawStopClear = true;
    }
    blockTurnIds.set(source, turnId);
    blockTurnIds.set(element, turnId);
    if (modelResponse) responseTurnIds.set(modelResponse, turnId);
    recordActiveLandingTurnElements(element, source, modelResponse);
    return { sessionId: sessionGeneration, turnId };
  }

  if (liveStreamingBlocks.has(source) || (modelResponse && liveStreamingResponses.has(modelResponse))) {
    const turnId =
      (modelResponse && responseTurnIds.get(modelResponse)) ||
      blockTurnIds.get(source) ||
      blockTurnIds.get(element) ||
      `stream-${++turnSequence}`;
    liveCompletedSources.add(source);
    blockTurnIds.set(source, turnId);
    blockTurnIds.set(element, turnId);
    if (modelResponse) responseTurnIds.set(modelResponse, turnId);
    recordActiveLandingTurnElements(element, source, modelResponse);
    return { sessionId: sessionGeneration, turnId };
  }

  historicalBlocks.add(source);
  historicalBlocks.add(element);
  if (modelResponse) historicalResponses.add(modelResponse);
  return null;
};

/**
 * A historical reply (present before this page session/submission or with a later user query)
 * must never receive current-turn recovery affordances.
 */
export const isGeminiResponseHistorical = (element: HTMLElement | null): boolean => {
  if (!isGeminiHost() || !element) return true;
  const modelResponse = closestGeminiModelResponse(element) || element;
  if (hasSubsequentUserQuery(modelResponse)) return true;
  if (historicalBlocks.has(element) || historicalBlocks.has(modelResponse)) return true;
  return historicalResponses.has(modelResponse);
};

export const isGeminiTurnDeferred = (element: HTMLElement | null): boolean => {
  if (!isGeminiHost() || !armed || !element) return false;
  syncGeminiUrl();
  const source = (element as any)._mcpSource instanceof HTMLElement ? (element as any)._mcpSource : element;
  const modelResponse = closestGeminiModelResponse(source) || closestGeminiModelResponse(element);
  if (
    hasSubsequentUserQuery(modelResponse || source) ||
    historicalBlocks.has(source) ||
    historicalBlocks.has(element) ||
    (modelResponse && historicalResponses.has(modelResponse))
  ) {
    return false;
  }
  const deferred = isHistoricalRemountForPendingSubmission(element, source, modelResponse, false);
  if (deferred) ensureGeminiGateDomObserver();
  return deferred;
};

export const onGeminiDeferredTurnStateChange = (listener: () => void): (() => void) => {
  deferredTurnListeners.add(listener);
  ensureGeminiGateDomObserver();
  return () => {
    deferredTurnListeners.delete(listener);
  };
};

/**
 * Subscribe to a one-shot notification when Gemini's visible Stop control disappears.
 * Reuses the existing geminiGateDomObserver to avoid fixed polling timeouts on long turns.
 */
export const onGeminiTurnIdleOnce = (listener: () => void): (() => void) => {
  if (!isBrowser() || !isGeminiHost()) return () => {};
  ensureGeminiGateDomObserver();
  idleTurnWakeupListeners.add(listener);
  if (!hasVisibleGeminiStopControl()) {
    queueMicrotask(() => {
      if (!idleTurnWakeupListeners.has(listener) || hasVisibleGeminiStopControl()) return;
      idleTurnWakeupListeners.delete(listener);
      try {
        listener();
      } catch {
        // Keep microtask isolated if a listener throws.
      }
    });
  }
  return () => {
    idleTurnWakeupListeners.delete(listener);
  };
};

export const canGeminiAutoExecute = (element: HTMLElement | null): boolean => {
  if (!isGeminiHost()) return true;
  return getGeminiTurnIdentity(element) !== null;
};

export const buildGeminiLogicalCallKey = (turn: GeminiTurnIdentity, callId: string): string =>
  `${turn.sessionId}::${turn.turnId}::${callId}`;

export const isGeminiTurnCurrent = (
  element: HTMLElement | null,
  expectedTurn: GeminiTurnIdentity | null | undefined,
): boolean => {
  if (!isGeminiHost()) return true;
  if (!element || !element.isConnected || !expectedTurn) return false;
  const currentTurn = getGeminiTurnIdentity(element);
  return !!currentTurn && currentTurn.sessionId === expectedTurn.sessionId && currentTurn.turnId === expectedTurn.turnId;
};

export const claimGeminiAutomaticInvocation = (
  turn: GeminiTurnIdentity | null | undefined,
  callId: string | null | undefined,
): string | null => {
  if (!isGeminiHost() || !turn || !callId) return null;
  syncGeminiUrl();
  if (turn.sessionId !== sessionGeneration) return null;
  const logicalKey = buildGeminiLogicalCallKey(turn, callId);
  if (autoClaims.has(logicalKey)) return null;
  const invocationId = `gemini-auto-${turn.sessionId}-${++invocationSequence}`;
  autoClaims.set(logicalKey, {
    invocationId,
    logicalKey,
    kind: "automatic",
    createdAt: Date.now(),
  });
  return invocationId;
};

export const isGeminiAutomaticInvocationActive = (
  turn: GeminiTurnIdentity | null | undefined,
  callId: string | null | undefined,
  invocationId: string | null | undefined,
): boolean => {
  if (!isGeminiHost()) return true;
  if (!turn || !callId || !invocationId) return false;
  syncGeminiUrl();
  if (turn.sessionId !== sessionGeneration) return false;
  const claim = autoClaims.get(buildGeminiLogicalCallKey(turn, callId));
  return !!claim && claim.kind === "automatic" && claim.invocationId === invocationId;
};

export const releaseGeminiAutomaticInvocation = (invocationId: string | null | undefined): void => {
  if (!invocationId) return;
  for (const [key, claim] of autoClaims) {
    if (claim.invocationId === invocationId && claim.kind === "automatic") {
      autoClaims.delete(key);
      return;
    }
  }
};

export const claimGeminiManualInvocation = (
  element: HTMLElement | null,
  callId: string | null | undefined,
): string | null => {
  if (!isGeminiHost() || !element || !callId) return null;
  const turn = getGeminiTurnIdentity(element);
  if (!turn) return null;
  const logicalKey = buildGeminiLogicalCallKey(turn, callId);
  const invocationId = `gemini-manual-${turn.sessionId}-${++invocationSequence}`;
  autoClaims.set(logicalKey, {
    invocationId,
    logicalKey,
    kind: "manual",
    createdAt: Date.now(),
  });
  return logicalKey;
};

export const resetGeminiTurnGateForTests = (): void => {
  currentPath = isBrowser() ? location.pathname + location.search : "";
  armed = false;
  sessionGeneration++;
  turnSequence = 0;
  invocationSequence = 0;
  activeSubmissionTurnId = null;
  activeSubmissionObserved = false;
  clearPendingSubmissionTracking();
  submissionBaselineResponses = new WeakSet<Element>();
  landingOrigin = null;
  migratedTurnOrigin = null;
  historicalResponses = new WeakSet<Element>();
  historicalBlocks = new WeakSet<Element>();
  liveStreamingBlocks = new WeakSet<Element>();
  liveStreamingResponses = new WeakSet<Element>();
  responseTurnIds = new WeakMap<Element, string>();
  blockTurnIds = new WeakMap<Element, string>();
  autoClaims.clear();
  idleTurnWakeupListeners.clear();
  resetSpaNavigationForTests();
  lastToolResultSent = null;
  toolResultSentSequence = 0;
  suppressUserTaskResetUntil = 0;
  if (isGeminiHost()) {
    snapshotExistingDomAsHistorical();
    snapshotSubmissionBaselineResponses();
  }
};
