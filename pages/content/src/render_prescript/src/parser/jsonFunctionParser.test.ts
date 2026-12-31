// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test pages/content/src/render_prescript/src/parser/jsonFunctionParser.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

(globalThis as any).window ??= { location: { href: 'https://gemini.google.com/app' } };
(globalThis as any).chrome ??= undefined;

const loadParser = () => import('./jsonFunctionParser');

test('unescapePartialJsonString decodes standard JSON escapes while preserving non-JSON regex escapes', async () => {
  const { unescapePartialJsonString } = await loadParser();
  const raw = 'const lines = text.split(/\\\\r?\\\\n/);\\nconst re = /\\s+\\d+\\./;\\tconst q = "a\\"b\\\\c\\u003c";';
  const out = unescapePartialJsonString(raw);
  assert.equal(out, 'const lines = text.split(/\\r?\\n/);\nconst re = /\\s+\\d+\\./;\tconst q = "a"b\\c<";');
  assert.ok(out.includes('/\\r?\\n/'), 'literal \\r?\\n must not turn into backslash + newline');
  assert.ok(out.includes('/\\s+\\d+\\./'), 'regex escapes \\s, \\d, \\. must keep their backslashes');
});

test('extractJSONParameters preserves regex escapes when valid JSONL parses normally', async () => {
  const { extractJSONParameters } = await loadParser();
  const content = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "node -e \\"text.split(/\\\\r?\\\\n/)\\""}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');
  const params = extractJSONParameters(content);
  assert.equal(params.command, 'node -e "text.split(/\\r?\\n/)"');
});

test('extractJSONParameters fallback preserves \\r?\\n and \\s+ when unescaped regex causes JSON.parse to fail', async () => {
  const { extractJSONParameters } = await loadParser();
  const content = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 2}',
    '{"type": "parameter", "key": "command", "value": "const lines = s.split(/\\\\r?\\\\n/);\\nconst m = s.match(/\\s+\\d+/);"}',
    '{"type": "function_call_end", "call_id": 2}',
  ].join('\n');
  const params = extractJSONParameters(content);
  assert.ok(params.command.includes('/\\r?\\n/'), `expected literal /\\r?\\n/, got: ${params.command}`);
  assert.ok(params.command.includes('\nconst m = s.match(/\\s+\\d+/);'));
});

test('extractJSONParameters handles partial/streaming parameter values without closing quote', async () => {
  const { extractJSONParameters } = await loadParser();
  const content = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 3}',
    '{"type": "parameter", "key": "command", "value": "node <<\'EOF\'\\nconst re = /\\\\r?\\\\n/;',
  ].join('\n');
  const params = extractJSONParameters(content);
  assert.equal(params.command, "node <<'EOF'\nconst re = /\\r?\\n/;");
});

const fakeBlock = (
  text: string,
  opts: {
    id?: string;
    attrs?: Record<string, string>;
    inFunctionBlock?: boolean;
    codeText?: string | null;
  } = {},
): HTMLElement => {
  const attrs = opts.attrs ?? {};
  return {
    id: opts.id ?? '',
    textContent: text,
    tagName: 'PRE',
    className: '',
    parentElement: null,
    closest: (selector: string) => (opts.inFunctionBlock && selector === '.function-block' ? ({} as Element) : null),
    hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
    getAttribute: (name: string) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    querySelector: (selector: string) =>
      opts.codeText != null && selector.startsWith('code') ? ({ textContent: opts.codeText } as Element) : null,
  } as unknown as HTMLElement;
};

test('containsJSONFunctionCalls confirms standard MCP streaming JSONL and complete 3-line block', async () => {
  const { containsJSONFunctionCalls } = await loadParser();

  const partial = containsJSONFunctionCalls(
    fakeBlock('{"type": "function_call_start", "name": "webcodex.run_shell"'),
  );
  assert.equal(partial.detectionStatus, 'confirmed_mcp');
  assert.equal(partial.hasFunctionCalls, true);
  assert.equal(partial.isComplete, false);

  const complete = containsJSONFunctionCalls(
    fakeBlock(
      [
        '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
        '{"type": "parameter", "key": "command", "value": "echo hi"}',
        '{"type": "function_call_end", "call_id": 1}',
      ].join('\n'),
    ),
  );
  assert.equal(complete.detectionStatus, 'confirmed_mcp');
  assert.equal(complete.hasFunctionCalls, true);
  assert.equal(complete.isComplete, true);
});

test('containsJSONFunctionCalls distinguishes pending prefixes, empty text, ordinary JSON, and tool_call drift', async () => {
  const { containsJSONFunctionCalls } = await loadParser();

  for (const empty of ['', '   \n\t  ']) {
    const info = containsJSONFunctionCalls(fakeBlock(empty));
    assert.equal(info.detectionStatus, 'pending', `expected pending for ${JSON.stringify(empty)}`);
    assert.equal(info.hasFunctionCalls, false);
  }

  for (const prefix of [
    '{',
    '{"',
    '{"type"',
    '{"type":',
    '{"type": "',
    '{"type": "function_ca',
    '{"type": "function_call_st',
  ]) {
    const info = containsJSONFunctionCalls(fakeBlock(prefix));
    assert.equal(info.detectionStatus, 'pending', `expected pending for ${JSON.stringify(prefix)}`);
    assert.equal(info.hasFunctionCalls, false);
  }

  for (const nonMcp of [
    '{"type": "event", "msg": "hi"',
    '{"type": "event"}',
    '{"type": "status", "ok":',
    '{"type": "tool_call", "id": "1", "tool": "webcodex.run_shell"',
    [
      '{"type": "tool_call", "id": "1", "tool": "webcodex.run_shell", "args": {"project": "~p1", "command": "echo 1"}}',
      '{"type": "tool_call", "id": "2", "tool": "webcodex.run_shell", "args": {"project": "~p1", "command": "echo 2"}}',
    ].join('\n'),
    'const x = 1;',
  ]) {
    const info = containsJSONFunctionCalls(fakeBlock(nonMcp));
    assert.equal(info.detectionStatus, 'not_mcp', `expected not_mcp for ${JSON.stringify(nonMcp)}`);
    assert.equal(info.hasFunctionCalls, false);
  }
});

test('containsFunctionCalls preserves 3-state detection across JSON and XML paths', async () => {
  const { containsFunctionCalls } = await import('./functionParser');

  assert.equal(containsFunctionCalls(fakeBlock('')).detectionStatus, 'pending');
  assert.equal(containsFunctionCalls(fakeBlock('{"type": "function_ca')).detectionStatus, 'pending');
  assert.equal(containsFunctionCalls(fakeBlock('<function_ca')).detectionStatus, 'pending');
  assert.equal(containsFunctionCalls(fakeBlock('<function_calls><invoke name="foo">')).detectionStatus, 'confirmed_mcp');
  assert.equal(containsFunctionCalls(fakeBlock('{"type": "tool_call", "tool": "a", "args": {}}')).detectionStatus, 'not_mcp');
  assert.equal(containsFunctionCalls(fakeBlock('plain text')).detectionStatus, 'not_mcp');
});

test('containsJSONFunctionCalls guards .function-block, supports Priority 1/3 extraction, localized UI prefixes, and quote pairing', async () => {
  const { containsJSONFunctionCalls } = await loadParser();

  // Re-entrancy guard inside rendered .function-block
  const insideCard = containsJSONFunctionCalls(
    fakeBlock('{"type": "function_call_start", "name": "webcodex.run_shell"}', { inFunctionBlock: true }),
  );
  assert.equal(insideCard.detectionStatus, 'not_mcp');
  assert.equal(insideCard.hasFunctionCalls, false);

  // Priority 1: hidden CodeMirror pre (cm-hidden-pre-* / data-cm-source)
  const cmHidden = containsJSONFunctionCalls(
    fakeBlock('{"type": "function_call_start", "name": "webcodex.run_shell"}', {
      id: 'cm-hidden-pre-1',
      attrs: { 'data-cm-source': 'true' },
    }),
  );
  assert.equal(cmHidden.detectionStatus, 'confirmed_mcp');
  assert.equal(cmHidden.hasFunctionCalls, true);

  // Priority 3: <code> child content inside <pre>
  const codeChild = containsJSONFunctionCalls(
    fakeBlock('wrapper noise', { codeText: '{"type": "function_call_start", "name": "webcodex.run_shell"}' }),
  );
  assert.equal(codeChild.detectionStatus, 'confirmed_mcp');
  assert.equal(codeChild.hasFunctionCalls, true);

  // Localized UI prefix tolerance (e.g. "json复制代码{...}") during streaming
  assert.equal(
    containsJSONFunctionCalls(fakeBlock('json复制代码{"type": "function_call_start", "name": "webcodex.run_shell"')).detectionStatus,
    'confirmed_mcp',
  );
  assert.equal(
    containsJSONFunctionCalls(fakeBlock('json复制代码{"type": "function_ca')).detectionStatus,
    'pending',
  );
  assert.equal(
    containsJSONFunctionCalls(fakeBlock('json复制代码{"type": "event", "ok": true}')).detectionStatus,
    'not_mcp',
  );

  // Quote-paired regex rejects mismatched quotes
  assert.equal(
    containsJSONFunctionCalls(fakeBlock('{"type": \'function_call_start", "name": "webcodex.run_shell"}')).detectionStatus,
    'not_mcp',
  );
});

test('containsFunctionCalls prioritizes confirmed XML over partial JSON pending prefix (#5)', async () => {
  const { containsFunctionCalls } = await import('./functionParser');
  const xmlWithPartialJson = [
    '{"type": "function_ca',
    '<function_calls><invoke name="webcodex.run_shell"><parameter name="command">echo hi</parameter></invoke></function_calls>',
  ].join('\n');
  const info = containsFunctionCalls(fakeBlock(xmlWithPartialJson));
  assert.equal(info.detectionStatus, 'confirmed_mcp');
  assert.equal(info.hasFunctionCalls, true);
  assert.equal(info.isComplete, true);
});

test('containsJSONFunctionCalls only confirms top-level type=function_call_start and ignores nested objects, arrays, and strings', async () => {
  const { containsJSONFunctionCalls } = await loadParser();

  // Must NOT confirm when function_call_start appears only in nested objects, arrays, or strings
  for (const nonTopLevel of [
    '{"payload": {"type": "function_call_start", "name": "webcodex.run_shell"',
    '{"type": "event", "nested": {"type": "function_call_start"',
    '{"text": "{\\"type\\": \\"function_call_start\\"", "more":',
    '{"items": [{"type": "function_call_start"}], "more":',
    '{"payload": {"type": "function_call_start"}, "ok": true',
  ]) {
    const info = containsJSONFunctionCalls(fakeBlock(nonTopLevel));
    assert.equal(info.detectionStatus, 'not_mcp', `expected not_mcp for ${nonTopLevel}`);
    assert.equal(info.hasFunctionCalls, false);
  }

  // Top-level type appearing after another top-level key still confirms / pends properly
  const laterTopLevelConfirmed = containsJSONFunctionCalls(
    fakeBlock('{"call_id": 1, "type": "function_call_start", "name": "webcodex.run_shell"'),
  );
  assert.equal(laterTopLevelConfirmed.detectionStatus, 'confirmed_mcp');
  assert.equal(laterTopLevelConfirmed.hasFunctionCalls, true);

  const laterTopLevelPending = containsJSONFunctionCalls(
    fakeBlock('{"call_id": 1, "type": "function_ca'),
  );
  assert.equal(laterTopLevelPending.detectionStatus, 'pending');
  assert.equal(laterTopLevelPending.hasFunctionCalls, false);
});
test('Issue #16: extractJSONParameters and extractJSONObjects preserve multi-line array parameters with and without trailing commas', async () => {
  const { extractJSONParameters, extractJSONObjects, containsJSONFunctionCalls, splitJSONFunctionSegments } = await loadParser();

  const withTrailingComma = [
    '{"type": "function_call_start", "name": "webcodex.read_files", "call_id": 1}',
    '{"type": "description", "text": "Read core sync files"}',
    '{"type": "parameter", "key": "project", "value": "xxxx"}',
    '{"type": "parameter", "key": "items", "value": [',
    '  {"path": "a.ts", "start_line": 1, "limit": 300},',
    '  {"path": "b.ts", "start_line": 1, "limit": 450},',
    '  {"path": "c.ts", "start_line": 10, "limit": 120},',
    ']}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');

  const paramsTrailing = extractJSONParameters(withTrailingComma);
  assert.equal(paramsTrailing.project, 'xxxx');
  assert.equal(Array.isArray(paramsTrailing.items), true);
  assert.equal(paramsTrailing.items.length, 3);
  assert.deepEqual(paramsTrailing.items[0], { path: 'a.ts', start_line: 1, limit: 300 });
  assert.deepEqual(paramsTrailing.items[2], { path: 'c.ts', start_line: 10, limit: 120 });

  const objects = extractJSONObjects(withTrailingComma);
  assert.equal(objects.length, 5);
  assert.ok(objects.some(o => o.includes('"items"') && o.includes('c.ts')));

  const info = containsJSONFunctionCalls(fakeBlock(withTrailingComma));
  assert.equal(info.detectionStatus, 'confirmed_mcp');
  assert.equal(info.hasFunctionCalls, true);
  assert.equal(info.isComplete, true);
  assert.equal(info.hasParameters, true);

  const segments = splitJSONFunctionSegments(withTrailingComma);
  assert.equal(segments.length, 1);
  assert.deepEqual(extractJSONParameters(segments[0]).items, paramsTrailing.items);

  const withoutTrailingComma = withTrailingComma.replace('"limit": 120},', '"limit": 120}');
  const paramsClean = extractJSONParameters(withoutTrailingComma);
  assert.equal(paramsClean.project, 'xxxx');
  assert.equal(Array.isArray(paramsClean.items), true);
  assert.equal(paramsClean.items.length, 3);
});

test('Issue #16: multi-line nested object parameters, multi-line function_call_start, and string values with braces/commas', async () => {
  const {
    containsJSONFunctionCalls,
    splitJSONFunctionSegments,
    extractJSONFunctionInfo,
    extractJSONParameters,
    isJSONFunctionStreaming,
  } = await loadParser();

  const content = [
    '{',
    '  "type": "function_call_start",',
    '  "name": "webcodex.edit_project_files",',
    '  "call_id": 42,',
    '}',
    '{"type": "parameter", "key": "options", "value": {',
    '  "mode": "patch",',
    '  "snippet": "if (x) { return [1, 2,]; } // ,}"',
    '}}',
    '{"type": "function_call_end", "call_id": 42}',
  ].join('\n');

  const info = containsJSONFunctionCalls(fakeBlock(content));
  assert.equal(info.detectionStatus, 'confirmed_mcp');
  assert.equal(info.isComplete, true);
  assert.equal(isJSONFunctionStreaming(content), false);

  const fnInfo = extractJSONFunctionInfo(content);
  assert.equal(fnInfo.functionName, 'webcodex.edit_project_files');
  assert.equal(fnInfo.callId, '42');

  const segments = splitJSONFunctionSegments(content);
  assert.equal(segments.length, 1);
  const params = extractJSONParameters(segments[0]);
  assert.deepEqual(params.options, {
    mode: 'patch',
    snippet: 'if (x) { return [1, 2,]; } // ,}',
  });
});

test('containsJSONFunctionCalls treats complete type="function_call" drift as not_mcp', async () => {
  const { containsJSONFunctionCalls } = await loadParser();
  const drift = [
    '{"type": "function_call", "call_id": "1", "name": "read_files"}',
    '{"type": "parameter", "key": "project", "value": "~p10"}',
    '{"type": "parameter", "key": "items", "value": [{"path": "a.ts"}]}',
  ].join('\n');
  const info = containsJSONFunctionCalls(fakeBlock(drift));
  assert.equal(info.detectionStatus, 'not_mcp');
  assert.equal(info.hasFunctionCalls, false);

  // Closed string value "function_call" without closing brace is also not_mcp
  const partialClosed = containsJSONFunctionCalls(fakeBlock('{"type": "function_call", "name": "read_files"'));
  assert.equal(partialClosed.detectionStatus, 'not_mcp');
  assert.equal(partialClosed.hasFunctionCalls, false);
});
test('P1 regression: rejects JSON arrays and JS/TS code blocks wrapping function_call_start across Priority 3 and Priority 4', async () => {
  const { containsJSONFunctionCalls, splitJSONFunctionSegments } = await loadParser();

  const wrappedSamples = [
    // 1. Top-level JSON array
    '[{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}, {"type": "function_call_end", "call_id": 1}]',
    // 2. TS single-quoted test array
    "const lines = ['{\"type\": \"function_call_start\", \"name\": \"webcodex.run_shell\", \"call_id\": 1}', '{\"type\": \"parameter\", \"key\": \"command\", \"value\": \"echo hi\"}', '{\"type\": \"function_call_end\", \"call_id\": 1}'];",
    // 3. JS template literal
    'const s = `{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}\n{"type": "function_call_end", "call_id": 1}`;',
    // 4. JS assignment statement
    'const x = {"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1};',
  ];

  for (const sample of wrappedSamples) {
    // Priority 4 (bare <pre>)
    const bareInfo = containsJSONFunctionCalls(fakeBlock(sample));
    assert.equal(bareInfo.detectionStatus, 'not_mcp', `Priority 4 expected not_mcp for ${sample}`);
    assert.equal(bareInfo.hasFunctionCalls, false);
    assert.equal(bareInfo.isComplete, false);

    // Priority 3 (<pre><code>)
    const codeInfo = containsJSONFunctionCalls(fakeBlock('wrapper', { codeText: sample }));
    assert.equal(codeInfo.detectionStatus, 'not_mcp', `Priority 3 expected not_mcp for ${sample}`);
    assert.equal(codeInfo.hasFunctionCalls, false);
    assert.equal(codeInfo.isComplete, false);

    // Segment splitter must return empty
    assert.deepEqual(splitJSONFunctionSegments(sample), [], `expected 0 segments for ${sample}`);
  }
});

test('stripProtocolBlockWrappers accepts valid Markdown jsonl fences and localized copy prefixes', async () => {
  const { containsJSONFunctionCalls, splitJSONFunctionSegments, extractJSONParameters } = await loadParser();

  const fenced = [
    '```jsonl',
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 9}',
    '{"type": "parameter", "key": "command", "value": "echo ok"}',
    '{"type": "function_call_end", "call_id": 9}',
    '```',
  ].join('\n');
  const fencedInfo = containsJSONFunctionCalls(fakeBlock(fenced));
  assert.equal(fencedInfo.detectionStatus, 'confirmed_mcp');
  assert.equal(fencedInfo.hasFunctionCalls, true);
  assert.equal(fencedInfo.isComplete, true);
  const fencedSegs = splitJSONFunctionSegments(fenced);
  assert.equal(fencedSegs.length, 1);
  assert.equal(extractJSONParameters(fencedSegs[0]).command, 'echo ok');

  const localized = [
    'json复制代码{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 10}',
    '{"type": "parameter", "key": "command", "value": "pwd"}',
    '{"type": "function_call_end", "call_id": 10}',
  ].join('\n');
  const locInfo = containsJSONFunctionCalls(fakeBlock(localized));
  assert.equal(locInfo.detectionStatus, 'confirmed_mcp');
  assert.equal(locInfo.isComplete, true);
  const locSegs = splitJSONFunctionSegments(localized);
  assert.equal(locSegs.length, 1);
  assert.equal(extractJSONParameters(locSegs[0]).command, 'pwd');
});

test('Issue #22 / Case 7: backslash escape repair preserves \\s, \\d, \\. inside string and array parameters', async () => {
  const { containsJSONFunctionCalls, analyzeJSONSegment, extractJSONParameters, splitJSONFunctionSegments } =
    await loadParser();

  const arrayRegexCall = [
    '{"type": "function_call_start", "name": "webcodex.edit_project_files", "call_id": 7}',
    '{"type": "parameter", "key": "project", "value": "~p8"}',
    String.raw`{"type": "parameter", "key": "changes", "value": [{"kind": "edit", "path": "a.ts", "edits": [{"old_text": "re = /\s+\d+\./", "new_text": "re = /\w+/"}]}]}`,
    '{"type": "function_call_end", "call_id": 7}',
  ].join('\n');

  const info = containsJSONFunctionCalls(fakeBlock(arrayRegexCall));
  assert.equal(info.detectionStatus, 'confirmed_mcp');
  assert.equal(info.hasFunctionCalls, true);
  assert.equal(info.isComplete, true);
  assert.equal(info.hasParameters, true);

  const segments = splitJSONFunctionSegments(arrayRegexCall);
  assert.equal(segments.length, 1);
  assert.equal(analyzeJSONSegment(segments[0]).isComplete, true);

  const params = extractJSONParameters(segments[0]);
  assert.equal(params.project, '~p8');
  assert.equal(Array.isArray(params.changes), true);
  assert.equal(params.changes[0].edits[0].old_text, String.raw`re = /\s+\d+\./`);
  assert.equal(params.changes[0].edits[0].new_text, String.raw`re = /\w+/`);
});

test('Issue #22 / Case 6 & 7: structurally corrupted parameters block completion in single and multi-call segments', async () => {
  const { containsJSONFunctionCalls, analyzeJSONSegment, extractJSONParameters, splitJSONFunctionSegments } =
    await loadParser();

  const brokenQuote = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "echo "ok""}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');
  const brokenInfo = containsJSONFunctionCalls(fakeBlock(brokenQuote));
  assert.equal(brokenInfo.detectionStatus, 'confirmed_mcp');
  assert.equal(brokenInfo.isComplete, false);
  const brokenSegs = splitJSONFunctionSegments(brokenQuote);
  assert.equal(brokenSegs.length, 1);
  assert.equal(analyzeJSONSegment(brokenSegs[0]).isComplete, false);
  assert.equal(extractJSONParameters(brokenSegs[0]).command, undefined);

  const malformedArray = [
    '{"type": "function_call_start", "name": "webcodex.edit_project_files", "call_id": 2}',
    '{"type": "parameter", "key": "changes", "value": [{"kind": "edit" "path": "a.ts"}]}',
    '{"type": "function_call_end", "call_id": 2}',
  ].join('\n');
  assert.equal(containsJSONFunctionCalls(fakeBlock(malformedArray)).isComplete, false);
  assert.equal(analyzeJSONSegment(malformedArray).isComplete, false);

  // Multi-call: segment 1 valid, segment 2 corrupted -> segment 1 complete, segment 2 incomplete, whole block incomplete
  const mixedMulti = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "pwd"}',
    '{"type": "function_call_end", "call_id": 1}',
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 2}',
    '{"type": "parameter", "key": "command", "value": "echo "bad""}',
    '{"type": "function_call_end", "call_id": 2}',
  ].join('\n');
  assert.equal(containsJSONFunctionCalls(fakeBlock(mixedMulti)).isComplete, false);
  const mixedSegs = splitJSONFunctionSegments(mixedMulti);
  assert.equal(mixedSegs.length, 2);
  assert.equal(analyzeJSONSegment(mixedSegs[0]).isComplete, true);
  assert.equal(analyzeJSONSegment(mixedSegs[1]).isComplete, false);
});

test('Case 3: stripProtocolBlockWrappers strips standalone or inline trailing fence with bounded short suffix only for valid complete protocol prefix', async () => {
  const { containsJSONFunctionCalls, splitJSONFunctionSegments, stripProtocolBlockWrappers } = await loadParser();

  const case3 = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "echo 1"}',
    '{"type": "function_call_end", "call_id": 1}',
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 2}',
    '{"type": "parameter", "key": "command", "value": "echo 2"}',
    '{"type": "function_call_end", "call_id": 2}',
    '``` 發行',
  ].join('\n');

  const info = containsJSONFunctionCalls(fakeBlock(case3));
  assert.equal(info.detectionStatus, 'confirmed_mcp');
  assert.equal(info.hasFunctionCalls, true);
  assert.equal(info.isComplete, true);
  assert.equal(splitJSONFunctionSegments(case3).length, 2);

  const validPrefix = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');

  // Positive cases: inline attached, standalone punctuation/dash/ellipsis/internal space, 12-code-point boundary, single-line
  const goodSamples: Array<{ label: string; raw: string; expectedSegments: number }> = [
    { label: 'inline 방', raw: `${validPrefix}\`\`\` 방`, expectedSegments: 1 },
    { label: 'inline spaced 發行', raw: `${validPrefix} \`\`\` 發行`, expectedSegments: 1 },
    { label: 'inline 방。', raw: `${validPrefix}\`\`\` 방。`, expectedSegments: 1 },
    { label: 'standalone 。', raw: `${validPrefix}\n\`\`\`。`, expectedSegments: 1 },
    { label: 'standalone —', raw: `${validPrefix}\n\`\`\` —`, expectedSegments: 1 },
    { label: 'standalone …', raw: `${validPrefix}\n\`\`\` …`, expectedSegments: 1 },
    { label: 'standalone internal space 發行 。', raw: `${validPrefix}\n\`\`\` 發行 。`, expectedSegments: 1 },
    { label: 'inline latin output', raw: `${validPrefix}\`\`\` output`, expectedSegments: 1 },
    { label: 'exact 12 code points', raw: `${validPrefix}\`\`\` ${'a'.repeat(12)}`, expectedSegments: 1 },
    {
      label: 'single-line no newline',
      raw: '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}{"type": "function_call_end", "call_id": 1}``` 방',
      expectedSegments: 1,
    },
    {
      label: 'multi-call inline trailing fence',
      raw: [
        '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
        '{"type": "parameter", "key": "command", "value": "echo 1"}',
        '{"type": "function_call_end", "call_id": 1}',
        '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 2}',
        '{"type": "parameter", "key": "command", "value": "echo 2"}',
        '{"type": "function_call_end", "call_id": 2}``` 방。',
      ].join('\n'),
      expectedSegments: 2,
    },
  ];
  for (const sample of goodSamples) {
    const res = containsJSONFunctionCalls(fakeBlock(sample.raw));
    assert.equal(res.detectionStatus, 'confirmed_mcp', `must accept ${sample.label}`);
    assert.equal(res.hasFunctionCalls, true, `must detect calls for ${sample.label}`);
    assert.equal(res.isComplete, true, `must be complete for ${sample.label}`);
    assert.equal(splitJSONFunctionSegments(sample.raw).length, sample.expectedSegments, `segment count for ${sample.label}`);
  }

  // Reject trailing fence with code punctuation, quotes, brackets, extra backticks, symbols, cross-newline, length > 12, or long monologue
  const badSamples: Array<{ label: string; raw: string }> = [
    { label: '13 code points', raw: `${validPrefix}\`\`\` ${'a'.repeat(13)}` },
    { label: 'cross-newline', raw: `${validPrefix}\`\`\`\n방` },
    { label: 'semicolon', raw: `${validPrefix}\`\`\` ;` },
    { label: 'double quotes', raw: `${validPrefix}\`\`\` "str"` },
    { label: 'single quotes', raw: `${validPrefix}\`\`\` 'str'` },
    { label: 'curly quotes', raw: `${validPrefix}\`\`\` “注”` },
    { label: 'corner brackets', raw: `${validPrefix}\`\`\` 「注」` },
    { label: 'ascii parens', raw: `${validPrefix}\`\`\` ()` },
    { label: 'fullwidth parens', raw: `${validPrefix}\`\`\` （注）` },
    { label: 'backtick char', raw: `${validPrefix}\`\`\` \`x` },
    { label: 'double fence', raw: `${validPrefix}\`\`\` \`\`\`` },
    { label: 'tildes', raw: `${validPrefix}\`\`\` ~~~` },
    { label: 'equals operator', raw: `${validPrefix}\`\`\` a=1` },
    { label: 'emoji symbol', raw: `${validPrefix}\`\`\` 🔥` },
    { label: 'standalone semicolon', raw: `${validPrefix}\n\`\`\` ;` },
    { label: 'long english monologue', raw: `${validPrefix}\n\`\`\` Legal? No, stop! I'll delete that mentally...` },
    { label: 'unexpected text before inline fence', raw: `${validPrefix} foo \`\`\` 방` },
  ];
  for (const sample of badSamples) {
    assert.equal(
      containsJSONFunctionCalls(fakeBlock(sample.raw)).detectionStatus,
      'not_mcp',
      `must reject ${sample.label}`,
    );
  }

  // Incomplete prefix (missing function_call_end) must NOT strip trailing fence suffix (standalone or inline)
  const incompleteStandalone = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "echo 1"}',
    '``` 發行',
  ].join('\n');
  assert.ok(stripProtocolBlockWrappers(incompleteStandalone).includes('發行'));
  assert.equal(containsJSONFunctionCalls(fakeBlock(incompleteStandalone)).detectionStatus, 'not_mcp');

  const incompleteInline = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "echo 1"}``` 방',
  ].join('\n');
  assert.ok(stripProtocolBlockWrappers(incompleteInline).includes('방'));
  assert.equal(containsJSONFunctionCalls(fakeBlock(incompleteInline)).detectionStatus, 'not_mcp');
});

test('Literal LF/CRLF/TAB inside closed parameter strings are repaired byte-accurately while malformed structures stay rejected', async () => {
  const {
    containsJSONFunctionCalls,
    analyzeJSONSegment,
    extractJSONParameters,
    extractJSONObjects,
    extractCleanContent,
    splitJSONFunctionSegments,
  } = await loadParser();
  const { classifyGeminiDrift } = await import('../recovery/driftClassifier');

  // 15KB+ dual-call run_shell payload mimicking real Gemini output with literal LF, CRLF, TAB,
  // and backslash immediately before literal LF/CR/TAB inside parameter #1 + clean call #2.
  const padding = 'const pad = \\"ok\\";\\n'.repeat(800);
  const literalDualCall = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "description", "text": "Write app.js"}',
    '{"type": "parameter", "key": "project", "value": "~p1"}',
    '{"type": "parameter", "key": "command", "value": "' +
      padding +
      'weekDates.map((d) => {\n\tconst x = 1;\r\nconst path = \'a\\\nb\';\\n' +
      'const tail = \'c\\\\\nd\';"}',
    '{"type": "function_call_end", "call_id": 1}',
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 2}',
    '{"type": "parameter", "key": "project", "value": "~p1"}',
    '{"type": "parameter", "key": "command", "value": "node --check app.js"}',
    '{"type": "function_call_end", "call_id": 2}',
  ].join('\n');

  const info = containsJSONFunctionCalls(fakeBlock(literalDualCall));
  assert.equal(info.detectionStatus, 'confirmed_mcp');
  assert.equal(info.isComplete, true);
  assert.equal(classifyGeminiDrift(literalDualCall), null, 'repaired parameter record must not classify as malformed_protocol');

  const segs = splitJSONFunctionSegments(literalDualCall);
  assert.equal(segs.length, 2);
  assert.equal(analyzeJSONSegment(segs[0]).isComplete, true);
  assert.equal(analyzeJSONSegment(segs[1]).isComplete, true);

  const params1 = extractJSONParameters(segs[0]);
  assert.equal(params1.project, '~p1');
  assert.ok(params1.command.includes('weekDates.map((d) => {\n\tconst x = 1;\r\n'), 'LF, TAB, and CRLF must be preserved verbatim');
  assert.ok(params1.command.includes("const path = 'a\\\nb';\n"), 'lone backslash before literal LF must preserve backslash and LF');
  assert.ok(params1.command.includes("const tail = 'c\\\nd';"), 'escaped backslash before literal LF must preserve backslash and LF');
  assert.equal(extractJSONParameters(segs[1]).command, 'node --check app.js');

  // View-raw extraction (extractJSONObjects / extractCleanContent) must keep repaired parameter records verbatim
  const rawObjects1 = extractJSONObjects(segs[0]);
  assert.equal(rawObjects1.length, 5, 'repaired literal-newline parameter record must not be dropped from View Raw');
  assert.ok(
    rawObjects1[3].includes('weekDates.map((d) => {\n\tconst x = 1;\r\n'),
    'View Raw must preserve the verbatim literal newline/tab/CRLF slice',
  );
  assert.ok(
    extractCleanContent(`jsonl\n${segs[0]}`).includes('weekDates.map((d) => {\n\tconst x = 1;\r\n'),
    'extractCleanContent must retain the repaired parameter line verbatim',
  );
  const regexEscapeCall = [
    '{"type": "function_call_start", "name": "webcodex.search_project_texts", "call_id": 3}',
    '{"type": "parameter", "key": "pattern", "value": "foo\\s+bar"}',
    '{"type": "function_call_end", "call_id": 3}',
  ].join('\n');
  const rawRegexObjects = extractJSONObjects(regexEscapeCall);
  assert.equal(rawRegexObjects.length, 3, 'repaired non-standard backslash parameter record must stay in View Raw');
  assert.ok(rawRegexObjects[1].includes('"foo\\s+bar"'));

  // Negative 1: unsupported control characters (NUL / BEL) inside parameter must stay rejected
  const nulControl = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "echo \u0000bad"}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');
  assert.equal(analyzeJSONSegment(nulControl).isComplete, false);
  assert.equal(extractJSONParameters(nulControl).command, undefined);
  assert.equal(extractJSONObjects(nulControl).length, 2, 'NUL-corrupted parameter must stay omitted by extractJSONObjects');

  // Negative 2: literal newline inside description (non-parameter record) stays rejected
  const literalInDescription = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "description", "text": "line1\nline2"}',
    '{"type": "parameter", "key": "command", "value": "pwd"}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');
  assert.equal(analyzeJSONSegment(literalInDescription).isComplete, false);
  assert.equal(extractJSONObjects(literalInDescription).length, 3, 'literal-newline description must stay omitted by extractJSONObjects');

  // Negative 3: missing closing quote glued to next JSONL parameter line stays rejected
  const missingQuoteGlued = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "echo a',
    '{"type": "parameter", "key": "other", "value": "ok"}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');
  assert.equal(analyzeJSONSegment(missingQuoteGlued).isComplete, false);
  assert.equal(extractJSONParameters(missingQuoteGlued).command, undefined);

  // Negative 4: missing function_call_end stays incomplete even with repaired parameter
  const missingEnd = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "line1\nline2"}',
  ].join('\n');
  assert.equal(analyzeJSONSegment(missingEnd).isComplete, false);
});
