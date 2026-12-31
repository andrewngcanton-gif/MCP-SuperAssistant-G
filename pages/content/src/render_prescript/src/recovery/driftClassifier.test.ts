// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test pages/content/src/render_prescript/src/recovery/driftClassifier.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyGeminiDrift,
  mightBeGeminiDriftText,
  mightBeGeminiShorthandText,
  parseGeminiShorthandBlock,
  resolveDriftToolMatch,
} from './driftClassifier';

test('driftClassifier is 100% DOM-free (imports cleanly with no window/document globals)', () => {
  assert.equal(typeof (globalThis as any).document, 'undefined');
  const res = classifyGeminiDrift('{"tool":"webcodex.run_shell","args":{"command":"ls"}}');
  assert.equal(res?.driftKind, 'inline_call');
});

test('Case 1, 2, 5, 8 and Issue #22 inline drift samples are all classified as inline_call', () => {
  // Case 1: inline function_call with call_id + name + arguments
  const case1 = '{"type":"function_call","call_id":"1","name":"webcodex.run_shell","arguments":{"project":"~p8","command":"pwd"}}';
  assert.equal(mightBeGeminiShorthandText(case1), true);
  const c1 = classifyGeminiDrift(case1);
  assert.equal(c1?.driftKind, 'inline_call');
  assert.equal(c1?.calls.length, 1);
  assert.equal(c1?.calls[0].kind, 'function_call');
  assert.equal(c1?.calls[0].isInlineFunctionCall, true);
  assert.equal(c1?.calls[0].id, '1');
  assert.equal(c1?.calls[0].tool, 'webcodex.run_shell');

  // Case 2: multi-line inline function_call with call_id + name + parameters
  const case2 = [
    '{"type":"function_call","call_id":"1","name":"webcodex.read_files","parameters":{"project":"~p8","items":[{"path":"a.ts"}]}}',
    '{"type":"function_call","call_id":"2","name":"webcodex.run_shell","parameters":{"project":"~p8","command":"git status"}}',
  ].join('\n');
  assert.equal(mightBeGeminiShorthandText(case2), true);
  const c2 = classifyGeminiDrift(case2);
  assert.equal(c2?.driftKind, 'inline_call');
  assert.equal(c2?.calls.length, 2);
  assert.equal(c2?.calls[0].id, '1');
  assert.equal(c2?.calls[1].id, '2');
  assert.equal(c2?.calls[1].tool, 'webcodex.run_shell');

  // Case 5: 3-key bare object {id, tool, args}
  const case5 = '{"id":"1","tool":"webcodex.run_shell","args":{"project":"~p8","command":"ls"}}';
  assert.equal(mightBeGeminiShorthandText(case5), true);
  const c5 = classifyGeminiDrift(case5);
  assert.equal(c5?.driftKind, 'inline_call');
  assert.equal(c5?.calls[0].kind, 'bare');
  assert.equal(c5?.calls[0].id, '1');
  assert.equal(c5?.calls[0].tool, 'webcodex.run_shell');

  // Case 8: 3-key bare object {tool, id, args} with drifted param name (edits)
  const case8 = '{"tool":"webcodex.edit_project_files","id":"1","args":{"project":"~p1","edits":[{"path":"a.ts"}]}}';
  const c8 = classifyGeminiDrift(case8);
  assert.equal(c8?.driftKind, 'inline_call');
  assert.equal(c8?.calls[0].kind, 'bare');
  assert.equal(c8?.calls[0].tool, 'webcodex.edit_project_files');

  // Issue #22: 3-key bare object {call_id, name, arguments} with drifted param name (project_id)
  const issue22 = '{"call_id":"1","name":"webcodex.run_shell","arguments":{"project_id":"~p8","command":"pwd"}}';
  assert.equal(mightBeGeminiShorthandText(issue22), true);
  const c22 = classifyGeminiDrift(issue22);
  assert.equal(c22?.driftKind, 'inline_call');
  assert.equal(c22?.calls[0].kind, 'bare');
  assert.equal(c22?.calls[0].id, '1');
  assert.equal(c22?.calls[0].tool, 'webcodex.run_shell');

  // 3-key bare object with call_id + name + parameters (allowed since id/call_id is present)
  const bareNameWithIdAndParams = '{"call_id":2,"name":"webcodex.run_shell","parameters":{"command":"ls"}}';
  assert.equal(mightBeGeminiShorthandText(bareNameWithIdAndParams), true);
  assert.equal(classifyGeminiDrift(bareNameWithIdAndParams)?.calls[0].tool, 'webcodex.run_shell');
});

test('Unified inline rules enforce 2-key {name, parameters} schema exception, mutual exclusion, and reject unknown keys', () => {
  const rejected = [
    // Unique exception: 2-key bare {name, parameters} / {name, params} blocked to protect JSON Schema
    '{"name": "search", "parameters": {"type": "object", "properties": {}}}',
    '{"name": "search", "params": {"q": "test"}}',
    // Mutually exclusive tool/name
    '{"tool": "a", "name": "a", "args": {}}',
    '{"type": "function_call", "tool": "a", "name": "a", "arguments": {}}',
    // Mutually exclusive id/call_id
    '{"id": "1", "call_id": "1", "tool": "a", "args": {}}',
    '{"type": "function_call", "id": "1", "call_id": "1", "name": "a", "arguments": {}}',
    // Mutually exclusive parameter keys
    '{"tool": "a", "args": {}, "params": {}}',
    '{"type": "function_call", "name": "a", "arguments": {}, "parameters": {}}',
    // Unknown keys
    '{"type": "function_call", "call_id": "1", "name": "a", "arguments": {}, "extra": true}',
    '{"id": "1", "tool": "a", "args": {}, "meta": 1}',
    // Invalid id/call_id
    '{"call_id": "", "name": "a", "arguments": {}}',
    '{"id": null, "tool": "a", "args": {}}',
  ];
  for (const sample of rejected) {
    assert.equal(parseGeminiShorthandBlock(sample), null, `expected null for ${sample}`);
    assert.equal(classifyGeminiDrift(sample), null, `expected null classification for ${sample}`);
  }
});

test('resolveDriftToolMatch allows namespace suffix for inline function_call while restricting bare objects to exact match', () => {
  const advertised = ['webcodex.run_shell', 'webcodex.read_files', 'webcodex.list_projects'];
  const enabled = ['webcodex.run_shell', 'webcodex.read_files'];

  // Inline function_call allows unique enabled suffix match
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'run_shell', kind: 'function_call', isInlineFunctionCall: true }, advertised, enabled),
    { matchedTool: 'webcodex.run_shell', isEnabled: true },
  );
  // Bare 3-key object requires exact match only
  assert.equal(
    resolveDriftToolMatch({ tool: 'run_shell', kind: 'bare' }, advertised, enabled),
    null,
  );
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'webcodex.run_shell', kind: 'bare' }, advertised, enabled),
    { matchedTool: 'webcodex.run_shell', isEnabled: true },
  );
  // Ambiguous suffix across servers still rejected
  assert.equal(
    resolveDriftToolMatch(
      { tool: 'run_shell', kind: 'function_call', isInlineFunctionCall: true },
      ['webcodex.run_shell', 'other.run_shell'],
      ['webcodex.run_shell', 'other.run_shell'],
    ),
    null,
  );
});

test('resolveDriftToolMatch supports generic enabled-namespace recovery for hallucinated tool names without promoting disabled or unready tools', () => {
  const advertised = [
    'webcodex.read_files',
    'webcodex.edit_project_files',
    'webcodex.list_projects',
    'a.b.real',
    'a.real',
    'mcp:srv/real',
    'mcp__srv__real',
    'browser_click',
  ];
  const enabled = ['webcodex.read_files', 'a.b.real', 'mcp:srv/real', 'mcp__srv__real', 'browser_click'];
  const ready = { catalogReady: true };

  // 1. Disabled real tool ALWAYS hits exact match first -> isEnabled: false (never promoted)
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'webcodex.list_projects', kind: 'bare' }, advertised, enabled, ready),
    { matchedTool: 'webcodex.list_projects', isEnabled: false },
  );

  // 2. Hallucinated tool in enabled namespace works for both 3-key (with call_id) and 2-key bare, plus typed calls
  const newScreenshotSample = '{"tool":"webcodex.read_project_files","call_id":"1","args":{"project":"~p14","reads":[]}}';
  const classified = classifyGeminiDrift(newScreenshotSample);
  assert.equal(classified?.driftKind, 'inline_call');
  assert.deepEqual(
    resolveDriftToolMatch(classified!.calls[0], advertised, enabled, ready),
    { matchedTool: null, isEnabled: true, matchKind: 'namespace-recovery' },
  );
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'webcodex.read_project_files', kind: 'bare' }, advertised, enabled, ready),
    { matchedTool: null, isEnabled: true, matchKind: 'namespace-recovery' },
  );
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'webcodex.read_project_files', kind: 'tool_call' }, advertised, enabled, ready),
    { matchedTool: null, isEnabled: true, matchKind: 'namespace-recovery' },
  );
  assert.deepEqual(
    resolveDriftToolMatch(
      { tool: 'webcodex.read_project_files', kind: 'function_call', isInlineFunctionCall: true },
      advertised,
      enabled,
      ready,
    ),
    { matchedTool: null, isEnabled: true, matchKind: 'namespace-recovery' },
  );

  // 3. All four separators and multi-level full-namespace isolation (no cross-level leakage)
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'a.b.missing', kind: 'bare' }, advertised, enabled, ready),
    { matchedTool: null, isEnabled: true, matchKind: 'namespace-recovery' },
  );
  assert.equal(
    resolveDriftToolMatch({ tool: 'a.b.missing', kind: 'bare' }, ['a.real'], ['a.real'], ready),
    null,
  );
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'mcp:srv/missing', kind: 'bare' }, advertised, enabled, ready),
    { matchedTool: null, isEnabled: true, matchKind: 'namespace-recovery' },
  );
  assert.equal(
    resolveDriftToolMatch({ tool: 'mcp:other/missing', kind: 'bare' }, advertised, enabled, ready),
    null,
  );
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'mcp__srv__missing', kind: 'bare' }, advertised, enabled, ready),
    { matchedTool: null, isEnabled: true, matchKind: 'namespace-recovery' },
  );
  assert.equal(
    resolveDriftToolMatch({ tool: 'mcp__other__missing', kind: 'bare' }, advertised, enabled, ready),
    null,
  );

  // 4. Rejects unready catalog, stale enabled-only (not in advertised), all-disabled namespace, single-underscore browser_*,
  //    header-only function_call without follow-up, and malformed names (whitespace, empty segments, punctuation)
  assert.equal(
    resolveDriftToolMatch({ tool: 'webcodex.read_project_files', kind: 'bare' }, advertised, enabled),
    null,
  );
  assert.equal(
    resolveDriftToolMatch({ tool: 'webcodex.read_project_files', kind: 'bare' }, advertised, enabled, { catalogReady: false }),
    null,
  );
  assert.equal(
    resolveDriftToolMatch({ tool: 'webcodex.read_project_files', kind: 'bare' }, ['a.b.real'], ['webcodex.read_files'], ready),
    null,
  );
  assert.equal(
    resolveDriftToolMatch({ tool: 'webcodex.read_project_files', kind: 'bare' }, ['webcodex.read_files'], ['a.b.real'], ready),
    null,
  );
  assert.equal(
    resolveDriftToolMatch({ tool: 'browser_fake', kind: 'bare' }, advertised, enabled, ready),
    null,
  );
  assert.equal(
    resolveDriftToolMatch({ tool: 'other.nonexistent_tool', kind: 'bare' }, advertised, enabled, ready),
    null,
  );
  assert.equal(
    resolveDriftToolMatch(
      { tool: 'webcodex.read_project_files', kind: 'function_call', hasProtocolFollowUp: false },
      advertised,
      enabled,
      ready,
    ),
    null,
  );
  for (const invalidName of [
    'webcodex.',
    '.read_files',
    'webcodex..read_files',
    'mcp____missing',
    'webcodex.read files',
    'webcodex.read\nfiles',
    'webcodex.read()',
  ]) {
    assert.equal(
      resolveDriftToolMatch({ tool: invalidName, kind: 'bare' }, advertised, enabled, ready),
      null,
      `expected null for malformed tool name ${JSON.stringify(invalidName)}`,
    );
  }
});

test('malformed_protocol covers unexpected text, swallowed end, and structurally corrupted records while rejecting valid JSONL and P1 code', () => {
  // 1. Structurally corrupted parameter (unescaped quote)
  const brokenQuote = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "echo "ok""}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');
  assert.equal(mightBeGeminiDriftText(brokenQuote), true);
  const m1 = classifyGeminiDrift(brokenQuote);
  assert.equal(m1?.driftKind, 'malformed_protocol');
  assert.equal(m1?.calls[0].tool, 'webcodex.run_shell');

  // 2. Swallowed function_call_end (unclosed string / truncated stream)
  const swallowedEnd = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "echo \"unterminated',
  ].join('\n');
  const m2 = classifyGeminiDrift(swallowedEnd);
  assert.equal(m2?.driftKind, 'malformed_protocol');
  assert.equal(m2?.reason, 'missing_end');
  assert.equal(m2?.calls[0].tool, 'webcodex.run_shell');

  // 3. Unexpected text after function_call_start
  const unexpectedTrailing = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "ls"}',
    'broken trailing garbage',
  ].join('\n');
  const m3 = classifyGeminiDrift(unexpectedTrailing);
  assert.equal(m3?.driftKind, 'malformed_protocol');
  assert.equal(m3?.reason, 'unexpected_text');

  // 4. Valid complete JSONL (including regex backslash repair and allowed Case 3 trailing fences) must NOT classify as malformed_protocol
  const validRegexJsonl = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    String.raw`{"type": "parameter", "key": "command", "value": "rg '\s+\d+'"}`,
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');
  assert.equal(classifyGeminiDrift(validRegexJsonl), null);

  const allowedCase3Samples = [
    `${validRegexJsonl}\`\`\` 방`,
    `${validRegexJsonl} \`\`\` 發行`,
    `${validRegexJsonl}\n\`\`\`。`,
    `${validRegexJsonl}\n\`\`\` —`,
    `${validRegexJsonl}\`\`\` 방。`,
  ];
  for (const sample of allowedCase3Samples) {
    assert.equal(classifyGeminiDrift(sample), null, `allowed Case 3 sample must not classify as drift: ${sample}`);
  }

  // 4b. Incomplete call with inline trailing fence and complete call with long monologue still classify as malformed_protocol
  const incompleteInlineFence = [
    '{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}',
    '{"type": "parameter", "key": "command", "value": "ls"}``` 방',
  ].join('\n');
  assert.equal(classifyGeminiDrift(incompleteInlineFence)?.driftKind, 'malformed_protocol');

  const monologueAfterFence = `${validRegexJsonl}\n\`\`\` Legal? No, stop! I'll delete that mentally...`;
  assert.equal(classifyGeminiDrift(monologueAfterFence)?.driftKind, 'malformed_protocol');

  // 5. P1 negative samples (JS/TS code, JSON arrays) must NOT classify as malformed_protocol
  const p1Samples = [
    '[{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}]',
    'const x = {"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1};',
    'const s = `{"type": "function_call_start", "name": "webcodex.run_shell", "call_id": 1}`;',
  ];
  for (const s of p1Samples) {
    assert.equal(classifyGeminiDrift(s), null, `P1 sample must not classify as drift: ${s}`);
  }
});
