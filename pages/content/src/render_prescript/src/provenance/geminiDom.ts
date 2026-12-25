// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Pure DOM recognition helpers for Google Gemini message structures across both
 * legacy Angular (`<user-query>`, `<model-response>`, `div.query-content`) and
 * rolled-out React/Base UI capsule pages (`section[data-test-id="user-query"]`,
 * `section[data-test-id="model-response"]`, `div[data-testid="user-prompt-content"]`).
 *
 * Intentionally has zero dependencies on adapters, Zustand stores, or renderers so
 * turn gating, recovery, automation, and result folding share one source of truth.
 */

export const GEMINI_USER_QUERY_SELECTOR =
  'user-query, section[data-test-id="user-query"], app-chat-turns-user';

export const GEMINI_MODEL_RESPONSE_SELECTOR =
  'model-response, section[data-test-id="model-response"], app-chat-turns-agent';

export const GEMINI_USER_PROMPT_BUBBLE_SELECTOR =
  'div[data-testid="user-prompt-bubble"], ai-element-user-query-bubble';

export const GEMINI_USER_PROMPT_CONTENT_SELECTOR =
  'div.query-content, div[data-testid="user-prompt-content"], ai-element-user-query-bubble';

export const GEMINI_CAPSULE_USER_PROMPT_CONTENT_SELECTOR = 'div[data-testid="user-prompt-content"]';

export const GEMINI_NON_DESTRUCTIVE_USER_PROMPT_CONTENT_SELECTOR =
  'div[data-testid="user-prompt-content"], ai-element-user-query-bubble';

export const GEMINI_MODEL_RESPONSE_TURN_ID_ATTR = 'data-model-response-turn-id';

export const GEMINI_TURN_WRAPPER_BOUNDARY_SELECTOR =
  "body, html, main, [role='main'], article, .chat-web, .chat-history, .main-content, infinite-scroller, app-chat-page, app-chat-transcript";

export function queryGeminiUserQueries(root: ParentNode = document): Element[] {
  if (typeof document === 'undefined') return [];
  return Array.from(root.querySelectorAll(GEMINI_USER_QUERY_SELECTOR));
}

export function countGeminiUserQueries(root: ParentNode = document): number {
  if (typeof document === 'undefined') return 0;
  return root.querySelectorAll(GEMINI_USER_QUERY_SELECTOR).length;
}

export function queryGeminiModelResponses(root: ParentNode = document): Element[] {
  if (typeof document === 'undefined') return [];
  return Array.from(root.querySelectorAll(GEMINI_MODEL_RESPONSE_SELECTOR));
}

export function closestGeminiUserQuery(element: Element | null): Element | null {
  return element?.closest(GEMINI_USER_QUERY_SELECTOR) ?? null;
}

export function closestGeminiModelResponse(element: Element | null): Element | null {
  return element?.closest(GEMINI_MODEL_RESPONSE_SELECTOR) ?? null;
}

export function isInsideGeminiUserMessage(element: Element | null): boolean {
  if (!element) return false;
  return Boolean(
    element.closest(GEMINI_USER_QUERY_SELECTOR) ||
    element.closest(GEMINI_USER_PROMPT_BUBBLE_SELECTOR),
  );
}

export function isGeminiCapsuleUserPromptContent(element: Element | null): boolean {
  return Boolean(element?.matches(GEMINI_CAPSULE_USER_PROMPT_CONTENT_SELECTOR));
}

export function isGeminiNonDestructiveUserPromptContent(element: Element | null): boolean {
  return Boolean(element?.matches(GEMINI_NON_DESTRUCTIVE_USER_PROMPT_CONTENT_SELECTOR));
}

/**
 * Collect stable host-owned identifiers associated with a Gemini model response
 * across both legacy Angular and rolled-out React/Base UI layouts.
 */
export function collectGeminiModelResponseIds(
  modelResponse: Element | null,
  container?: Element | null,
): string[] {
  const legacyInner = modelResponse?.querySelector('message-content[id], response-container[id]') ?? null;
  const capsuleInner = modelResponse?.querySelector(`[${GEMINI_MODEL_RESPONSE_TURN_ID_ATTR}]`) ?? null;

  const candidates = [
    modelResponse?.getAttribute('id'),
    modelResponse?.getAttribute('data-response-id'),
    modelResponse?.getAttribute('data-turn-id'),
    modelResponse?.getAttribute('data-row-key'),
    modelResponse?.getAttribute('data-message-id'),
    modelResponse?.getAttribute(GEMINI_MODEL_RESPONSE_TURN_ID_ATTR),
    legacyInner?.getAttribute('id'),
    capsuleInner?.getAttribute(GEMINI_MODEL_RESPONSE_TURN_ID_ATTR),
    container?.getAttribute('id'),
    container?.getAttribute('data-turn-id'),
    container?.getAttribute('data-row-key'),
    container?.getAttribute('data-response-id'),
    container?.getAttribute('data-message-id'),
  ];

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const value of candidates) {
    const trimmed = value?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      ids.push(trimmed);
    }
  }
  return ids;
}
