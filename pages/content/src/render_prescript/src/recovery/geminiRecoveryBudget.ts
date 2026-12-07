// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * One automatic full-instructions retry per Gemini failure chain.
 *
 * The budget is consumed when a recovery message is prepared and is reset only by genuine task
 * progress (a successful non-meta tool result) or a new user submission. Another error result,
 * a tool lookup, a redraw, or an automatic result send never resets it.
 */

let sessionId: number | null = null;
let consumed = false;

const sync = (current: number | null): void => {
  if (current === null) return;
  if (sessionId === null || current !== sessionId) {
    sessionId = current;
    consumed = false;
  }
};

export const canAutoRecover = (currentSessionId: number | null = null): boolean => {
  sync(currentSessionId);
  return !consumed;
};

export const consumeAutoRecovery = (currentSessionId: number | null = null): void => {
  sync(currentSessionId);
  consumed = true;
};

/** A real successful tool result proved progress; allow one new recovery later in this task. */
export const noteGeminiRecoveryProgress = (currentSessionId: number | null = null): void => {
  sync(currentSessionId);
  consumed = false;
};

/** A new user task starts a new recovery chain even in the same conversation. */
export const noteGeminiNewUserTask = (currentSessionId: number | null = null): void => {
  sync(currentSessionId);
  consumed = false;
};

export const resetGeminiRecoveryBudgetForTests = (): void => {
  sessionId = null;
  consumed = false;
};
