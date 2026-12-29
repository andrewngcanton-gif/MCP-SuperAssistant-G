// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Pure, DOM-free protocol text utilities shared by parser and drift classifier.
 *
 * Responsibilities:
 * 1. Bounded protocol block wrapper stripping (language tags, localized copy prefixes,
 *    standard closing fences, and Case 3 standalone trailing fence with narrow Unicode
 *    suffix validated against a complete protocol prefix ending in function_call_end).
 * 2. Limited non-standard backslash escape repair inside double-quoted JSON strings
 *    for complete `parameter` records (e.g. \s, \d, \. in regexes), without patching
 *    quotes, brackets, or structural corruption.
 */

import {
  parseJsonObjectLenient,
  readJsonObjectRecords,
  type JsonRecordEntry,
} from './jsonRecordReader';

/**
 * Strip language tags and prefixes from a line.
 * Handles markdown opening fences, language identifiers, and copy button labels.
 */
export const stripLanguageTags = (line: string): string => {
  const trimmed = line.trim();

  // First, strip markdown code fence markers (```)
  let cleaned = trimmed.replace(
    /^```\s*(javascript|typescript|markdown|csharp|kotlin|python|jsonl|bash|rust|java|scala|swift|shell|json|text|perl|yaml|toml|html|ruby|cpp|php|lua|css|sql|yml|ini|xml|ts|js|py|sh|md|cs|go|rb|c|r)?\s*/i,
    '',
  );

  // Then strip language tags with optional "copy" or "copy code" suffix
  // Order matters: longer language names must come first (e.g., jsonl before json)
  cleaned = cleaned.replace(
    /^(javascript|typescript|markdown|csharp|kotlin|python|jsonl|bash|rust|java|scala|swift|shell|json|text|perl|yaml|toml|html|ruby|cpp|php|lua|css|sql|yml|ini|xml|ts|js|py|sh|md|cs|go|rb|c|r)(\s*copy(\s*code)?)?\s*/i,
    '',
  );

  // Strip standalone "copy" or "copy code" buttons that might remain
  cleaned = cleaned.replace(/^[cC]opy(\s+code)?\s*/i, '');

  return cleaned;
};

export const stripLocalizedPartialPrefix = (line: string): string => {
  let cleaned = stripLanguageTags(line.trim());
  if (cleaned && !cleaned.startsWith('{')) {
    const braceIdx = cleaned.indexOf('{');
    if (braceIdx > 0) {
      const prefix = cleaned.slice(0, braceIdx).trim();
      if (prefix.length <= 24 && !/[;=()\[\]"',`]/.test(prefix)) {
        cleaned = cleaned.slice(braceIdx);
      }
    }
  }
  return cleaned;
};

const VALID_JSON_SINGLE_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const HEX4_RE = /^[0-9a-fA-F]{4}$/;

/**
 * Repair only bounded non-standard escapes inside double-quoted JSON strings:
 * 1. Non-standard backslash escapes (e.g. `\s` -> `\\s`, `\d` -> `\\d`, `\.` -> `\\.`).
 * 2. Literal LF (`\n`), CR (`\r`), and TAB (`\t`) control characters emitted inside strings.
 * Preserves CRLF as `\r\n`, rejects all other `0x00-0x1F` control characters, and never
 * modifies quotes, braces, brackets, commas, or unclosed/truncated structures.
 */
export const repairInvalidBackslashEscapesInJsonStrings = (raw: string): string => {
  let out = '';
  let inString = false;
  let changed = false;
  const len = raw.length;

  for (let i = 0; i < len; i++) {
    const ch = raw[i];

    if (!inString) {
      out += ch;
      if (ch === '"') {
        inString = true;
      }
      continue;
    }

    if (ch === '"') {
      inString = false;
      out += ch;
      continue;
    }

    if (ch === '\n') {
      out += '\\n';
      changed = true;
      continue;
    }
    if (ch === '\r') {
      out += '\\r';
      changed = true;
      continue;
    }
    if (ch === '\t') {
      out += '\\t';
      changed = true;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= len) {
        out += ch;
        continue;
      }
      const next = raw[i + 1];
      if (VALID_JSON_SINGLE_ESCAPES.has(next)) {
        out += '\\' + next;
        i++;
        continue;
      }
      if (next === 'u' && i + 5 < len && HEX4_RE.test(raw.slice(i + 2, i + 6))) {
        out += raw.slice(i, i + 6);
        i += 5;
        continue;
      }
      if (next === '\n' || next === '\r' || next === '\t') {
        // Preserve the literal backslash and let the next iteration escape the literal control char.
        out += '\\\\';
        changed = true;
        continue;
      }
      // Non-standard escape inside a JSON string (e.g. \s, \d, \w, \., \'): escape the backslash.
      out += '\\\\' + next;
      changed = true;
      i++;
      continue;
    }

    out += ch;
  }

  return changed ? out : raw;
};

const PARAMETER_TYPE_HINT_RE = /"type"\s*:\s*"parameter"/;

/**
 * Parse a complete protocol record from a Layer 1 JsonRecordEntry.
 * Strict/trailing-comma parsed records are returned as-is.
 * Only on failure for a `parameter` record does this attempt limited non-standard
 * backslash escape repair inside strings followed by a full JSON.parse.
 */
export const parseProtocolRecord = (
  entry: JsonRecordEntry,
): { parsed: Record<string, unknown> | null; repairedBackslash: boolean } => {
  if (entry.parsed !== null) {
    return { parsed: entry.parsed, repairedBackslash: false };
  }
  if (!PARAMETER_TYPE_HINT_RE.test(entry.raw)) {
    return { parsed: null, repairedBackslash: false };
  }
  const repaired = repairInvalidBackslashEscapesInJsonStrings(entry.raw);
  if (repaired === entry.raw) {
    return { parsed: null, repairedBackslash: false };
  }
  const { parsed } = parseJsonObjectLenient(repaired);
  if (
    parsed &&
    parsed.type === 'parameter' &&
    typeof parsed.key === 'string' &&
    parsed.key.length > 0 &&
    Object.prototype.hasOwnProperty.call(parsed, 'value')
  ) {
    return { parsed, repairedBackslash: true };
  }
  return { parsed: null, repairedBackslash: false };
};

/**
 * Case 3 candidate trailing fence (standalone last line or glued inline after `}`):
 * 3+ backticks followed by a bounded narrow Unicode suffix (letters, marks, digits,
 * non-code punctuation/symbols, and whitespace), explicitly rejecting code syntax
 * (quotes, brackets, braces, semicolons, operators, and extra backticks).
 */
const TRAILING_FENCE_LINE_RE = /^[ \t]*`{3,}[ \t]*([\p{L}\p{M}\p{N}\p{P}\p{S}\s]{1,32})$/u;
const TRAILING_FENCE_INLINE_RE = /\}[ \t]*`{3,}[ \t]*([\p{L}\p{M}\p{N}\p{P}\p{S}\s]{1,32})$/u;
const DISALLOWED_TRAILING_FENCE_CHAR_RE = /[;"'`()\[\]{}<>=\\/*+&|:$#@%^]/;

const isAllowedTrailingFenceSuffix = (suffix: string): boolean => {
  const trimmed = suffix.trim();
  return trimmed.length > 0 && trimmed.length <= 24 && !DISALLOWED_TRAILING_FENCE_CHAR_RE.test(trimmed);
};

const isCompleteProtocolPrefix = (candidatePrefix: string): boolean => {
  if (!candidatePrefix) return false;
  const read = readJsonObjectRecords(candidatePrefix);
  if (read.hasUnexpectedText || read.trailingFragment !== null || read.records.length < 2) {
    return false;
  }
  let startCount = 0;
  let endCount = 0;
  let lastType: unknown = null;
  for (const record of read.records) {
    const { parsed } = parseProtocolRecord(record);
    if (!parsed || typeof parsed.type !== 'string') {
      return false;
    }
    if (parsed.type === 'function_call_start') {
      startCount++;
    } else if (parsed.type === 'function_call_end') {
      endCount++;
    } else if (parsed.type !== 'parameter' && parsed.type !== 'description') {
      return false;
    }
    lastType = parsed.type;
  }
  return startCount > 0 && endCount === startCount && lastType === 'function_call_end';
};

/**
 * Strip only bounded protocol block wrappers:
 * - leading known language tag / Markdown opening fence / short localized copy prefix
 * - trailing optional Markdown closing fence (```)
 * - Case 3 standalone or inline trailing fence with narrow Unicode suffix, ONLY when the
 *   preceding prefix is a completely valid protocol block ending with function_call_end.
 * Leaves code statements, JS/TS wrappers, JSON arrays, and prose intact so
 * readJsonObjectRecords reports hasUnexpectedText = true.
 */
export const stripProtocolBlockWrappers = (raw: string): string => {
  let cleaned = stripLocalizedPartialPrefix(raw.trim());

  if (/\s*`{3,}\s*$/.test(cleaned)) {
    return cleaned.replace(/\s*`{3,}\s*$/, '').trim();
  }

  const lastNewline = cleaned.lastIndexOf('\n');
  if (lastNewline !== -1) {
    const lastLine = cleaned.slice(lastNewline + 1);
    const match = TRAILING_FENCE_LINE_RE.exec(lastLine);
    if (match && isAllowedTrailingFenceSuffix(match[1])) {
      const candidatePrefix = cleaned.slice(0, lastNewline).trim();
      if (isCompleteProtocolPrefix(candidatePrefix)) {
        return candidatePrefix;
      }
    }
  }

  const inlineMatch = TRAILING_FENCE_INLINE_RE.exec(cleaned);
  if (inlineMatch && isAllowedTrailingFenceSuffix(inlineMatch[1])) {
    const candidatePrefix = cleaned.slice(0, inlineMatch.index + 1).trim();
    if (isCompleteProtocolPrefix(candidatePrefix)) {
      return candidatePrefix;
    }
  }

  return cleaned;
};
