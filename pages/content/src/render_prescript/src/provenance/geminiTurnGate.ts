// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  findVisibleGeminiStopControl,
  isGeminiControlDisabled,
  looksLikeGeminiSendControl,
} from './geminiControls';
import {
  noteSubmissionGesture,
  registerSpaRouteListener,
  resetSpaNavigationForTests,
  wasUserInitiatedRouteChange,
} from "./spaNavigation";

const GEMINI_HOST = 'gemini.google.com';

const isBrowser = (): boolean =>
  typeof window !== "undefined" && typeof document !== "undefined" && typeof location !== "undefined";

export const isGeminiHost = (): boolean => {
  if (!isBrowser()) return false;
  const host = location.hostname.toLowerCase();
  return host === GEMINI_HOST || host.endsWith(`.${GEMINI_HOST}`);
};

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
let historicalResponses = new WeakSet<Element>();
let historicalBlocks = new WeakSet<Element>();
let liveStreamingBlocks = new WeakSet<Element>();
let landingOrigin: LandingTurnOrigin | null = null;
let migratedTurnOrigin: MigratedTurnOrigin | null = null;
let unsubSpaRoute: (() => void) | null = null;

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

const snapshotExistingDomAsHistorical = (): void => {
  if (!isBrowser()) return;
  document.querySelectorAll("model-response").forEach(el => historicalResponses.add(el));
  document.querySelectorAll("pre, code, .function-block").forEach(el => historicalBlocks.add(el));
};

const hasSubsequentUserQuery = (target: Element): boolean => {
  if (!target.isConnected) return false;
  const queries = document.querySelectorAll("user-query");
  if (queries.length === 0) return false;
  const last = queries[queries.length - 1];
  return (target.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
};

const hasVisibleGeminiStopControl = (): boolean =>
  isBrowser() && findVisibleGeminiStopControl(document) !== null;

const hasForeignModelResponse = (origin: { baselineResponses?: WeakSet<Element>; modelResponses: Set<Element> }): boolean => {
  if (origin.modelResponses.size === 0) return false;
  for (const mr of Array.from(document.querySelectorAll("model-response"))) {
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
  if (composer && !composer.isConnected) return false;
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

const invalidateMigratedTurn = (): void => {
  migratedTurnOrigin = null;
  landingOrigin = null;
  armed = false;
  sessionGeneration++;
  snapshotExistingDomAsHistorical();
};

const verifyMigratedTurnOrigin = (): void => {
  if (!migratedTurnOrigin) return;
  if (
    wasUserInitiatedRouteChange(migratedTurnOrigin.fromPath, migratedTurnOrigin.toPath) ||
    !areOriginElementsIntact(
      migratedTurnOrigin.composer,
      migratedTurnOrigin.turnElements,
      migratedTurnOrigin.modelResponses,
      migratedTurnOrigin.baselineResponses,
    )
  ) {
    invalidateMigratedTurn();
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
      landingOrigin = null;
      migratedTurnOrigin = null;
      currentPath = rawNext;
    }
    return;
  }
  verifyMigratedTurnOrigin();
  const nextPath = location.pathname + location.search;
  if (nextPath === currentPath) return;

  const canMigrate =
    armed &&
    !migratedTurnOrigin &&
    landingOrigin !== null &&
    landingOrigin.path === currentPath &&
    isSameGeminiLandingToConcrete(currentPath, nextPath) &&
    !wasUserInitiatedRouteChange(currentPath, nextPath) &&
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

  sessionGeneration++;
  armed = false;
  landingOrigin = null;
  migratedTurnOrigin = null;
  snapshotExistingDomAsHistorical();
  currentPath = nextPath;
};

const ensureGeminiRouteListener = (): void => {
  if (!isBrowser() || unsubSpaRoute) return;
  unsubSpaRoute = registerSpaRouteListener(() => {
    syncGeminiUrl();
  });
};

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

const resolveGeminiComposerElement = (hint?: Element | null): Element | null => {
  if (hint) {
    const direct = hint.closest(".ql-editor, [contenteditable=true], textarea");
    if (direct) return direct;
    const area = hint.closest(".input-area, .input-area-container, .chat-input-container, .text-input-field, form");
    const inside = area?.querySelector(".ql-editor, [contenteditable=true], textarea");
    if (inside) return inside;
  }
  return isBrowser() ? document.querySelector(".ql-editor, [contenteditable=true], textarea") : null;
};

export const notifyGeminiSubmission = (composerHint?: Element | null): void => {
  if (!isGeminiHost()) return;
  ensureGeminiRouteListener();
  noteSubmissionGesture();
  if (!currentPath && isBrowser()) {
    currentPath = location.pathname + location.search;
  }
  syncGeminiUrl();
  snapshotExistingDomAsHistorical();
  migratedTurnOrigin = null;
  armed = true;
  if (isGeminiNewChatPath(currentPath)) {
    const baselineResponses = new WeakSet<Element>();
    document.querySelectorAll("model-response").forEach(el => baselineResponses.add(el));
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
  if (!target?.closest(".ql-editor, [contenteditable=true], textarea")) return;
  notifyGeminiSubmission(target);
};

const onWindowClick = (e: MouseEvent): void => {
  if (!isGeminiHost()) return;
  const target = e.target instanceof Element ? e.target : null;
  const button = target?.closest("button");
  if (!(button instanceof HTMLButtonElement)) return;
  if (isGeminiControlDisabled(button) || !looksLikeGeminiSendControl(button)) return;
  notifyGeminiSubmission(button);
};

export const initializeGeminiTurnGate = (): void => {
  if (!isGeminiHost() || initialized) return;
  initialized = true;
  currentPath = location.pathname + location.search;
  armed = false;
  landingOrigin = null;
  migratedTurnOrigin = null;
  snapshotExistingDomAsHistorical();

  window.addEventListener("keydown", onWindowKeydown, true);
  window.addEventListener("click", onWindowClick, true);
  ensureGeminiRouteListener();
};

export const observeGeminiBlock = (
  block: HTMLElement,
  isComplete: boolean,
  isPreExistingIncomplete: boolean,
): void => {
  if (!isGeminiHost()) return;
  syncGeminiUrl();
  if (!isComplete && !isPreExistingIncomplete && (armed || hasVisibleGeminiStopControl())) {
    const modelResponse = block.closest("model-response");
    if (
      !historicalBlocks.has(block) &&
      !(modelResponse && historicalResponses.has(modelResponse)) &&
      !hasSubsequentUserQuery(modelResponse || block)
    ) {
      liveStreamingBlocks.add(block);
      recordActiveLandingTurnElements(block, block, modelResponse);
    }
  }
};

export const canGeminiAutoExecute = (element: HTMLElement | null): boolean => {
  if (!isGeminiHost()) return true;
  if (!element) return false;
  syncGeminiUrl();

  const source = (element as any)._mcpSource instanceof HTMLElement ? (element as any)._mcpSource : element;
  const modelResponse = source.closest("model-response") || element.closest("model-response");

  if (hasSubsequentUserQuery(modelResponse || source)) {
    historicalBlocks.add(source);
    if (modelResponse) historicalResponses.add(modelResponse);
    return false;
  }

  if (historicalBlocks.has(source) || historicalBlocks.has(element) || (modelResponse && historicalResponses.has(modelResponse))) {
    return false;
  }

  if (armed || liveStreamingBlocks.has(source)) {
    recordActiveLandingTurnElements(element, source, modelResponse);
    return true;
  }

  historicalBlocks.add(source);
  historicalBlocks.add(element);
  if (modelResponse) historicalResponses.add(modelResponse);
  return false;
};

export const resetGeminiTurnGateForTests = (): void => {
  currentPath = isBrowser() ? location.pathname + location.search : "";
  armed = false;
  sessionGeneration++;
  landingOrigin = null;
  migratedTurnOrigin = null;
  historicalResponses = new WeakSet<Element>();
  historicalBlocks = new WeakSet<Element>();
  liveStreamingBlocks = new WeakSet<Element>();
  resetSpaNavigationForTests();
  if (isGeminiHost()) {
    snapshotExistingDomAsHistorical();
  }
};
