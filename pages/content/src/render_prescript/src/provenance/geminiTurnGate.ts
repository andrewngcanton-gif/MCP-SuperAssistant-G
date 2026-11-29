// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  findVisibleGeminiStopControl,
  isGeminiControlDisabled,
  looksLikeGeminiSendControl,
} from './geminiControls';

const GEMINI_HOST = 'gemini.google.com';

const isBrowser = (): boolean =>
  typeof window !== 'undefined' && typeof document !== 'undefined' && typeof location !== 'undefined';

export const isGeminiHost = (): boolean => {
  if (!isBrowser()) return false;
  const host = location.hostname.toLowerCase();
  return host === GEMINI_HOST || host.endsWith(`.${GEMINI_HOST}`);
};

let initialized = false;
let currentPath = '';
let armed = false;
let historicalResponses = new WeakSet<Element>();
let historicalBlocks = new WeakSet<Element>();
let liveStreamingBlocks = new WeakSet<Element>();

const isGeminiNewChatPath = (path: string): boolean => /^(?:\/u\/\d+)?\/app\/?(?:\?.*)?$/i.test(path);
const isGeminiConcreteChatPath = (path: string): boolean => /^(?:\/u\/\d+)?\/app\/[^/?#]+/i.test(path);

const snapshotExistingDomAsHistorical = (): void => {
  if (!isBrowser()) return;
  document.querySelectorAll('model-response').forEach(el => historicalResponses.add(el));
  document.querySelectorAll('pre, code').forEach(el => historicalBlocks.add(el));
};

const syncGeminiUrl = (): void => {
  if (!isBrowser()) return;
  const nextPath = location.pathname + location.search;
  if (nextPath === currentPath) return;

  if (armed && isGeminiNewChatPath(currentPath) && isGeminiConcreteChatPath(nextPath)) {
    currentPath = nextPath;
    return;
  }

  armed = false;
  snapshotExistingDomAsHistorical();
  currentPath = nextPath;
};

const hasSubsequentUserQuery = (target: Element): boolean => {
  const queries = document.querySelectorAll('user-query');
  if (queries.length === 0) return false;
  const last = queries[queries.length - 1];
  return (target.compareDocumentPosition(last) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
};

const hasVisibleGeminiStopControl = (): boolean =>
  isBrowser() && findVisibleGeminiStopControl(document) !== null;

export const notifyGeminiSubmission = (): void => {
  if (!isGeminiHost()) return;
  syncGeminiUrl();
  snapshotExistingDomAsHistorical();
  armed = true;
};

const onWindowKeydown = (e: KeyboardEvent): void => {
  if (!isGeminiHost()) return;
  if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
  const target = e.target instanceof Element ? e.target : null;
  if (!target?.closest('.ql-editor, [contenteditable="true"], textarea')) return;
  notifyGeminiSubmission();
};

const onWindowClick = (e: MouseEvent): void => {
  if (!isGeminiHost()) return;
  const target = e.target instanceof Element ? e.target : null;
  const button = target?.closest('button');
  if (!(button instanceof HTMLButtonElement)) return;
  if (isGeminiControlDisabled(button) || !looksLikeGeminiSendControl(button)) return;
  notifyGeminiSubmission();
};

const onWindowNavigate = (): void => {
  if (!isGeminiHost()) return;
  syncGeminiUrl();
};

export const initializeGeminiTurnGate = (): void => {
  if (!isGeminiHost() || initialized) return;
  initialized = true;
  currentPath = location.pathname + location.search;
  armed = false;
  snapshotExistingDomAsHistorical();

  window.addEventListener('keydown', onWindowKeydown, true);
  window.addEventListener('click', onWindowClick, true);
  window.addEventListener('popstate', onWindowNavigate, true);
  window.addEventListener('hashchange', onWindowNavigate, true);
};

export const observeGeminiBlock = (
  block: HTMLElement,
  isComplete: boolean,
  isPreExistingIncomplete: boolean,
): void => {
  if (!isGeminiHost()) return;
  syncGeminiUrl();
  if (!isComplete && !isPreExistingIncomplete && (armed || hasVisibleGeminiStopControl())) {
    const modelResponse = block.closest('model-response');
    if (
      !historicalBlocks.has(block) &&
      !(modelResponse && historicalResponses.has(modelResponse)) &&
      !hasSubsequentUserQuery(modelResponse || block)
    ) {
      liveStreamingBlocks.add(block);
    }
  }
};

export const canGeminiAutoExecute = (element: HTMLElement | null): boolean => {
  if (!isGeminiHost()) return true;
  if (!element) return false;
  syncGeminiUrl();

  const source = (element as any)._mcpSource instanceof HTMLElement ? (element as any)._mcpSource : element;
  const modelResponse = source.closest('model-response') || element.closest('model-response');

  if (hasSubsequentUserQuery(modelResponse || source)) {
    historicalBlocks.add(source);
    if (modelResponse) historicalResponses.add(modelResponse);
    return false;
  }

  if (historicalBlocks.has(source) || (modelResponse && historicalResponses.has(modelResponse))) {
    return false;
  }

  if (armed || liveStreamingBlocks.has(source)) {
    return true;
  }

  historicalBlocks.add(source);
  if (modelResponse) historicalResponses.add(modelResponse);
  return false;
};

export const resetGeminiTurnGateForTests = (): void => {
  currentPath = isBrowser() ? location.pathname + location.search : '';
  armed = false;
  historicalResponses = new WeakSet<Element>();
  historicalBlocks = new WeakSet<Element>();
  liveStreamingBlocks = new WeakSet<Element>();
  if (isGeminiHost()) {
    snapshotExistingDomAsHistorical();
  }
};
