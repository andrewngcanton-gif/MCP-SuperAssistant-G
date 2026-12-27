// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Pure, DOM-free Gemini protocol drift classifier.
 *
 * Static ordered DRIFT_RECOGNIZERS registry:
 * 1. inlineCall        - bare {tool/name, args/...}, 3-key bare with id/call_id,
 *                        typed tool_call, and inline function_call with args payload
 * 2. pseudoJsonl       - type: "function_call" + parameter/description/function_call_end
 * 3. malformedProtocol - function_call_start block with unexpected text, swallowed end,
 *                        or structurally corrupted records after limited backslash repair
 */

import { readJsonObjectRecords, type JsonRecordEntry } from '../parser/jsonRecordReader';
import { parseProtocolRecord, stripProtocolBlockWrappers } from '../parser/protocolText';

export type DriftKind = 'inline_call' | 'pseudo_jsonl' | 'malformed_protocol';

export interface GeminiShorthandCall {
  tool: string;
  args: Record<string, unknown>;
  kind: 'bare' | 'tool_call' | 'function_call';
  id?: string | number;
  /** Only used when kind === 'function_call': true if followed by parameter / description / function_call_end */
  hasProtocolFollowUp?: boolean;
  /** True when emitted as inline call with type: "function_call" and an inline payload object */
  isInlineFunctionCall?: boolean;
}

export interface DriftClassification {
  driftKind: DriftKind;
  calls: GeminiShorthandCall[];
  reason?: string;
}

const TOOL_ARGS_KEYS = ['args', 'arguments', 'params', 'parameters'] as const;
const NAME_TWO_KEY_ARGS_KEYS = ['args', 'arguments'] as const;
const NAMESPACE_SEPARATORS = ['.', ':', '/', '__'] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

const isValidDriftId = (id: unknown): id is string | number =>
  (typeof id === 'string' && id.trim().length > 0) || (typeof id === 'number' && Number.isFinite(id));

const normalizeDriftId = (id: string | number): string | number => (typeof id === 'string' ? id.trim() : id);

/**
 * Cheap pre-filter for shorthand / inline / pseudo-JSONL drift blocks.
 * Excludes standard `function_call_start` blocks (handled by mightBeGeminiDriftText).
 */
export const mightBeGeminiShorthandText = (text: string): boolean => {
  if (text.includes('"function_call_start"')) return false;
  if (text.includes('"tool"')) {
    if (text.includes('"type"') && text.includes('"function_call"')) return true;
    return TOOL_ARGS_KEYS.some(k => text.includes(`"${k}"`));
  }
  if (text.includes('"name"')) {
    if (text.includes('"type"')) {
      if (text.includes('"function_call"')) return true;
      return TOOL_ARGS_KEYS.some(k => text.includes(`"${k}"`));
    }
    if (text.includes('"id"') || text.includes('"call_id"')) {
      return TOOL_ARGS_KEYS.some(k => text.includes(`"${k}"`));
    }
    return NAME_TWO_KEY_ARGS_KEYS.some(k => text.includes(`"${k}"`));
  }
  return false;
};

/**
 * Unified pre-filter covering both shorthand/pseudo-JSONL drift and malformed protocol blocks.
 */
export const mightBeGeminiDriftText = (text: string): boolean =>
  mightBeGeminiShorthandText(text) || text.includes('"function_call_start"');

/**
 * Parse a single inline drift record.
 *
 * Unified parameter-key rule with exactly one exception:
 * - Unique exception: 2-key bare object using `name` (no `type`, no `id`/`call_id`)
 *   allows ONLY `args` | `arguments` (blocks `{name, parameters}` JSON Schema).
 * - All other allowed forms (bare `tool`, bare `name` with valid `id`/`call_id`,
 *   typed `tool_call`, inline `function_call`): allow `args` | `arguments` | `params` | `parameters`.
 * - `tool`/`name`, `id`/`call_id`, and parameter keys are mutually exclusive; unknown keys rejected.
 */
const parseSingleInlineRecord = (parsed: unknown): GeminiShorthandCall | null => {
  if (!isPlainObject(parsed)) return null;
  const keys = Object.keys(parsed);

  const hasTool = keys.includes('tool');
  const hasName = keys.includes('name');
  if (hasTool === hasName) return null;
  const toolKey = hasTool ? 'tool' : 'name';
  const rawTool = parsed[toolKey];
  if (typeof rawTool !== 'string' || rawTool.trim().length === 0) return null;

  const hasType = keys.includes('type');
  let recordType: 'tool_call' | 'function_call' | null = null;
  if (hasType) {
    if (parsed.type !== 'tool_call' && parsed.type !== 'function_call') return null;
    recordType = parsed.type;
  }

  const hasId = keys.includes('id');
  const hasCallId = keys.includes('call_id');
  if (hasId && hasCallId) return null;
  const idKey = hasId ? 'id' : hasCallId ? 'call_id' : null;
  let id: string | number | undefined;
  if (idKey) {
    if (!isValidDriftId(parsed[idKey])) return null;
    id = normalizeDriftId(parsed[idKey] as string | number);
  }

  const isBareTwoKeyName = !hasType && !idKey && toolKey === 'name';
  const allowedArgsKeys = isBareTwoKeyName ? NAME_TWO_KEY_ARGS_KEYS : TOOL_ARGS_KEYS;
  const matchedArgsKeys = TOOL_ARGS_KEYS.filter(k => keys.includes(k));
  if (matchedArgsKeys.length !== 1) return null;
  const argsKey = matchedArgsKeys[0];
  if (!(allowedArgsKeys as readonly string[]).includes(argsKey)) return null;

  const argsVal = parsed[argsKey];
  if (!isPlainObject(argsVal)) return null;

  const expectedKeyCount = (hasType ? 1 : 0) + 1 + 1 + (idKey ? 1 : 0);
  if (keys.length !== expectedKeyCount) return null;

  if (recordType === 'tool_call') {
    return {
      tool: rawTool.trim(),
      args: argsVal,
      kind: 'tool_call',
      ...(id !== undefined ? { id } : {}),
    };
  }

  if (recordType === 'function_call') {
    return {
      tool: rawTool.trim(),
      args: argsVal,
      kind: 'function_call',
      isInlineFunctionCall: true,
      ...(id !== undefined ? { id } : {}),
    };
  }

  return {
    tool: rawTool.trim(),
    args: argsVal,
    kind: 'bare',
    ...(id !== undefined ? { id } : {}),
  };
};

/**
 * Recognizer 1: Inline call objects (single or multi-record JSONL).
 */
const recognizeInlineCall = (text: string): DriftClassification | null => {
  const read = readJsonObjectRecords(text);
  if (
    read.records.length === 0 ||
    read.hasUnexpectedText ||
    read.trailingFragment !== null ||
    read.records.some(r => !r.parsed || r.error !== null)
  ) {
    return null;
  }

  const calls: GeminiShorthandCall[] = [];
  for (const entry of read.records) {
    const call = parseSingleInlineRecord(entry.parsed);
    if (!call) return null;
    calls.push(call);
  }

  return calls.length >= 1 ? { driftKind: 'inline_call', calls } : null;
};

/**
 * Recognizer 2: Pseudo-JSONL drift blocks using `type: "function_call"` +
 * `parameter`/`description`/`function_call_end`.
 */
const parsePseudoJsonlRecords = (records: readonly JsonRecordEntry[]): GeminiShorthandCall[] | null => {
  if (records.length === 0) return null;
  if (records.some(r => r.parsed?.type === 'function_call_start')) return null;
  if (records[0].parsed?.type !== 'function_call') return null;

  const calls: GeminiShorthandCall[] = [];
  let current: GeminiShorthandCall | null = null;

  for (const entry of records) {
    const rec = entry.parsed;
    if (!rec) return null;
    const keys = Object.keys(rec);
    const type = rec.type;

    if (type === 'function_call') {
      const hasName = keys.includes('name');
      const hasTool = keys.includes('tool');
      if (hasName === hasTool) return null;
      const toolKey = hasName ? 'name' : 'tool';
      const rawTool = rec[toolKey];
      if (typeof rawTool !== 'string' || rawTool.trim().length === 0) return null;

      const hasCallId = keys.includes('call_id');
      const hasId = keys.includes('id');
      if (hasCallId && hasId) return null;
      const idKey = hasCallId ? 'call_id' : hasId ? 'id' : null;
      let id: string | number | undefined;
      if (idKey) {
        if (!isValidDriftId(rec[idKey])) return null;
        id = normalizeDriftId(rec[idKey] as string | number);
      }

      const expectedKeyCount = 2 + (idKey ? 1 : 0);
      if (keys.length !== expectedKeyCount) return null;

      current = {
        tool: rawTool.trim(),
        args: {},
        kind: 'function_call',
        hasProtocolFollowUp: false,
        ...(id !== undefined ? { id } : {}),
      };
      calls.push(current);
      continue;
    }

    if (!current) return null;

    if (type === 'description') {
      if (typeof rec.text !== 'string') return null;
      const hasCallId = keys.includes('call_id');
      if (hasCallId && !isValidDriftId(rec.call_id)) return null;
      if (keys.length !== (hasCallId ? 3 : 2)) return null;
      current.hasProtocolFollowUp = true;
      continue;
    }

    if (type === 'parameter') {
      if (typeof rec.key !== 'string' || rec.key.trim().length === 0) return null;
      if (!Object.prototype.hasOwnProperty.call(rec, 'value')) return null;
      const hasCallId = keys.includes('call_id');
      if (hasCallId && !isValidDriftId(rec.call_id)) return null;
      if (keys.length !== (hasCallId ? 4 : 3)) return null;
      current.args[rec.key] = rec.value;
      current.hasProtocolFollowUp = true;
      continue;
    }

    if (type === 'function_call_end') {
      const hasCallId = keys.includes('call_id');
      if (hasCallId && !isValidDriftId(rec.call_id)) return null;
      if (keys.length !== (hasCallId ? 2 : 1)) return null;
      current.hasProtocolFollowUp = true;
      current = null;
      continue;
    }

    return null;
  }

  return calls.length >= 1 ? calls : null;
};

const recognizePseudoJsonl = (text: string): DriftClassification | null => {
  const read = readJsonObjectRecords(text);
  if (
    read.records.length === 0 ||
    read.hasUnexpectedText ||
    read.trailingFragment !== null ||
    read.records.some(r => !r.parsed || r.error !== null)
  ) {
    return null;
  }
  const calls = parsePseudoJsonlRecords(read.records);
  return calls ? { driftKind: 'pseudo_jsonl', calls } : null;
};

/**
 * Recognizer 3: Malformed standard JSONL protocol block (`function_call_start`)
 * that failed execution due to unexpected text, swallowed `function_call_end`,
 * or structurally corrupted records (even after limited backslash escape repair).
 */
const recognizeMalformedProtocol = (text: string): DriftClassification | null => {
  if (!text.includes('"function_call_start"')) return null;

  const stripped = stripProtocolBlockWrappers(text);
  if (!stripped || stripped.startsWith('[')) return null;

  const read = readJsonObjectRecords(stripped);
  // Reject JS/TS statements, arrays, or prose before the first `{`
  if (read.leadingText.length > 0) return null;
  if (read.records.length === 0) return null;

  const first = parseProtocolRecord(read.records[0]).parsed;
  if (!first || first.type !== 'function_call_start') return null;
  if (typeof first.name !== 'string' || first.name.trim().length === 0) return null;

  const calls: GeminiShorthandCall[] = [];
  let startCount = 0;
  let endCount = 0;
  let hasInvalidRecord = false;

  for (const record of read.records) {
    const { parsed } = parseProtocolRecord(record);
    if (!parsed || typeof parsed.type !== 'string') {
      hasInvalidRecord = true;
      continue;
    }
    if (parsed.type === 'function_call_start') {
      startCount++;
      if (typeof parsed.name !== 'string' || parsed.name.trim().length === 0) {
        hasInvalidRecord = true;
        continue;
      }
      const id = isValidDriftId(parsed.call_id) ? normalizeDriftId(parsed.call_id) : undefined;
      calls.push({
        tool: parsed.name.trim(),
        args: {},
        kind: 'function_call',
        hasProtocolFollowUp: true,
        ...(id !== undefined ? { id } : {}),
      });
    } else if (parsed.type === 'function_call_end') {
      endCount++;
    } else if (parsed.type !== 'parameter' && parsed.type !== 'description') {
      hasInvalidRecord = true;
    }
  }

  if (calls.length === 0) return null;

  const hasSwallowedEnd = read.trailingFragment !== null || endCount < startCount;
  const isMalformed = read.hasUnexpectedText || hasInvalidRecord || hasSwallowedEnd;
  if (!isMalformed) return null;

  const reason = read.hasUnexpectedText
    ? 'unexpected_text'
    : hasInvalidRecord
      ? 'corrupted_record'
      : 'missing_end';

  return {
    driftKind: 'malformed_protocol',
    calls,
    reason,
  };
};

export type DriftRecognizer = (text: string) => DriftClassification | null;

/**
 * Static ordered recognizer registry. Future drift formats only need a new pure
 * recognizer appended here.
 */
export const DRIFT_RECOGNIZERS: readonly DriftRecognizer[] = [
  recognizeInlineCall,
  recognizePseudoJsonl,
  recognizeMalformedProtocol,
];

export const classifyGeminiDrift = (text: string): DriftClassification | null => {
  if (!text || !text.includes('{')) return null;
  for (const recognize of DRIFT_RECOGNIZERS) {
    const result = recognize(text);
    if (result) return result;
  }
  return null;
};

/**
 * Backward-compatible shorthand / inline / pseudo-JSONL block parser.
 * Excludes `malformed_protocol` (use `classifyGeminiDrift` for full classification).
 */
export const parseGeminiShorthandBlock = (text: string): GeminiShorthandCall[] | null => {
  const inline = recognizeInlineCall(text);
  if (inline) return inline.calls;
  const pseudo = recognizePseudoJsonl(text);
  if (pseudo) return pseudo.calls;
  return null;
};

export const parseGeminiShorthand = (text: string): { tool: string; args: Record<string, unknown> } | null => {
  const calls = parseGeminiShorthandBlock(text);
  if (!calls || calls.length !== 1 || calls[0].kind !== 'bare') return null;
  return { tool: calls[0].tool, args: calls[0].args };
};

export type DriftToolMatch =
  | { matchedTool: string; isEnabled: boolean }
  | { matchedTool: null; isEnabled: true; matchKind: 'namespace-recovery' };

export interface ResolveDriftToolMatchOptions {
  catalogReady?: boolean;
}

const ALLOWED_NAMESPACE_SEGMENT_RE = /^[\p{L}\p{N}_-]+$/u;

/**
 * Tokenize a tool name left-to-right across the four namespace separators (`.`, `:`, `/`, `__`,
 * treating `__` as an atomic separator and single `_` as an ordinary segment character).
 * Returns the full namespace prefix including its final separator (e.g. `webcodex.`, `a.b.`,
 * `mcp:srv/`, `mcp__srv__`), or null if un-namespaced, containing whitespace, empty segments,
 * or disallowed characters.
 */
const extractNamespacePrefix = (toolName: string): string | null => {
  if (!toolName || /\s/.test(toolName)) return null;

  let segStart = 0;
  let lastSepEnd = -1;
  let i = 0;

  while (i < toolName.length) {
    let sepLen = 0;
    if (toolName.startsWith('__', i)) {
      sepLen = 2;
    } else if (toolName[i] === '.' || toolName[i] === ':' || toolName[i] === '/') {
      sepLen = 1;
    }

    if (sepLen > 0) {
      const seg = toolName.slice(segStart, i);
      if (!seg || !ALLOWED_NAMESPACE_SEGMENT_RE.test(seg)) return null;
      i += sepLen;
      lastSepEnd = i;
      segStart = i;
      continue;
    }

    i++;
  }

  if (lastSepEnd === -1) return null;
  const leaf = toolName.slice(segStart);
  if (!leaf || !ALLOWED_NAMESPACE_SEGMENT_RE.test(leaf)) return null;

  return toolName.slice(0, lastSepEnd);
};

/**
 * Resolve a drift call's tool name against advertised & enabled tools.
 * 1. Exact match always wins (preserving disabled-tool blocking).
 * 2. Namespace-boundary suffix inference is allowed for explicit `tool_call`,
 *    inline `function_call`, and `pseudo_jsonl`/`malformed_protocol` `function_call`
 *    with protocol follow-up, requiring a unique enabled match.
 * 3. Connected-enabled namespace recovery fallback (requires `options.catalogReady === true`
 *    and an enabled advertised tool sharing the exact full namespace prefix) returns
 *    `{ matchedTool: null, isEnabled: true, matchKind: 'namespace-recovery' }` so drifted
 *    calls with hallucinated tool names can trigger instruction-only recovery without ever
 *    pretending the fabricated name is a real tool.
 */
export const resolveDriftToolMatch = (
  call: Pick<GeminiShorthandCall, 'tool' | 'kind' | 'hasProtocolFollowUp' | 'isInlineFunctionCall'>,
  advertised: readonly string[],
  enabled: readonly string[],
  options?: ResolveDriftToolMatchOptions,
): DriftToolMatch | null => {
  if (advertised.includes(call.tool) || enabled.includes(call.tool)) {
    return { matchedTool: call.tool, isEnabled: enabled.includes(call.tool) };
  }

  const allowBareInference =
    call.kind === 'tool_call' ||
    (call.kind === 'function_call' && (call.isInlineFunctionCall === true || call.hasProtocolFollowUp === true));
  if (allowBareInference && !NAMESPACE_SEPARATORS.some(sep => call.tool.includes(sep))) {
    const matches = enabled.filter(fullName =>
      NAMESPACE_SEPARATORS.some(sep => fullName.endsWith(`${sep}${call.tool}`)),
    );
    if (matches.length === 1) {
      return { matchedTool: matches[0], isEnabled: true };
    }
  }

  const allowNamespaceRecovery =
    options?.catalogReady === true &&
    (call.kind !== 'function_call' || call.isInlineFunctionCall === true || call.hasProtocolFollowUp === true);
  if (!allowNamespaceRecovery) return null;

  const requestedNamespace = extractNamespacePrefix(call.tool);
  if (!requestedNamespace) return null;

  const advertisedSet = new Set(advertised);
  const hasEnabledToolInNamespace = enabled.some(
    fullName => advertisedSet.has(fullName) && extractNamespacePrefix(fullName) === requestedNamespace,
  );
  if (!hasEnabledToolInNamespace) return null;

  return { matchedTool: null, isEnabled: true, matchKind: 'namespace-recovery' };
};
