// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Internal, in-bundle bridge for Gemini recovery authorization.
 *
 * A DOM custom event is deliberately NOT used: page scripts can dispatch arbitrary events, and
 * the recovery path may write and submit the composer. Both the detector and the sender are in
 * the same content-script bundle, so a module-level callback is the authorization boundary.
 */

export type GeminiRecoveryMode = 'shorthand' | 'error-manual';

export interface GeminiRecoveryGuard {
  response: Element;
  /** `user-query` count at the failure; the just-sent error bubble may add exactly one. */
  baselineUserQueries: number;
  errorMarker: string;
}

export interface GeminiRecoveryRequest {
  element: HTMLElement;
  response?: Element | null;
  hint?: HTMLElement | null;
  manual: boolean;
  mode: GeminiRecoveryMode;
  href: string;
  sessionId: number | null;
  guard?: GeminiRecoveryGuard;
}

type Handler = (request: GeminiRecoveryRequest) => void;

let handler: Handler | null = null;

export const setGeminiRecoveryRequestHandler = (next: Handler | null): void => {
  handler = next;
};

export const clearGeminiRecoveryRequestHandler = (): void => {
  handler = null;
};

export const requestGeminiRecovery = (request: GeminiRecoveryRequest): boolean => {
  if (!handler) return false;
  handler(request);
  return true;
};
