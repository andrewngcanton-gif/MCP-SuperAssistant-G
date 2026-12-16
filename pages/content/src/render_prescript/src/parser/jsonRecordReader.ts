// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Layer 1 shared JSON object record reader.
 *
 * Pure, DOM-free scanner that extracts top-level `{...}` JSON objects from
 * newline-delimited, compact, or pretty-printed multi-line text while honoring
 * string literals, escape sequences, and nested braces/brackets.
 *
 * Strict JSON.parse is always attempted first. Only on parse failure does it
 * attempt a bounded trailing-comma repair outside strings (never comments,
 * single quotes, or double commas). Unexpected non-whitespace text and
 * unclosed trailing fragments are reported verbatim rather than silently dropped.
 */

export interface JsonRecordEntry {
  /** Exact slice of the top-level `{...}` text from the input */
  raw: string;
  start: number;
  end: number;
  /** Populated only when JSON.parse (or bounded trailing-comma repair) yields a plain object */
  parsed: Record<string, unknown> | null;
  /** Original JSON.parse error message when both strict and trailing-comma parsing fail */
  error: string | null;
  /** True only when bounded trailing-comma removal was required for parsing to succeed */
  repairedTrailingComma: boolean;
}

export interface JsonRecordReadResult {
  records: JsonRecordEntry[];
  /** Unclosed `{...` tail slice if the input ends inside a top-level object, otherwise null */
  trailingFragment: string | null;
  /** True if any non-whitespace text appears outside top-level `{...}` records */
  hasUnexpectedText: boolean;
  /** Non-whitespace text appearing before the first `{` (empty string if none) */
  leadingText: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Remove single trailing commas immediately before `}` or `]` outside double-quoted strings.
 * Does NOT strip comments, convert single quotes, or collapse double commas (e.g. `[1,,]`, `[,]`).
 */
export function stripTrailingCommasOutsideStrings(jsonText: string): string {
  let out = '';
  let inString = false;
  let escapeNext = false;
  let lastSignificantChar = '';
  const len = jsonText.length;

  for (let i = 0; i < len; i++) {
    const ch = jsonText[i];

    if (inString) {
      out += ch;
      if (escapeNext) {
        escapeNext = false;
      } else if (ch === '\\') {
        escapeNext = true;
      } else if (ch === '"') {
        inString = false;
        lastSignificantChar = '"';
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < len && /\s/.test(jsonText[j])) j++;
      const followedByClose = j < len && (jsonText[j] === '}' || jsonText[j] === ']');
      const precededByValue =
        lastSignificantChar !== '' &&
        lastSignificantChar !== '{' &&
        lastSignificantChar !== '[' &&
        lastSignificantChar !== ',';
      if (followedByClose && precededByValue) {
        // Omit single trailing comma; keep lastSignificantChar unchanged.
        continue;
      }
    }

    out += ch;
    if (!/\s/.test(ch)) {
      lastSignificantChar = ch;
    }
  }

  return out;
}

/**
 * Strict-first JSON object parser with bounded trailing-comma fallback.
 * Valid JSON is never rewritten.
 */
export function parseJsonObjectLenient(raw: string): {
  parsed: Record<string, unknown> | null;
  error: string | null;
  repairedTrailingComma: boolean;
} {
  try {
    const strictValue: unknown = JSON.parse(raw);
    if (isPlainObject(strictValue)) {
      return { parsed: strictValue, error: null, repairedTrailingComma: false };
    }
    return { parsed: null, error: 'Expected JSON object', repairedTrailingComma: false };
  } catch (err) {
    const originalError = err instanceof Error ? err.message : String(err);
    const repaired = stripTrailingCommasOutsideStrings(raw);
    if (repaired !== raw) {
      try {
        const repairedValue: unknown = JSON.parse(repaired);
        if (isPlainObject(repairedValue)) {
          return { parsed: repairedValue, error: null, repairedTrailingComma: true };
        }
        return { parsed: null, error: 'Expected JSON object', repairedTrailingComma: false };
      } catch {
        // Fall through and report original error
      }
    }
    return { parsed: null, error: originalError, repairedTrailingComma: false };
  }
}

/**
 * Scan text into top-level `{...}` JSON object records.
 * String-aware and multi-line safe; preserves exact raw slices, trailing unclosed
 * fragments, and unexpected non-whitespace text metadata.
 */
export function readJsonObjectRecords(text: string): JsonRecordReadResult {
  const records: JsonRecordEntry[] = [];
  let trailingFragment: string | null = null;
  let hasUnexpectedText = false;
  let leadingText = '';
  let seenFirstObject = false;

  let i = 0;
  const len = text.length;

  while (i < len) {
    while (i < len && /\s/.test(text[i])) i++;
    if (i >= len) break;

    if (text[i] !== '{') {
      hasUnexpectedText = true;
      const textStart = i;
      while (i < len && text[i] !== '{') i++;
      if (!seenFirstObject) {
        leadingText = text.slice(textStart, i).trim();
      }
      continue;
    }

    seenFirstObject = true;
    const start = i;
    let depth = 0;
    let inString = false;
    let escapeNext = false;
    let end = -1;

    for (let j = i; j < len; j++) {
      const ch = text[j];
      if (inString) {
        if (escapeNext) {
          escapeNext = false;
        } else if (ch === '\\') {
          escapeNext = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          end = j + 1;
          break;
        }
      }
    }

    if (end === -1) {
      trailingFragment = text.slice(start);
      break;
    }

    const raw = text.slice(start, end);
    const { parsed, error, repairedTrailingComma } = parseJsonObjectLenient(raw);
    records.push({ raw, start, end, parsed, error, repairedTrailingComma });
    i = end;
  }

  return {
    records,
    trailingFragment,
    hasUnexpectedText,
    leadingText,
  };
}