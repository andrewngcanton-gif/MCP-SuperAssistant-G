// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test pages/content/src/render_prescript/src/recovery/geminiShorthandRecovery.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';

(globalThis as any).window ??= { location: { href: 'https://gemini.google.com/app' } };
(globalThis as any).chrome ??= undefined;

const loadRecovery = () => import('./geminiShorthandRecovery');

const REAL_TWO_LINE_TOOL_CALL = [
  String.raw`{"type": "tool_call", "id": "1", "tool": "webcodex.run_shell", "args": {"project": "~p1", "command": "cd codex-model-check; node -e \"const fs=require('fs'); console.log('=== constants.mjs ==='); console.log(fs.readFileSync('scripts/core/constants.mjs','utf8')); console.log('=== drift.mjs ==='); console.log(fs.readFileSync('scripts/core/drift.mjs','utf8'));\""}}`,
  String.raw`{"type": "tool_call", "id": "2", "tool": "webcodex.run_shell", "args": {"project": "~p1", "command": "cd codex-model-check; node -e \"const fs=require('fs'); for (const p of ['scripts/cli.mjs','scripts/runtime/sampler.mjs']) { console.log('=== ' + p + ' ==='); const lines=fs.readFileSync(p,'utf8').split(/\\r?\\n/); lines.forEach((l,i)=>{ if (/updateBaseline|evaluateDrift|effectiveTimeoutMs|timeout|drift|baseline|pooledStd/i.test(l)) console.log((i+1)+': '+l); }); }\""}}`,
].join('\n');

test('parseGeminiShorthandBlock parses compact and pretty-printed bare {tool, args}', async () => {
  const { parseGeminiShorthandBlock } = await loadRecovery();

  const compact = parseGeminiShorthandBlock('{"tool": "webcodex.run_shell", "args": {"command": "ls"}}');
  assert.equal(compact?.length, 1);
  assert.equal(compact?.[0].kind, 'bare');
  assert.equal(compact?.[0].tool, 'webcodex.run_shell');

  const pretty = parseGeminiShorthandBlock(`{
    "tool": "webcodex.read_files",
    "args": {
      "project": "~p1",
      "items": [{"path": "README.md"}]
    }
  }`);
  assert.equal(pretty?.length, 1);
  assert.equal(pretty?.[0].kind, 'bare');
  assert.equal(pretty?.[0].tool, 'webcodex.read_files');
});

test('parseGeminiShorthandBlock parses real 2-line tool_call sample with nested quotes, braces, and regexes', async () => {
  const { parseGeminiShorthandBlock } = await loadRecovery();
  const calls = parseGeminiShorthandBlock(REAL_TWO_LINE_TOOL_CALL);
  assert.equal(calls?.length, 2);
  assert.equal(calls?.[0].kind, 'tool_call');
  assert.equal(calls?.[0].id, '1');
  assert.equal(calls?.[0].tool, 'webcodex.run_shell');
  assert.equal(calls?.[1].kind, 'tool_call');
  assert.equal(calls?.[1].id, '2');
  assert.equal(calls?.[1].tool, 'webcodex.run_shell');
  assert.ok(String(calls?.[1].args.command).includes('split(/\\r?\\n/)'));
});

test('parseGeminiShorthandBlock supports string id, numeric id, omitted id, and multi-line multi-object', async () => {
  const { parseGeminiShorthandBlock } = await loadRecovery();
  const text = `
    {
      "type": "tool_call",
      "id": 10,
      "tool": "webcodex.list_projects",
      "args": {}
    }
    {
      "type": "tool_call",
      "tool": "webcodex.run_shell",
      "args": {"command": "pwd"}
    }
  `;
  const calls = parseGeminiShorthandBlock(text);
  assert.equal(calls?.length, 2);
  assert.equal(calls?.[0].id, 10);
  assert.equal(calls?.[1].id, undefined);
});

test('parseGeminiShorthandBlock supports arguments/params/parameters and {name, arguments} drift variants', async () => {
  const { parseGeminiShorthandBlock, parseGeminiShorthand, mightBeGeminiShorthandText } = await loadRecovery();

  const observeSample =
    '{"tool":"webcodex.observe_jobs","arguments":{"items":[{"after_observation_token":"wj3_2RbaA4nkqGRiJMO8.6.0.0","job_id":"wc_job_RPsTs1aFjzFrCrZd"}],"wait_secs":55,"wake_on":"terminal"}}';
  assert.equal(mightBeGeminiShorthandText(observeSample), true);
  assert.equal(mightBeGeminiShorthandText('{"name":"webcodex.observe_jobs","arguments":{}}'), true);
  assert.equal(mightBeGeminiShorthandText('{"name":"webcodex.observe_jobs","parameters":{}}'), false);
  assert.equal(mightBeGeminiShorthandText('{"type":"tool_call","name":"webcodex.observe_jobs","parameters":{}}'), true);
  const observeCalls = parseGeminiShorthandBlock(observeSample);
  assert.equal(observeCalls?.length, 1);
  assert.equal(observeCalls?.[0].kind, 'bare');
  assert.equal(observeCalls?.[0].tool, 'webcodex.observe_jobs');
  assert.equal(observeCalls?.[0].args.wait_secs, 55);
  assert.equal(parseGeminiShorthand(observeSample)?.tool, 'webcodex.observe_jobs');

  const toolParams = parseGeminiShorthandBlock('{"tool": "webcodex.run_shell", "params": {"command": "ls"}}');
  assert.equal(toolParams?.[0].kind, 'bare');
  assert.equal(toolParams?.[0].tool, 'webcodex.run_shell');

  const toolParameters = parseGeminiShorthandBlock('{"tool": "webcodex.run_shell", "parameters": {"command": "ls"}}');
  assert.equal(toolParameters?.[0].kind, 'bare');
  assert.equal(toolParameters?.[0].tool, 'webcodex.run_shell');

  const nameArgs = parseGeminiShorthandBlock('{"name": "webcodex.observe_jobs", "arguments": {"wait_secs": 30}}');
  assert.equal(nameArgs?.[0].kind, 'bare');
  assert.equal(nameArgs?.[0].tool, 'webcodex.observe_jobs');

  const typedToolCall = parseGeminiShorthandBlock(
    '{"type": "tool_call", "id": "1", "name": "webcodex.observe_jobs", "arguments": {"wait_secs": 30}}',
  );
  assert.equal(typedToolCall?.[0].kind, 'tool_call');
  assert.equal(typedToolCall?.[0].id, '1');
  assert.equal(typedToolCall?.[0].tool, 'webcodex.observe_jobs');
});

test('parseGeminiShorthandBlock rejects prose, commas, arrays, unknown keys, non-object args, wrong type, and unclosed objects', async () => {
  const { parseGeminiShorthandBlock } = await loadRecovery();
  const invalidSamples = [
    '',
    '   ',
    'prefix {"tool": "a", "args": {}}',
    '{"tool": "a", "args": {}} trailing',
    '{"tool": "a", "args": {}}, {"tool": "b", "args": {}}',
    '[{"tool": "a", "args": {}}]',
    '{"type": "tool_call", "tool": "a", "args": {}, "extra": 1}',
    '{"tool": "a", "payload": {}}',
    '{"name": "a", "parameters": {"type": "object"}}',
    '{"tool": "a", "args": {}, "arguments": {}}',
    '{"tool": "a", "arguments": []}',
    '{"type": "tool_call", "tool": "a", "args": []}',
    '{"type": "tool_call", "tool": "a", "args": "str"}',
    '{"type": "unknown_call", "tool": "a", "args": {}}',
    '{"type": "tool_call", "id": "", "tool": "a", "args": {}}',
    '{"type": "tool_call", "id": "1", "tool": "a", "args": {}',
  ];
  for (const sample of invalidSamples) {
    assert.equal(parseGeminiShorthandBlock(sample), null, `expected null for ${JSON.stringify(sample)}`);
  }
});
test('parseGeminiShorthandBlock parses pseudo-JSONL function_call drift (single/multi-call, missing end, trailing comma, description, end)', async () => {
  const { parseGeminiShorthandBlock, mightBeGeminiShorthandText } = await loadRecovery();

  const screenshotBlock1 = [
    '{"type": "function_call", "call_id": "1", "name": "read_files"}',
    '{"type": "parameter", "key": "project", "value": "~p10"}',
    '{"type": "parameter", "key": "items", "value": [',
    '  {"path": "a.ts"},',
    ']}',
  ].join('\n');
  assert.equal(mightBeGeminiShorthandText(screenshotBlock1), true);
  const calls1 = parseGeminiShorthandBlock(screenshotBlock1);
  assert.equal(calls1?.length, 1);
  assert.equal(calls1?.[0].kind, 'function_call');
  assert.equal(calls1?.[0].tool, 'read_files');
  assert.equal(calls1?.[0].id, '1');
  assert.equal(calls1?.[0].hasProtocolFollowUp, true);
  assert.deepEqual(calls1?.[0].args, { project: '~p10', items: [{ path: 'a.ts' }] });

  // Multi-call in a single block without function_call_end, plus description and function_call_end variant
  const multiCall = [
    '{"type": "function_call", "call_id": 1, "name": "read_files"}',
    '{"type": "description", "text": "Read file a"}',
    '{"type": "parameter", "key": "project", "value": "~p10"}',
    '{"type": "function_call", "id": "2", "tool": "run_shell"}',
    '{"type": "parameter", "key": "command", "value": "pwd"}',
    '{"type": "function_call_end", "call_id": "2"}',
  ].join('\n');
  assert.equal(mightBeGeminiShorthandText(multiCall), true);
  const calls2 = parseGeminiShorthandBlock(multiCall);
  assert.equal(calls2?.length, 2);
  assert.equal(calls2?.[0].tool, 'read_files');
  assert.equal(calls2?.[0].id, 1);
  assert.equal(calls2?.[0].hasProtocolFollowUp, true);
  assert.equal(calls2?.[1].tool, 'run_shell');
  assert.equal(calls2?.[1].id, '2');
  assert.equal(calls2?.[1].hasProtocolFollowUp, true);
  assert.deepEqual(calls2?.[1].args, { command: 'pwd' });

  // Single-line function_call without follow-up sets hasProtocolFollowUp=false
  const singleLine = parseGeminiShorthandBlock('{"type": "function_call", "name": "webcodex.list_projects"}');
  assert.equal(singleLine?.length, 1);
  assert.equal(singleLine?.[0].kind, 'function_call');
  assert.equal(singleLine?.[0].hasProtocolFollowUp, false);
});

test('parseGeminiShorthandBlock strictly rejects invalid pseudo-JSONL drift blocks', async () => {
  const { parseGeminiShorthandBlock, mightBeGeminiShorthandText } = await loadRecovery();

  // Normal function_call_start must NOT trigger prefilter or parser
  const normalJsonl = [
    '{"type": "function_call_start", "name": "webcodex.read_files", "call_id": 1}',
    '{"type": "parameter", "key": "project", "value": "~p10"}',
    '{"type": "function_call_end", "call_id": 1}',
  ].join('\n');
  assert.equal(mightBeGeminiShorthandText(normalJsonl), false);
  assert.equal(parseGeminiShorthandBlock(normalJsonl), null);

  const invalidDriftSamples = [
    // Mixed with function_call_start
    '{"type": "function_call", "name": "read_files"}\n{"type": "function_call_start", "name": "webcodex.read_files"}',
    // Leading orphan parameter
    '{"type": "parameter", "key": "project", "value": "~p10"}',
    // Parameter after function_call_end
    '{"type": "function_call", "name": "read_files"}\n{"type": "function_call_end"}\n{"type": "parameter", "key": "a", "value": 1}',
    // Unknown record type
    '{"type": "function_call", "name": "read_files"}\n{"type": "result", "value": "ok"}',
    // Unclosed JSON trailing fragment
    '{"type": "function_call", "name": "read_files"}\n{"type": "parameter", "key": "items", "value": [{"path": "a.ts"',
    // Unexpected prose
    'Calling tool:\n{"type": "function_call", "name": "read_files"}\n{"type": "parameter", "key": "project", "value": "~p1"}',
    // Extra unknown keys on function_call
    '{"type": "function_call", "tool": "a", "args": {}, "extra": 1}',
    '{"type": "function_call", "name": "read_files", "tool": "read_files"}',
    '{"type": "function_call", "name": "read_files", "id": "1", "call_id": "1"}',
  ];
  for (const sample of invalidDriftSamples) {
    assert.equal(parseGeminiShorthandBlock(sample), null, `expected null for ${JSON.stringify(sample)}`);
  }
});

test('resolveDriftToolMatch enforces exact match precedence and bounded bare-name suffix inference', async () => {
  const { resolveDriftToolMatch } = await loadRecovery();
  const advertised = ['webcodex.read_files', 'webcodex.run_shell', 'webcodex.list_projects', 'mcp:status', 'fs/open', 'srv__ping'];
  const enabled = ['webcodex.read_files', 'webcodex.run_shell', 'mcp:status', 'fs/open', 'srv__ping'];

  // Exact match wins even for disabled advertised tool (returns isEnabled=false) or single-line function_call
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'webcodex.list_projects', kind: 'function_call', hasProtocolFollowUp: false }, advertised, enabled),
    { matchedTool: 'webcodex.list_projects', isEnabled: false },
  );
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'webcodex.read_files', kind: 'bare' }, advertised, enabled),
    { matchedTool: 'webcodex.read_files', isEnabled: true },
  );

  // Bare suffix inference succeeds across all namespace separators when unique & enabled
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'read_files', kind: 'function_call', hasProtocolFollowUp: true }, advertised, enabled),
    { matchedTool: 'webcodex.read_files', isEnabled: true },
  );
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'status', kind: 'tool_call' }, advertised, enabled),
    { matchedTool: 'mcp:status', isEnabled: true },
  );
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'open', kind: 'function_call', hasProtocolFollowUp: true }, advertised, enabled),
    { matchedTool: 'fs/open', isEnabled: true },
  );
  assert.deepEqual(
    resolveDriftToolMatch({ tool: 'ping', kind: 'tool_call' }, advertised, enabled),
    { matchedTool: 'srv__ping', isEnabled: true },
  );

  // Reject non-separator suffix
  assert.equal(
    resolveDriftToolMatch({ tool: 'files', kind: 'function_call', hasProtocolFollowUp: true }, advertised, enabled),
    null,
  );
  // Reject ambiguous match across multiple servers
  assert.equal(
    resolveDriftToolMatch(
      { tool: 'read_files', kind: 'function_call', hasProtocolFollowUp: true },
      ['webcodex.read_files', 'fs.read_files'],
      ['webcodex.read_files', 'fs.read_files'],
    ),
    null,
  );
  // Reject disabled target for bare suffix inference
  assert.equal(
    resolveDriftToolMatch({ tool: 'list_projects', kind: 'function_call', hasProtocolFollowUp: true }, advertised, enabled),
    null,
  );
  // Reject 2-key bare shorthand bare-name inference
  assert.equal(
    resolveDriftToolMatch({ tool: 'read_files', kind: 'bare' }, advertised, enabled),
    null,
  );
  // Reject single-line bare function_call without protocol follow-up
  assert.equal(
    resolveDriftToolMatch({ tool: 'read_files', kind: 'function_call', hasProtocolFollowUp: false }, advertised, enabled),
    null,
  );
});
