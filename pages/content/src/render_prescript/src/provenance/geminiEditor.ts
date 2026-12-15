// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Shared Gemini editor read/write/clear helpers encapsulating Quill, Lexical, and
 * native input/textarea differences behind a single draft-safe boundary.
 *
 * Responsibilities:
 * - Choose one write strategy up front based on editor type (never issue a fallback write
 *   after a Lexical paste has already been dispatched).
 * - Track unsettled Lexical paste dispatches per editor node so retries wait for or adopt
 *   an already-dispatched slow paste instead of pasting a second copy.
 * - Verify draft preservation and landed payloads without collapsing internal whitespace
 *   or line breaks, so real whitespace/formatting edits by the user are never silently ignored.
 * - Verify that Lexical clearing actually leaves the host editor empty after reconciliation.
 *
 * Zero dependencies on adapters, Zustand stores, or renderers.
 */

import { isGeminiLexicalEditor, readEditableText } from './geminiControls';

const LEXICAL_RECONCILE_TIMEOUT_MS = 240;
const CAPSULE_CHIP_FLUSH_MIN_RECONCILE_TIMEOUT_MS = 450;
const CAPSULE_CHIP_FLUSH_MAX_RECONCILE_TIMEOUT_MS = 1800;
const LEXICAL_POLL_INTERVAL_MS = 15;
const LEXICAL_CLEAR_TIMEOUT_MS = 140;
const LEXICAL_CLEAR_SETTLE_MS = 45;

export type GeminiEditorWriteMethod =
  | 'lexical-paste'
  | 'quill-block'
  | 'native-value'
  | 'plain-contenteditable';

export type GeminiLexicalMismatchKind =
  | 'none'
  | 'unchanged'
  | 'prefix-only'
  | 'before-draft-changed'
  | 'nbsp-only'
  | 'tab-only'
  | 'zero-width-only'
  | 'unicode-nfc-only'
  | 'whitespace-or-newline'
  | 'length-truncated'
  | 'length-expanded'
  | 'content-diff';

export interface GeminiEditorWriteDiagnostics {
  elapsedMs: number;
  timeoutMs: number;
  beforeLen: number;
  expectedLen: number;
  actualLen: number;
  expectedLines: number;
  actualLines: number;
  childCount: number;
  firstDiffOffset: number;
  mismatchKind: GeminiLexicalMismatchKind;
}

export interface GeminiEditorWriteResult {
  ok: boolean;
  method: GeminiEditorWriteMethod;
  originalValue: string;
  finalValue: string;
  defaultPrevented?: boolean;
  reason?: string;
  diagnostics?: GeminiEditorWriteDiagnostics;
}

interface PendingLexicalWrite {
  text: string;
  beforeDraft: string;
  originHref: string;
  dispatchedAt: number;
}

const pendingLexicalWrites = new WeakMap<HTMLElement, PendingLexicalWrite>();

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Normalize only line-ending style and outer leading/trailing blank lines.
 * Internal spaces, tabs, indentation, and internal newlines are preserved verbatim
 * so user whitespace/newline edits are never masked as unchanged.
 */
export function trimEdgeNewlines(text: string): string {
  return normalizeLineEndings(text).replace(/^\n+|\n+$/g, '');
}

/**
 * Verify that `afterDraft` strictly preserves `beforeDraft` character-for-character
 * (including internal spaces and newlines) followed by a newline boundary and the exact
 * single `expectedPayload`, with no truncation, duplication, or concurrent user edits.
 */
export function matchesExpectedAppendedDraft(
  beforeDraft: string,
  expectedPayload: string,
  afterDraft: string,
): boolean {
  const before = trimEdgeNewlines(beforeDraft);
  const payload = trimEdgeNewlines(expectedPayload);
  const after = trimEdgeNewlines(afterDraft);
  if (!payload) return after === before;
  if (!before) return after === payload;
  if (!after.startsWith(before)) return false;
  const rest = after.slice(before.length);
  if (!rest.startsWith('\n')) return false;
  return rest.replace(/^\n+/, '') === payload;
}

function couldBePartialAppendPrefix(
  beforeDraft: string,
  expectedPayload: string,
  afterDraft: string,
): boolean {
  const before = trimEdgeNewlines(beforeDraft);
  const payload = trimEdgeNewlines(expectedPayload);
  const after = trimEdgeNewlines(afterDraft);
  if (!before) return after.length > 0 && payload.startsWith(after);
  if (!after.startsWith(before)) return false;
  const rest = after.slice(before.length);
  if (!rest.startsWith('\n')) return false;
  const tail = rest.replace(/^\n+/, '');
  return tail.length > 0 && payload.startsWith(tail);
}

function countExactOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

/**
 * Confirm whether a previously dispatched payload is already present verbatim (preserving
 * internal whitespace and newlines) in `currentDraft` beyond any occurrences that existed
 * before the original dispatch. Used exclusively in confirm-only checks (never dispatches paste).
 */
function hasVerbatimLandedPayload(
  currentDraft: string,
  expectedPayload: string,
  priorBeforeDraft?: string,
): boolean {
  const payload = trimEdgeNewlines(expectedPayload);
  if (!payload) return true;
  const current = trimEdgeNewlines(currentDraft);
  const priorCount = priorBeforeDraft
    ? countExactOccurrences(trimEdgeNewlines(priorBeforeDraft), payload)
    : 0;
  return countExactOccurrences(current, payload) >= priorCount + 1;
}

/**
 * Adaptive reconcile bound reserved exclusively for Gemini capsule chip flushes
 * (passed explicitly via `lexicalReconcileTimeoutMs` without changing the shared 240ms default).
 * Polling stays at 15ms so normal pastes still resolve immediately once landed.
 */
export function computeCapsuleChipFlushReconcileTimeoutMs(text: string): number {
  const normalized = normalizeLineEndings(text);
  const lineCount = normalized ? normalized.split('\n').length : 0;
  const charCount = normalized.length;
  const computed = 350 + lineCount * 4 + Math.floor(charCount / 25);
  return Math.min(
    CAPSULE_CHIP_FLUSH_MAX_RECONCILE_TIMEOUT_MS,
    Math.max(CAPSULE_CHIP_FLUSH_MIN_RECONCILE_TIMEOUT_MS, computed),
  );
}

function findFirstDiffOffset(expected: string, actual: string): number {
  const limit = Math.min(expected.length, actual.length);
  for (let i = 0; i < limit; i++) {
    if (expected.charCodeAt(i) !== actual.charCodeAt(i)) {
      return i;
    }
  }
  return expected.length === actual.length ? -1 : limit;
}

function countNormalizedLines(text: string): number {
  const trimmed = trimEdgeNewlines(text);
  return trimmed ? trimmed.split('\n').length : 0;
}

/**
 * Diagnostic-only mismatch classifier (NEVER used to authorize a write or send).
 * Emits only structural category and numeric offset — zero text content or raw codepoints.
 */
export function classifyLexicalMismatch(
  beforeDraft: string,
  expectedPayload: string,
  actualDraft: string,
): { firstDiffOffset: number; mismatchKind: GeminiLexicalMismatchKind } {
  const before = trimEdgeNewlines(beforeDraft);
  const payload = trimEdgeNewlines(expectedPayload);
  const actual = trimEdgeNewlines(actualDraft);

  if (actual === before) {
    return { firstDiffOffset: before.length, mismatchKind: 'unchanged' };
  }

  let actualTail = actual;
  if (before) {
    if (!actual.startsWith(before)) {
      return {
        firstDiffOffset: findFirstDiffOffset(before, actual),
        mismatchKind: 'before-draft-changed',
      };
    }
    const rest = actual.slice(before.length);
    if (!rest.startsWith('\n')) {
      return { firstDiffOffset: before.length, mismatchKind: 'whitespace-or-newline' };
    }
    actualTail = rest.replace(/^\n+/, '');
  }

  const firstDiffOffset = findFirstDiffOffset(payload, actualTail);
  if (firstDiffOffset === -1) {
    return { firstDiffOffset: -1, mismatchKind: 'none' };
  }
  if (actualTail.length < payload.length && payload.startsWith(actualTail)) {
    return { firstDiffOffset, mismatchKind: 'prefix-only' };
  }
  if (actualTail.replace(/\u00a0/g, ' ') === payload.replace(/\u00a0/g, ' ')) {
    return { firstDiffOffset, mismatchKind: 'nbsp-only' };
  }
  if (actualTail.replace(/\t/g, ' ') === payload.replace(/\t/g, ' ')) {
    return { firstDiffOffset, mismatchKind: 'tab-only' };
  }
  if (actualTail.replace(/[\u200B\u200C\u200D\uFEFF]/g, '') === payload.replace(/[\u200B\u200C\u200D\uFEFF]/g, '')) {
    return { firstDiffOffset, mismatchKind: 'zero-width-only' };
  }
  if (actualTail.normalize('NFC') === payload.normalize('NFC')) {
    return { firstDiffOffset, mismatchKind: 'unicode-nfc-only' };
  }
  if (
    actualTail.replace(/[\s\u00a0\u200B\u200C\u200D\uFEFF]+/g, ' ').trim() ===
    payload.replace(/[\s\u00a0\u200B\u200C\u200D\uFEFF]+/g, ' ').trim()
  ) {
    return { firstDiffOffset, mismatchKind: 'whitespace-or-newline' };
  }
  if (actualTail.length < payload.length) {
    return { firstDiffOffset, mismatchKind: 'length-truncated' };
  }
  if (actualTail.length > payload.length) {
    return { firstDiffOffset, mismatchKind: 'length-expanded' };
  }
  return { firstDiffOffset, mismatchKind: 'content-diff' };
}

function buildWriteDiagnostics(options: {
  editor: HTMLElement;
  beforeDraft: string;
  expectedPayload: string;
  actualDraft: string;
  startedAt: number;
  timeoutMs: number;
}): GeminiEditorWriteDiagnostics {
  const { editor, beforeDraft, expectedPayload, actualDraft, startedAt, timeoutMs } = options;
  const { firstDiffOffset, mismatchKind } = classifyLexicalMismatch(beforeDraft, expectedPayload, actualDraft);
  return {
    elapsedMs: Math.max(0, Date.now() - startedAt),
    timeoutMs: Math.max(0, timeoutMs),
    beforeLen: trimEdgeNewlines(beforeDraft).length,
    expectedLen: trimEdgeNewlines(expectedPayload).length,
    actualLen: trimEdgeNewlines(actualDraft).length,
    expectedLines: countNormalizedLines(expectedPayload),
    actualLines: countNormalizedLines(actualDraft),
    childCount: editor.isConnected ? editor.children.length : -1,
    firstDiffOffset,
    mismatchKind,
  };
}

export function clearGeminiPendingWrite(editor: HTMLElement | null | undefined): void {
  if (editor) {
    pendingLexicalWrites.delete(editor);
  }
}

function collapseCaretToEnd(element: HTMLElement): void {
  element.focus();
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  try {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } catch {
    // Ignore selection errors in detached/non-selectable states.
  }
}

function selectAllContents(element: HTMLElement): void {
  element.focus();
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  try {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection();
    if (selection) {
      selection.removeAllRanges();
      selection.addRange(range);
    }
  } catch {
    // Ignore selection errors in detached/non-selectable states.
  }
}

function waitForLexicalWriteToLand(options: {
  editor: HTMLElement;
  beforeDraft: string;
  text: string;
  originHref?: string;
  isSameConversation?: (from: string, to: string) => boolean;
  timeoutMs: number;
  defaultPrevented?: boolean;
  clearPendingOnTimeout?: boolean;
  collectFailureDiagnostics?: boolean;
}): Promise<GeminiEditorWriteResult> {
  const {
    editor,
    beforeDraft,
    text,
    originHref,
    isSameConversation,
    timeoutMs,
    defaultPrevented,
    clearPendingOnTimeout = false,
    collectFailureDiagnostics = false,
  } = options;
  const beforeTrimmed = trimEdgeNewlines(beforeDraft);

  const isStillSameContext = (): boolean => {
    if (!editor.isConnected) return false;
    if (originHref && isSameConversation && typeof window !== 'undefined') {
      return isSameConversation(originHref, window.location.href);
    }
    return true;
  };

  return new Promise<GeminiEditorWriteResult>(resolve => {
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, timeoutMs);

    const maybeDiagnostics = (actualDraft: string): GeminiEditorWriteDiagnostics | undefined =>
      collectFailureDiagnostics
        ? buildWriteDiagnostics({
            editor,
            beforeDraft,
            expectedPayload: text,
            actualDraft,
            startedAt,
            timeoutMs,
          })
        : undefined;

    const evaluate = (): void => {
      if (!isStillSameContext()) {
        pendingLexicalWrites.delete(editor);
        const finalValue = editor.isConnected ? readEditableText(editor) : '';
        resolve({
          ok: false,
          method: 'lexical-paste',
          originalValue: beforeDraft,
          finalValue,
          defaultPrevented,
          reason: 'context-changed-during-lexical-write',
          diagnostics: maybeDiagnostics(finalValue),
        });
        return;
      }

      const current = readEditableText(editor);
      if (matchesExpectedAppendedDraft(beforeDraft, text, current)) {
        pendingLexicalWrites.delete(editor);
        resolve({
          ok: true,
          method: 'lexical-paste',
          originalValue: beforeDraft,
          finalValue: current,
          defaultPrevented,
        });
        return;
      }

      const currentTrimmed = trimEdgeNewlines(current);
      if (currentTrimmed !== beforeTrimmed && !couldBePartialAppendPrefix(beforeDraft, text, current)) {
        // Keep pendingLexicalWrites recorded here: the already-dispatched paste may still land
        // on top of the user's edited draft, and a subsequent confirmOnly retry needs priorBeforeDraft
        // so it can recognize the landed payload without dispatching a duplicate paste.
        resolve({
          ok: false,
          method: 'lexical-paste',
          originalValue: beforeDraft,
          finalValue: current,
          defaultPrevented,
          reason: 'draft-changed-during-lexical-write',
          diagnostics: maybeDiagnostics(current),
        });
        return;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        if (clearPendingOnTimeout) {
          pendingLexicalWrites.delete(editor);
        }
        resolve({
          ok: false,
          method: 'lexical-paste',
          originalValue: beforeDraft,
          finalValue: current,
          defaultPrevented,
          reason: 'lexical-paste-reconcile-timeout',
          diagnostics: maybeDiagnostics(current),
        });
        return;
      }

      setTimeout(evaluate, Math.min(LEXICAL_POLL_INTERVAL_MS, remaining));
    };

    // Evaluate immediately first (covers already-landed retries with zero delay),
    // otherwise poll on the next tick.
    if (isStillSameContext() && matchesExpectedAppendedDraft(beforeDraft, text, readEditableText(editor))) {
      evaluate();
      return;
    }
    setTimeout(evaluate, Math.min(LEXICAL_POLL_INTERVAL_MS, Math.max(0, timeoutMs)));
  });
}

/**
 * Confirm-only check for a batch that was ALREADY dispatched to `editor` in an earlier attempt.
 * Strictly NEVER dispatches a paste event — it only verifies whether the previously dispatched
 * payload has already landed (including after a user edit or arbitrarily long delay) or lands
 * within the bounded wait window.
 */
function confirmExistingLexicalWrite(options: {
  editor: HTMLElement;
  text: string;
  originHref?: string;
  isSameConversation?: (from: string, to: string) => boolean;
  timeoutMs?: number;
  collectFailureDiagnostics?: boolean;
  onDiagnostic?: (message: string) => void;
}): Promise<GeminiEditorWriteResult> {
  const {
    editor,
    text,
    originHref,
    isSameConversation,
    collectFailureDiagnostics = false,
    onDiagnostic,
  } = options;
  const timeoutMs = options.timeoutMs ?? LEXICAL_RECONCILE_TIMEOUT_MS;
  const nowHref = originHref ?? (typeof window !== 'undefined' ? window.location.href : '');
  const pending = pendingLexicalWrites.get(editor);
  const samePendingRoute =
    !!pending &&
    (!isSameConversation || !pending.originHref || !nowHref || isSameConversation(pending.originHref, nowHref));
  const priorBeforeDraft = samePendingRoute ? pending.beforeDraft : undefined;
  const confirmStartDraft = readEditableText(editor);
  const confirmStartTrimmed = trimEdgeNewlines(confirmStartDraft);

  onDiagnostic?.('Confirming previously dispatched Lexical write (confirm-only; no paste dispatched)');

  const isStillSameContext = (): boolean => {
    if (!editor.isConnected) return false;
    if (originHref && isSameConversation && typeof window !== 'undefined') {
      return isSameConversation(originHref, window.location.href);
    }
    return true;
  };

  return new Promise<GeminiEditorWriteResult>(resolve => {
    const startedAt = Date.now();
    const deadline = startedAt + Math.max(0, timeoutMs);
    const diagnosticBeforeDraft = priorBeforeDraft ?? confirmStartDraft;

    const maybeDiagnostics = (actualDraft: string): GeminiEditorWriteDiagnostics | undefined =>
      collectFailureDiagnostics
        ? buildWriteDiagnostics({
            editor,
            beforeDraft: diagnosticBeforeDraft,
            expectedPayload: text,
            actualDraft,
            startedAt,
            timeoutMs,
          })
        : undefined;

    const evaluate = (): void => {
      if (!isStillSameContext()) {
        pendingLexicalWrites.delete(editor);
        const finalValue = editor.isConnected ? readEditableText(editor) : '';
        resolve({
          ok: false,
          method: 'lexical-paste',
          originalValue: diagnosticBeforeDraft,
          finalValue,
          reason: 'context-changed-during-lexical-confirm',
          diagnostics: maybeDiagnostics(finalValue),
        });
        return;
      }

      const current = readEditableText(editor);
      if (
        (priorBeforeDraft !== undefined && matchesExpectedAppendedDraft(priorBeforeDraft, text, current)) ||
        hasVerbatimLandedPayload(current, text, priorBeforeDraft)
      ) {
        pendingLexicalWrites.delete(editor);
        resolve({
          ok: true,
          method: 'lexical-paste',
          originalValue: diagnosticBeforeDraft,
          finalValue: current,
        });
        return;
      }

      const currentTrimmed = trimEdgeNewlines(current);
      if (
        currentTrimmed !== confirmStartTrimmed &&
        !couldBePartialAppendPrefix(confirmStartDraft, text, current) &&
        (priorBeforeDraft === undefined || !couldBePartialAppendPrefix(priorBeforeDraft, text, current))
      ) {
        resolve({
          ok: false,
          method: 'lexical-paste',
          originalValue: diagnosticBeforeDraft,
          finalValue: current,
          reason: 'draft-changed-during-lexical-confirm',
          diagnostics: maybeDiagnostics(current),
        });
        return;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        resolve({
          ok: false,
          method: 'lexical-paste',
          originalValue: diagnosticBeforeDraft,
          finalValue: current,
          reason: 'lexical-confirm-not-landed',
          diagnostics: maybeDiagnostics(current),
        });
        return;
      }

      setTimeout(evaluate, Math.min(LEXICAL_POLL_INTERVAL_MS, remaining));
    };

    // Fast path: if already landed (e.g. after user edit or >30s wait), resolve immediately.
    if (
      isStillSameContext() &&
      ((priorBeforeDraft !== undefined && matchesExpectedAppendedDraft(priorBeforeDraft, text, confirmStartDraft)) ||
        hasVerbatimLandedPayload(confirmStartDraft, text, priorBeforeDraft))
    ) {
      evaluate();
      return;
    }

    setTimeout(evaluate, Math.min(LEXICAL_POLL_INTERVAL_MS, Math.max(0, timeoutMs)));
  });
}

async function writeViaLexicalPaste(options: {
  editor: HTMLElement;
  text: string;
  originHref?: string;
  isSameConversation?: (from: string, to: string) => boolean;
  timeoutMs?: number;
  confirmOnly?: boolean;
  collectFailureDiagnostics?: boolean;
  onDiagnostic?: (message: string) => void;
}): Promise<GeminiEditorWriteResult> {
  const {
    editor,
    text,
    originHref,
    isSameConversation,
    onDiagnostic,
    confirmOnly,
    collectFailureDiagnostics = false,
  } = options;
  if (confirmOnly) {
    return confirmExistingLexicalWrite(options);
  }

  const timeoutMs = options.timeoutMs ?? LEXICAL_RECONCILE_TIMEOUT_MS;
  const nowHref = originHref ?? (typeof window !== 'undefined' ? window.location.href : '');

  // Explicit new write (`confirmOnly !== true`): batch identity is owned by the caller
  // (`input-chips` uses `confirmOnly: true` for same-batch retries). Clear any stale
  // pending record from an abandoned/removed batch and perform this new write directly.
  pendingLexicalWrites.delete(editor);

  const originalValue = readEditableText(editor);
  const beforeTrimmed = trimEdgeNewlines(originalValue);

  // Strategy is fixed before dispatching: Lexical editors take a single synthetic paste.
  // defaultPrevented is logged for diagnostics only and never authorizes a second write.
  collapseCaretToEnd(editor);

  const toPaste =
    beforeTrimmed.length > 0 && !/^\r?\n/.test(text)
      ? `\n${text}`
      : text;

  pendingLexicalWrites.set(editor, {
    text,
    beforeDraft: originalValue,
    originHref: nowHref,
    dispatchedAt: Date.now(),
  });

  const dataTransfer = new DataTransfer();
  dataTransfer.setData('text/plain', toPaste);
  const pasteEvent = new ClipboardEvent('paste', {
    bubbles: true,
    cancelable: true,
    clipboardData: dataTransfer,
  });
  editor.dispatchEvent(pasteEvent);

  const defaultPrevented = pasteEvent.defaultPrevented;
  onDiagnostic?.(`Lexical paste dispatched (defaultPrevented=${defaultPrevented})`);

  return waitForLexicalWriteToLand({
    editor,
    beforeDraft: originalValue,
    text,
    originHref: nowHref,
    isSameConversation,
    timeoutMs,
    defaultPrevented,
    collectFailureDiagnostics,
  });
}

/**
 * Write `text` into the resolved Gemini editor using a strategy chosen up front
 * from the editor type (Lexical vs. native input/textarea vs. Quill/contenteditable).
 */
export async function writeGeminiEditorText(options: {
  targetElement: HTMLElement;
  explicitTarget: boolean;
  text: string;
  originHref?: string;
  isSameConversation?: (from: string, to: string) => boolean;
  lexicalReconcileTimeoutMs?: number;
  confirmOnly?: boolean;
  collectFailureDiagnostics?: boolean;
  onDiagnostic?: (message: string) => void;
}): Promise<GeminiEditorWriteResult> {
  const {
    targetElement,
    explicitTarget,
    text,
    originHref,
    isSameConversation,
    lexicalReconcileTimeoutMs,
    confirmOnly,
    collectFailureDiagnostics,
    onDiagnostic,
  } = options;

  const lexicalEditor = !explicitTarget
    ? ((targetElement.closest('[data-lexical-editor="true"]') as HTMLElement | null) ??
        (isGeminiLexicalEditor(targetElement) ? targetElement : null))
    : isGeminiLexicalEditor(targetElement)
      ? targetElement
      : null;

  if (lexicalEditor) {
    return writeViaLexicalPaste({
      editor: lexicalEditor,
      text,
      originHref,
      isSameConversation,
      timeoutMs: lexicalReconcileTimeoutMs,
      confirmOnly,
      collectFailureDiagnostics,
      onDiagnostic,
    });
  }

  if (confirmOnly) {
    const current = readEditableText(targetElement);
    const landed = hasVerbatimLandedPayload(current, text);
    return {
      ok: landed,
      method: targetElement instanceof HTMLTextAreaElement || targetElement instanceof HTMLInputElement ? 'native-value' : 'plain-contenteditable',
      originalValue: current,
      finalValue: current,
      reason: landed ? undefined : 'confirm-not-landed',
    };
  }

  if (targetElement instanceof HTMLTextAreaElement || targetElement instanceof HTMLInputElement) {
    const originalValue = targetElement.value;
    targetElement.focus();
    const finalValue = originalValue ? `${originalValue}\n${text}` : text;
    targetElement.value = finalValue;
    targetElement.dispatchEvent(new Event('input', { bubbles: true }));
    targetElement.dispatchEvent(new Event('change', { bubbles: true }));
    return {
      ok: true,
      method: 'native-value',
      originalValue,
      finalValue,
    };
  }

  const blockEditor = !explicitTarget
    ? ((targetElement.closest('.ql-editor, [contenteditable="true"]') as HTMLElement | null) ?? null)
    : null;

  let originalValue = '';
  let finalValue = '';
  let dispatchTarget: HTMLElement = targetElement;
  let method: GeminiEditorWriteMethod = 'plain-contenteditable';

  if (blockEditor && blockEditor.children.length > 0) {
    method = 'quill-block';
    originalValue = readEditableText(blockEditor);
    const hasExistingText = originalValue.trim().length > 0;
    blockEditor.focus();

    const lastChild = blockEditor.lastElementChild as HTMLElement | null;
    const isLastChildEmptyParagraph =
      !!lastChild &&
      lastChild === blockEditor.lastChild &&
      lastChild.tagName === 'P' &&
      readEditableText(lastChild).trim().length === 0;

    if (!hasExistingText) {
      const targetParagraph =
        (lastChild?.tagName === 'P' ? lastChild : blockEditor.querySelector<HTMLElement>('p')) ?? null;
      if (targetParagraph) {
        targetParagraph.textContent = text;
        dispatchTarget = targetParagraph;
      } else {
        const p = document.createElement('p');
        p.textContent = text;
        blockEditor.textContent = '';
        blockEditor.appendChild(p);
        dispatchTarget = p;
      }
      finalValue = text;
    } else if (isLastChildEmptyParagraph && lastChild) {
      lastChild.textContent = text;
      dispatchTarget = lastChild;
      finalValue = `${originalValue}\n${text}`;
    } else {
      // Append a trailing <p> after all existing draft blocks so inserted payloads never
      // land inside the first paragraph ahead of subsequent user paragraphs.
      const p = document.createElement('p');
      p.textContent = text;
      blockEditor.appendChild(p);
      dispatchTarget = p;
      finalValue = `${originalValue}\n${text}`;
    }
  } else {
    originalValue = targetElement.textContent || '';
    targetElement.focus();
    finalValue = originalValue ? `${originalValue}\n${text}` : text;
    targetElement.textContent = finalValue;
  }

  dispatchTarget.dispatchEvent(new Event('input', { bubbles: true }));
  dispatchTarget.dispatchEvent(new Event('change', { bubbles: true }));
  dispatchTarget.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true }));
  dispatchTarget.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true }));

  return {
    ok: true,
    method,
    originalValue,
    finalValue,
  };
}

/**
 * Clear an extension-owned draft from the Gemini editor and verify that the host editor
 * actually stays empty after reconciliation (important for Lexical, which reverts direct
 * DOM mutations when its internal EditorState did not accept the deletion).
 */
export async function clearGeminiEditorText(
  input: HTMLElement,
  options?: { lexicalTimeoutMs?: number; lexicalSettleMs?: number },
): Promise<boolean> {
  if (!input.isConnected) return false;
  pendingLexicalWrites.delete(input);

  if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input.value.length === 0;
  }

  if (isGeminiLexicalEditor(input)) {
    const lexicalRoot = (input.closest('[data-lexical-editor="true"]') as HTMLElement | null) ?? input;
    pendingLexicalWrites.delete(lexicalRoot);
    if (readEditableText(lexicalRoot).trim().length === 0) {
      return true;
    }

    selectAllContents(lexicalRoot);
    const beforeInputEvent = new InputEvent('beforeinput', {
      bubbles: true,
      cancelable: true,
      inputType: 'deleteContentBackward',
    });
    lexicalRoot.dispatchEvent(beforeInputEvent);

    // If the host did not intercept beforeinput, fall back once to execCommand('delete')
    // while selection still covers the full editor.
    if (!beforeInputEvent.defaultPrevented && readEditableText(lexicalRoot).trim().length > 0) {
      try {
        if (typeof document.execCommand === 'function') {
          document.execCommand('delete', false);
        }
      } catch {
        // Ignore execCommand failures; host state verification below decides success.
      }
    }

    const timeoutMs = options?.lexicalTimeoutMs ?? LEXICAL_CLEAR_TIMEOUT_MS;
    const settleMs = options?.lexicalSettleMs ?? LEXICAL_CLEAR_SETTLE_MS;
    const deadline = Date.now() + Math.max(0, timeoutMs);

    while (Date.now() < deadline) {
      if (!lexicalRoot.isConnected) return false;
      if (readEditableText(lexicalRoot).trim().length === 0) {
        // Wait briefly to confirm Lexical did not reconcile the old state back into the DOM.
        await new Promise(resolve => setTimeout(resolve, settleMs));
        return lexicalRoot.isConnected && readEditableText(lexicalRoot).trim().length === 0;
      }
      await new Promise(resolve => setTimeout(resolve, LEXICAL_POLL_INTERVAL_MS));
    }

    return lexicalRoot.isConnected && readEditableText(lexicalRoot).trim().length === 0;
  }

  if (input.classList.contains('ql-editor')) {
    input.innerHTML = '<p><br></p>';
  } else {
    input.textContent = '';
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  return readEditableText(input).trim().length === 0;
}
