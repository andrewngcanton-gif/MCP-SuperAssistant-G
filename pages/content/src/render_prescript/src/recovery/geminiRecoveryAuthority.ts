// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Private, in-bundle authority for one Gemini full-instructions recovery.
 *
 * The public `mcp:tool-execution-complete` event intentionally carries no recovery classification.
 * The renderer (the producer of the actual tool failure) records a one-time record keyed by the
 * exact detail object; the automation service consumes it from the same object identity. A page
 * script cannot read or fabricate this WeakMap entry, even though it can observe the DOM event.
 */

import type { McpToolErrorMeta } from '@extension/shared';

export interface GeminiRecoveryAuthority {
  meta: McpToolErrorMeta;
  /** Exact card that produced this failure, so callId reuse cannot bind the button to an old card. */
  anchor: HTMLElement;
  /** Native error text marker used to recognize the just-sent error result bubble. */
  errorMarker: string;
  /** `user-query` count at failure time; at most the one matching error-result bubble may follow. */
  userQueryCountAtFailure: number;
  /** Internal-only: the full instruction chip is already in the pending message. */
  instructionsInserted?: boolean;
}

const authorities = new WeakMap<object, GeminiRecoveryAuthority>();

export const recordGeminiRecoveryFailure = (
  detail: object,
  authority: GeminiRecoveryAuthority | null,
): void => {
  if (authority) authorities.set(detail, authority);
};

export const takeGeminiRecoveryAuthority = (detail: object): GeminiRecoveryAuthority | null => {
  const authority = authorities.get(detail) ?? null;
  authorities.delete(detail);
  return authority;
};
