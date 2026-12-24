// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

// Run: pnpm dlx tsx --test pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  formatCompactParamSignature,
  generateInstructionReminder,
  generateInstructionsCompact,
  oneLiner,
  partitionToolsForCompactIndex,
  summarizeCompactToolVisibility,
} from './instructionGeneratorCompact';
import { buildRtkInstructions, resolveWebCodexRtkTools } from './rtkInstructions';
import {
  buildWebCodexFileEditGuidance,
  readRunShellDefaultTimeoutSecs,
  resolveWebCodexFileTools,
} from './webcodexInstructions';
import { generateInstructionsForMode } from './instructionPipeline';

const makeWebCodexTools = () => [
  {
    name: 'webcodex.list_projects',
    schema: '{}',
    description: 'List configured projects and resolve their exact project IDs for subsequent tool calls.',
  },
  {
    name: 'webcodex.work_on_project',
    schema: '{}',
    description: 'Bootstrap a workflow session for a registered project and inspect repository conventions.',
  },
  {
    name: 'webcodex.search_project_texts',
    schema: '{}',
    description: 'Search literal strings or regular expressions across project files in parallel batches.',
  },
  {
    name: 'webcodex.read_files',
    schema: '{}',
    description: 'Read bounded line ranges from one or more project files with line numbers.',
  },
  {
    name: 'webcodex.list_project_files',
    schema: '{}',
    description: 'List files inside a project directory respecting ignore rules.',
  },
  {
    name: 'webcodex.run_shell',
    schema: '{}',
    description: 'Run shell grammar or a short related command chain inside the project.',
  },
  {
    name: 'webcodex.edit_project_files',
    schema: '{}',
    description: 'Apply structured JSON file edits to project paths.',
  },
  { name: 'webcodex.find_definition', schema: '{}', description: 'Locate symbol definitions.' },
  { name: 'webcodex.find_references', schema: '{}', description: 'Locate symbol references.' },
  { name: 'webcodex.observe_jobs', schema: '{}', description: 'Observe background jobs.' },
  { name: 'webcodex.wait_for_job_readiness', schema: '{}', description: 'Wait until a job is ready.' },
  { name: 'webcodex.run_process', schema: '{}', description: 'Run a process with literal argv.' },
  { name: 'webcodex.run_script', schema: '{}', description: 'Run a typed script.' },
  { name: 'webcodex.read_workspace_changes', schema: '{}', description: 'Read workspace git status and diff summary.' },
  { name: 'webcodex.call_runtime_tool', schema: '{}', description: 'Call runtime tool.' },
  { name: 'webcodex.read_tool_manifest', schema: '{}', description: 'Read tool manifest.' },
  { name: 'webcodex.search_file_context', schema: '{}', description: 'Search context around lines.' },
];

test('oneLiner truncates cleanly at word boundary without dangling punctuation', () => {
  const text = 'Read a structured workspace summary with protected-files handling and long trailing details.';
  const out = oneLiner(text, 48);
  assert.ok(out.length <= 48);
  assert.ok(out.endsWith('…'));
  assert.ok(!out.endsWith('-…'));
});

test('partitionToolsForCompactIndex keeps high-frequency WebCodex core and defers the rest', () => {
  const tools = makeWebCodexTools();
  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  assert.deepEqual(
    core.map(t => t.name),
    [
      'webcodex.list_projects',
      'webcodex.work_on_project',
      'webcodex.search_project_texts',
      'webcodex.read_files',
      'webcodex.run_shell',
    ],
  );
  assert.equal(deferredGroups.length, 1);
  assert.equal(deferredGroups[0].prefix, 'webcodex.');
  assert.equal(deferredGroups[0].names.length, 12);
  assert.ok(deferredGroups[0].names.includes('edit_project_files'));
});

test('generateInstructionsCompact stays lean on Gemini and avoids legacy json fence conflicts', () => {
  const prevLocation = (globalThis as any).location;
  (globalThis as any).location = { hostname: 'gemini.google.com' };
  try {
    const out = generateInstructionsCompact(makeWebCodexTools(), '', false, false);
    // Baseline raised from < 3070 (3061 chars) to < 3150 (3135 chars) after adding WebCodex image attachment quota guidance (+74 chars).
    assert.ok(out.length < 3150, `expected compact prompt < 3150 chars, got ${out.length}`);
    assert.ok(out.includes('WEBCODEX RULES'));
    assert.ok(
      out.includes(
        'In `webcodex.search_project_texts`, start from `{project, queries: [{pattern, path?}]}` (keep `path` inside `queries[]`; use only schema-declared top-level fields; omit `context_before`/`context_after`',
      ),
    );
    assert.ok(out.includes('Combine needed file ranges into one `webcodex.read_files` call'));
    assert.ok(out.includes('use `start_line`+`limit`, not `end_line`'));
    assert.ok(out.includes('Large/nested-quote scripts (read/parse/edit): `webcodex.run_script`'));
    assert.ok(out.includes("`r'...'`") && out.includes('verify edits in same call'));
    assert.ok(out.includes('Gemini note: Never use Python'));
    assert.ok(out.includes('Avoid long/nested-quote inline commands (especially on Windows)'));
    assert.ok(!out.includes('prefer python -c'));
    assert.ok(!out.includes('```json\n'));
    assert.ok(out.includes('listed or tool_lookup tools'));
    assert.ok(out.includes('DISCOVERY (bare names only—no server prefix)'));
    assert.ok(out.includes('get_tool_schema(names: ["webcodex.run_shell"])'));
    assert.ok(out.includes("omit optional params you don't need (e.g. purpose)"));
    assert.ok(out.includes('More webcodex.* (12):'));
    assert.ok(out.includes('`shell:"bash"`+`<<\'EOF\'`'));
    assert.ok(
      out.includes(
        "Default PowerShell: omit `shell`, use a multiline single-quoted here-string (col-0 `'@`) to write files or pipe to `python -`",
      ),
    );
  } finally {
    (globalThis as any).location = prevLocation;
  }
});

test('generateInstructionReminder is ultra-compact and includes core tools and WebCodex hint', () => {
  const out = generateInstructionReminder(makeWebCodexTools(), false);
  assert.ok(out.length < 760, `expected reminder < 760 chars, got ${out.length}`);
  assert.ok(out.includes('[MCP SuperAssistant reminder]'));
  assert.ok(out.includes('webcodex.list_projects'));
  assert.ok(out.includes('(+12 more via tool_lookup)'));
  assert.ok(out.includes('webcodex.run_shell'));
  assert.ok(out.includes('webcodex.run_script'));
  assert.ok(out.includes('large/nested-quote'));
  assert.ok(out.includes('shell:"bash"+<<\'EOF\''));
  assert.ok(out.includes('Bare tool_lookup/get_tool_schema'));
  assert.ok(!out.includes('python -c'));

  const withoutRunScript = makeWebCodexTools().filter(t => t.name !== 'webcodex.run_script');
  const prevLocation = (globalThis as any).location;
  (globalThis as any).location = { hostname: 'gemini.google.com' };
  try {
    const geminiOut = generateInstructionReminder(withoutRunScript, false);
    assert.ok(!geminiOut.includes('webcodex.run_script'), 'disabled run_script must not be referenced');
    assert.ok(!geminiOut.includes('python -c'), 'Gemini reminder should no longer encourage python -c');
    assert.ok(geminiOut.includes('shell:"bash"+<<\'EOF\'') && geminiOut.includes('no long/quoted cmd'));
    assert.ok(!geminiOut.includes("@'...'@"));
    assert.ok(geminiOut.length < 760, `expected Gemini reminder < 760 chars, got ${geminiOut.length}`);
  } finally {
    (globalThis as any).location = prevLocation;
  }
});

test('generateInstructionReminder handles empty tools and optional RTK hint', () => {
  assert.equal(generateInstructionReminder([], false), '');
  const withRtk = generateInstructionReminder(makeWebCodexTools(), true);
  assert.ok(withRtk.includes('RTK:'));
  assert.ok(withRtk.includes('webcodex.run_shell'));
  assert.ok(withRtk.includes('never wrap edits or scripts'));
  assert.ok(withRtk.length < 850, `expected reminder with RTK < 850 chars, got ${withRtk.length}`);

  // Long namespace (`mcp__webcodex__`) must still stay strictly under the 850-char budget.
  const longPrefixTools = makeWebCodexTools().map(t => ({
    ...t,
    name: t.name.replace(/^webcodex\./, 'mcp__webcodex__'),
  }));
  const longWithRtk = generateInstructionReminder(longPrefixTools, true);
  assert.ok(longWithRtk.length < 850, `expected mcp__webcodex__ reminder with RTK < 850 chars, got ${longWithRtk.length}`);
  assert.ok(longWithRtk.includes('RTK:'));
  assert.ok(longWithRtk.includes('mcp__webcodex__run_shell'));
  assert.ok(longWithRtk.includes('mcp__webcodex__run_script'));
  assert.ok(longWithRtk.includes('large/nested-quote'));
  assert.ok(longWithRtk.includes('shell:"bash"+<<\'EOF\''));
  assert.ok(longWithRtk.includes('skip tree/grep & slow builds'));

  const longNoRtk = generateInstructionReminder(longPrefixTools, false);
  assert.ok(longNoRtk.length < 760, `expected mcp__webcodex__ reminder without RTK < 760 chars, got ${longNoRtk.length}`);
  assert.ok(longNoRtk.includes('mcp__webcodex__run_script'));

  // Extreme 150-char single tool name must still stay strictly under budget by folding all core names.
  const veryLongName = 'custom_server.' + 'a'.repeat(136);
  const extremeTools = [
    { name: veryLongName, schema: '{}', description: 'Extreme long tool name.' },
    ...makeWebCodexTools(),
  ];
  const extremeWithRtk = generateInstructionReminder(extremeTools, true);
  assert.ok(extremeWithRtk.length < 850, `expected 150-char tool reminder with RTK < 850 chars, got ${extremeWithRtk.length}`);
  assert.ok(extremeWithRtk.includes('available via tool_lookup') || extremeWithRtk.includes('more via tool_lookup'));
  assert.ok(extremeWithRtk.includes('Bare tool_lookup/get_tool_schema'));

  const extremeOnlyOne = [{ name: 's.' + 'z'.repeat(148), schema: '{}', description: 'Single 150-char tool.' }];
  const extremeNoRtk = generateInstructionReminder(extremeOnlyOne, false);
  assert.ok(extremeNoRtk.length < 760, `expected single 150-char tool reminder < 760 chars, got ${extremeNoRtk.length}`);
  assert.ok(extremeNoRtk.includes('Bare tool_lookup/get_tool_schema'));
});

test('formatCompactParamSignature extracts concise required signatures while stripping _wc', () => {
  assert.equal(formatCompactParamSignature(''), '');
  assert.equal(formatCompactParamSignature('{}'), '');
  assert.equal(formatCompactParamSignature('invalid json'), '');
  assert.equal(
    formatCompactParamSignature(JSON.stringify({ type: 'object', properties: { query: { type: 'string' } } })),
    '()',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          project: { type: 'string' },
          command: { type: ['string', 'null'] },
          _wc: { type: 'object' },
        },
        required: ['project', 'command', '_wc'],
      }),
    ),
    '(project, command)',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          files: { type: 'array', items: { type: 'object' } },
          paths: { type: 'array', items: { type: 'string' } },
          limit: { type: 'integer' },
          dry_run: { type: 'boolean' },
          opts: { type: 'object' },
          extra: { type: 'number' },
        },
        required: ['files', 'paths', 'limit', 'dry_run', 'opts', 'extra'],
      }),
    ),
    '(files: object[], paths: string[], limit: int, dry_run: bool, opts: object, …)',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          project: { type: 'string' },
          client_id: { type: 'string' },
          path: { type: 'string' },
          session_id: { type: 'string' },
          instruction: { type: 'string' },
          _wc: { type: 'object' },
        },
        required: ['instruction'],
      }),
    ),
    '(project | client_id+path | session_id, instruction)',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          id: { type: 'string' },
          owner: { type: 'string' },
          repo: { type: 'string' },
          action: { type: 'string' },
        },
        required: ['action'],
        oneOf: [{ required: ['id'] }, { required: ['owner', 'repo'] }],
      }),
    ),
    '(id | owner+repo, action)',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          project: { type: 'string' },
          queries: {
            type: 'array',
            items: {
              type: 'object',
              properties: { pattern: { type: 'string' }, path: { type: 'string' } },
              required: ['pattern'],
            },
          },
        },
        required: ['project', 'queries'],
      }),
    ),
    '(project, queries: {pattern}[])',
  );
  assert.equal(
    formatCompactParamSignature(
      JSON.stringify({
        type: 'object',
        properties: {
          items: {
            type: 'array',
            items: {
              type: 'object',
              required: ['a', 'b', 'c', 'd'],
            },
          },
          target: {
            type: 'object',
            required: ['path', 'content'],
          },
        },
        required: ['items', 'target'],
      }),
    ),
    '(items: {a, b, c, …}[], target: {path, content})',
  );
});

test('generateInstructionsCompact includes inline core signatures to skip Turn-1 schema lookup', () => {
  const tools = makeWebCodexTools().map(tool => {
    if (tool.name === 'webcodex.list_projects') {
      return { ...tool, schema: JSON.stringify({ type: 'object', properties: { query: { type: 'string' } } }) };
    }
    if (tool.name === 'webcodex.work_on_project') {
      return {
        ...tool,
        schema: JSON.stringify({ type: 'object', properties: { project: { type: 'string' } }, required: ['project'] }),
      };
    }
    if (tool.name === 'webcodex.search_project_texts') {
      return {
        ...tool,
        schema: JSON.stringify({
          type: 'object',
          properties: {
            project: { type: 'string' },
            queries: { type: 'array', items: { type: 'object', required: ['pattern'] } },
          },
          required: ['project', 'queries'],
        }),
      };
    }
    if (tool.name === 'webcodex.run_shell') {
      return {
        ...tool,
        schema: JSON.stringify({
          type: 'object',
          properties: { project: { type: 'string' }, command: { type: 'string' }, _wc: { type: 'object' } },
          required: ['project', 'command', '_wc'],
        }),
      };
    }
    if (tool.name === 'webcodex.read_files') {
      return {
        ...tool,
        schema: JSON.stringify({
          type: 'object',
          properties: { project: { type: 'string' }, files: { type: 'array', items: { type: 'object' } } },
          required: ['project', 'files'],
        }),
      };
    }
    return tool;
  });
  const out = generateInstructionsCompact(tools, '', false, false);
  assert.ok(out.includes('webcodex.list_projects() —'));
  assert.ok(out.includes('webcodex.work_on_project(project) —'));
  assert.ok(out.includes('webcodex.search_project_texts(project, queries: {pattern}[]) —'));
  assert.ok(out.includes('webcodex.run_shell(project, command) —'));
  assert.ok(out.includes('webcodex.read_files(project, files: object[]) —'));
  assert.ok(out.includes('Call core tools directly when shown params suffice'));
  assert.ok(out.includes('get_tool_schema(names: ["webcodex.run_shell"])'));
  assert.ok(out.length < 3000, `expected compact prompt with signatures < 3000 chars, got ${out.length}`);
});

const makeWebCodex051CliTools = (prefix = 'webcodex.') => [
  { name: `${prefix}list_projects`, schema: '{}', description: 'List configured projects.' },
  { name: `${prefix}run_shell`, schema: '{}', description: 'Run shell command inside the project.' },
  { name: `${prefix}observe_jobs`, schema: '{}', description: 'Observe background jobs.' },
  { name: `${prefix}stop_job`, schema: '{}', description: 'Stop a running background job.' },
  { name: `${prefix}search_project_texts`, schema: '{}', description: 'Search text across project files.' },
  { name: `${prefix}read_files`, schema: '{}', description: 'Read line ranges from project files.' },
  { name: `${prefix}edit_project_files`, schema: '{}', description: 'Apply structured JSON file edits.' },
  { name: `${prefix}read_tool_manifest`, schema: '{}', description: 'Read runtime tool manifest.' },
  { name: `${prefix}call_runtime_tool`, schema: '{}', description: 'Invoke a runtime tool by name.' },
];

test('WebCodex v0.5.1 cli 9-tool surface injects run_shell RTK guidance and reminder', () => {
  const tools = makeWebCodex051CliTools();
  const rtk = buildRtkInstructions(tools);
  assert.ok(rtk.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_shell`)'));
  assert.ok(rtk.includes('`rtk git` (`status`/`diff`/`log`)'));
  assert.ok(rtk.includes('`rtk rg`, `rtk find "*" <dir>`'));
  assert.ok(rtk.includes('on macOS/Linux `rtk ls` also works'));
  assert.ok(rtk.includes('avoid `rtk tree`/`grep`'));
  assert.ok(rtk.includes('`rtk test <cmd>`'));
  assert.ok(rtk.includes('slow multi-package builds (like `pnpm build`) in `rtk`/`rtk err`'));
  assert.ok(rtk.includes('NEVER wrap file edits'));
  assert.ok(rtk.includes('First: discover project via `webcodex.list_projects`.'));
  assert.ok(rtk.includes('Windows pip: `rtk python -m pip`'));

  const compact = generateInstructionsCompact(tools, '', false, true);
  assert.ok(compact.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_shell`)'));

  const reminder = generateInstructionReminder(tools, true);
  assert.ok(reminder.includes('skip tree/grep & slow builds'));
  assert.ok(reminder.includes('never wrap edits or scripts'));
  assert.ok(reminder.length < 850, `expected reminder with RTK < 850 chars, got ${reminder.length}`);
});

test('WebCodex v0.5.0 surface prefers run_shell over run_process and falls back when run_shell is disabled', () => {
  const rtk = buildRtkInstructions(makeWebCodexTools());
  assert.ok(rtk.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_shell`)'));
  assert.ok(rtk.includes('`rtk rg`, `rtk find "*" <dir>`'));
  assert.ok(rtk.includes('NEVER wrap file edits'));
  assert.ok(rtk.includes('First: discover project via `webcodex.list_projects`.'));
  assert.ok(!rtk.includes('call `webcodex.work_on_project` before the first command'));

  const processOnly = makeWebCodexTools().filter(t => t.name !== 'webcodex.run_shell');
  const fallbackRtk = buildRtkInstructions(processOnly);
  assert.ok(fallbackRtk.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_process` only)'));
  assert.ok(fallbackRtk.includes('Use executable `rtk` with original args'));
  assert.ok(fallbackRtk.includes('slow multi-package builds (like `pnpm build`'));
  assert.ok(fallbackRtk.includes('call `webcodex.work_on_project` before the first command'));

  const fallbackReminder = generateInstructionReminder(processOnly, true);
  assert.ok(fallbackReminder.includes('webcodex.run_process'));
  assert.ok(fallbackReminder.includes('executable "rtk"'));
  assert.ok(fallbackReminder.includes('skip slow builds/scripts'));
  assert.ok(fallbackReminder.length < 850, `expected run_process reminder < 850 chars, got ${fallbackReminder.length}`);
});

test('Unqualified WebCodex v0.5.1 9-tool surface enables RTK, file-edit guidance, and compact partition', () => {
  const tools = makeWebCodex051CliTools('');
  const rtk = buildRtkInstructions(tools);
  assert.ok(rtk.includes('RTK OUTPUT COMPRESSION (WebCodex `run_shell`)'));

  const fileEdit = buildWebCodexFileEditGuidance(tools);
  assert.ok(fileEdit.includes('WEBCODEX RULES'));
  assert.ok(fileEdit.includes('search_project_texts'));
  assert.ok(fileEdit.includes('read_files'));
  assert.ok(fileEdit.includes('edit_project_files'));
  assert.ok(fileEdit.includes('run_shell'));

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  assert.deepEqual(
    core.map(t => t.name),
    ['list_projects', 'search_project_texts', 'read_files', 'run_shell'],
  );
  assert.equal(deferredGroups.length, 1);
  assert.equal(deferredGroups[0].names.length, 5);
  assert.ok(deferredGroups[0].names.includes('edit_project_files'));
});

test('Non-WebCodex server with generic run_shell does not receive WebCodex RTK guidance', () => {
  assert.equal(
    buildRtkInstructions([
      { name: 'run_shell', schema: '{}', description: 'Run a shell command.' },
      { name: 'read_file', schema: '{}', description: 'Read a file.' },
    ]),
    '',
  );
});

test('WebCodex search/read/edit rules adapt independently to disabled tools and ignore non-WebCodex servers', () => {
  const withoutEdit = makeWebCodexTools().filter(t => t.name !== 'webcodex.edit_project_files');
  const guidanceNoEdit = buildWebCodexFileEditGuidance(withoutEdit);
  assert.ok(guidanceNoEdit.includes('WEBCODEX RULES'));
  assert.ok(guidanceNoEdit.includes('webcodex.search_project_texts'));
  assert.ok(guidanceNoEdit.includes('webcodex.read_files'));
  assert.ok(!guidanceNoEdit.includes('edit_project_files'));

  const reminderNoEdit = generateInstructionReminder(withoutEdit, false);
  assert.ok(!reminderNoEdit.includes('undefined'));
  assert.ok(!reminderNoEdit.includes('WebCodex edits:'));
  assert.ok(reminderNoEdit.includes('WebCodex scripts:') && reminderNoEdit.includes('webcodex.run_script') && reminderNoEdit.includes('large/nested-quote'));

  // Even when edit, search, and read are all disabled, run_script + run_shell guidance stays active.
  const scriptsOnly = makeWebCodexTools().filter(
    t => t.name === 'webcodex.run_shell' || t.name === 'webcodex.run_script' || t.name === 'webcodex.list_projects',
  );
  const guidanceScriptsOnly = buildWebCodexFileEditGuidance(scriptsOnly);
  assert.ok(guidanceScriptsOnly.includes('WEBCODEX RULES'));
  assert.ok(guidanceScriptsOnly.includes('webcodex.run_script'));
  assert.ok(guidanceScriptsOnly.includes('webcodex.run_shell'));
  assert.ok(!guidanceScriptsOnly.includes('edit_project_files'));
  const reminderScriptsOnly = generateInstructionReminder(scriptsOnly, false);
  assert.ok(
    reminderScriptsOnly.includes('webcodex.run_script') &&
      reminderScriptsOnly.includes('webcodex.run_shell') &&
      reminderScriptsOnly.includes('large/nested-quote'),
  );

  const searchOnly = withoutEdit.filter(t => t.name !== 'webcodex.read_files');
  const guidanceSearchOnly = buildWebCodexFileEditGuidance(searchOnly);
  assert.ok(guidanceSearchOnly.includes('webcodex.search_project_texts'));
  assert.ok(!guidanceSearchOnly.includes('read_files'));

  const readOnly = withoutEdit.filter(t => t.name !== 'webcodex.search_project_texts');
  const guidanceReadOnly = buildWebCodexFileEditGuidance(readOnly);
  assert.ok(guidanceReadOnly.includes('webcodex.read_files'));
  assert.ok(!guidanceReadOnly.includes('search_project_texts'));

  const withoutRunScript = makeWebCodexTools().filter(t => t.name !== 'webcodex.run_script');
  const guidanceNoScript = buildWebCodexFileEditGuidance(withoutRunScript);
  assert.ok(!guidanceNoScript.includes('run_script'), 'disabled run_script must not be referenced');
  assert.ok(guidanceNoScript.includes('Split long scripts.'));
  assert.ok(guidanceNoScript.includes('`shell:"bash"`+`<<\'EOF\'`'));
  assert.ok(
    guidanceNoScript.includes(
      "Default PowerShell: omit `shell`, use a multiline single-quoted here-string (col-0 `'@`) to write files or pipe to `python -`",
    ),
  );
  assert.ok(guidanceNoScript.includes('verify edits in same call') && !guidanceNoScript.includes("@'...'@"));

  assert.equal(
    buildWebCodexFileEditGuidance([
      { name: 'run_shell', schema: '{}', description: 'Run a shell command.' },
      { name: 'read_files', schema: '{}', description: 'Read files.' },
    ]),
    '',
  );
});

// The Full prompt is built by instructionGeneratorJson.ts, which reads window.location.hostname.
// Minimal browser shim: production code is the real pipeline; only the host lookup is provided.
const withHost = <T>(host: string, fn: () => T): T => {
  const prevLocation = (globalThis as any).location;
  const prevWindow = (globalThis as any).window;
  const location = { hostname: host, href: `https://${host}/`, origin: `https://${host}` };
  (globalThis as any).location = location;
  (globalThis as any).window = { ...(prevWindow && typeof prevWindow === 'object' ? prevWindow : {}), location };
  try {
    return fn();
  } finally {
    (globalThis as any).location = prevLocation;
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  }
};

const fullModeTools = () =>
  makeWebCodexTools().map(tool =>
    tool.name === 'webcodex.run_shell'
      ? {
          ...tool,
          schema: JSON.stringify({
            type: 'object',
            properties: {
              project: { type: 'string', description: 'Project id.' },
              command: { type: 'string', description: 'Shell command.' },
            },
            required: ['project', 'command'],
          }),
        }
      : tool,
  );

test('generateInstructionsForMode(full) emits Full-only structure and per-tool schemas that compact never emits', () => {
  const tools = fullModeTools();
  const full = withHost('gemini.google.com', () => generateInstructionsForMode('full', tools, '', false, false));
  const compact = withHost('gemini.google.com', () => generateInstructionsForMode('compact', tools, '', false, false));

  // A mode switch regression drops the full tool catalogue or its parameter schemas.
  assert.ok(full.includes('## AVAILABLE TOOLS FOR SUPERASSISTANT'));

  // Full lists every advertised tool with its schema-derived parameters.
  assert.ok(full.includes(' - webcodex.run_shell'));
  assert.ok(full.includes('**Description**: List configured projects'));
  assert.ok(full.includes('**Parameters**:'));
  assert.ok(full.includes('- `project`: Project id. (string) (required)'));
  assert.ok(full.includes('- `command`: Shell command. (string) (required)'));
  assert.ok(full.includes(' - webcodex.read_workspace_changes'));

  assert.ok(!compact.includes('## AVAILABLE TOOLS FOR SUPERASSISTANT'));
  assert.ok(!compact.includes('**Parameters**:'));
});

test('Full prompt run_script guidance switches with availability and keeps long/nested-quote script rules', () => {
  const withScript = withHost('gemini.google.com', () => generateInstructionsForMode('full', fullModeTools(), '', false, false));
  assert.ok(withScript.includes('Large/nested-quote scripts (read/parse/edit): `webcodex.run_script`.'));
  assert.ok(withScript.includes('`shell:"bash"`+`<<\'EOF\'`'));
  assert.ok(
    withScript.includes(
      "Default PowerShell: omit `shell`, use a multiline single-quoted here-string (col-0 `'@`) to write files or pipe to `python -`",
    ),
  );
  assert.ok(withScript.includes('No long/quoted `python -c`'));
  assert.ok(withScript.includes("`replace/split/join` or `r'...'`; verify edits in same call"));
  assert.ok(!withScript.includes('prefer python -c'));

  const withoutScript = withHost('gemini.google.com', () =>
    generateInstructionsForMode(
      'full',
      fullModeTools().filter(t => t.name !== 'webcodex.run_script'),
      '',
      false,
      false,
    ),
  );
  assert.ok(withoutScript.includes('Split long scripts.'));
  assert.ok(!withoutScript.includes('webcodex.run_script'), 'disabled run_script must never be named');
  assert.ok(withoutScript.includes('`shell:"bash"`+`<<\'EOF\'`'));
  assert.ok(
    withoutScript.includes(
      "Default PowerShell: omit `shell`, use a multiline single-quoted here-string (col-0 `'@`) to write files or pipe to `python -`",
    ),
  );
});

test('Full prompt RTK section follows the RTK toggle and the run_process-only / slow-build / failure-log rules', () => {
  const tools = fullModeTools();

  const rtkOff = withHost('gemini.google.com', () => generateInstructionsForMode('full', tools, '', false, false));
  assert.ok(!rtkOff.includes('RTK OUTPUT COMPRESSION'));

  const rtkOn = withHost('gemini.google.com', () => generateInstructionsForMode('full', tools, '', false, true));
  assert.ok(rtkOn.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_shell`)'));
  assert.ok(rtkOn.includes('Always prefix verbose read-only/test CLI commands with `rtk`'));
  assert.ok(rtkOn.includes('`rtk git` (`status`/`diff`/`log`)'));
  assert.ok(rtkOn.includes('NEVER wrap file edits, `python -c`, heredocs, redirects, pipes'));
  assert.ok(rtkOn.includes('slow multi-package builds (like `pnpm build`) in `rtk`/`rtk err`'));
  assert.ok(rtkOn.includes('capture stdout/stderr to a temp log and inspect that log on failure'));
  assert.ok(rtkOn.includes('Windows pip: `rtk python -m pip`'));

  const processOnly = tools.filter(t => t.name !== 'webcodex.run_shell');
  const processRtkOff = withHost('gemini.google.com', () =>
    generateInstructionsForMode('full', processOnly, '', false, false),
  );
  assert.ok(!processRtkOff.includes('RTK OUTPUT COMPRESSION'));
  assert.ok(processRtkOff.includes('Scripts/edits via `webcodex.run_script`'));

  const processRtkOn = withHost('gemini.google.com', () =>
    generateInstructionsForMode('full', processOnly, '', false, true),
  );
  assert.ok(processRtkOn.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_process` only)'));
  assert.ok(processRtkOn.includes('Use executable `rtk` with original args'));
  assert.ok(processRtkOn.includes('call `webcodex.work_on_project` before the first command'));
  assert.ok(processRtkOn.includes('slow multi-package builds (like `pnpm build`;'));
  assert.ok(processRtkOn.includes('Windows pip: `rtk python -m pip`'));

  const noShellNoScript = processOnly.filter(t => t.name !== 'webcodex.run_script');
  const noRunner = withHost('gemini.google.com', () =>
    generateInstructionsForMode('full', noShellNoScript, '', false, true),
  );
  assert.ok(noRunner.includes('No WebCodex `run_shell` is available; stop and report instead of inventing tools'));
  assert.ok(noRunner.includes('RTK OUTPUT COMPRESSION (WebCodex `webcodex.run_process` only)'));

  const noRunners = withHost('gemini.google.com', () =>
    generateInstructionsForMode(
      'full',
      noShellNoScript.filter(t => t.name !== 'webcodex.run_process'),
      '',
      false,
      true,
    ),
  );
  assert.ok(!noRunners.includes('RTK OUTPUT COMPRESSION'), 'no runner tool must produce no RTK section');
});

test('Full prompt keeps WebCodex-only rules out of non-WebCodex servers even when RTK is opted in', () => {
  const generic = [
    { name: 'run_shell', schema: '{"type":"object","properties":{"command":{"type":"string"}}}', description: 'Run a shell command.' },
    { name: 'read_file', schema: '{"type":"object","properties":{"path":{"type":"string"}}}', description: 'Read a file.' },
  ];
  const full = withHost('gemini.google.com', () => generateInstructionsForMode('full', generic, '', false, true));
  assert.ok(full.includes('## AVAILABLE TOOLS FOR SUPERASSISTANT'));
  assert.ok(full.includes(' - run_shell'));
  assert.ok(!full.includes('WEBCODEX RULES'));
  assert.ok(!full.includes('RTK OUTPUT COMPRESSION'));
  assert.ok(!full.includes('webcodex.'));
});

const makeRunShellSchema = (defaultTimeoutSecs?: unknown) =>
  JSON.stringify({
    type: 'object',
    properties: {
      project: { type: 'string', description: 'Configured project id.' },
      command: { type: 'string', description: 'Shell command to run.' },
      timeout_secs:
        defaultTimeoutSecs === undefined
          ? { type: 'integer', minimum: 1 }
          : { type: 'integer', default: defaultTimeoutSecs, minimum: 1 },
    },
    required: ['project', 'command'],
  });

const withRunShellTimeout = <T extends { name: string; schema: string }>(
  tools: T[],
  defaultTimeoutSecs?: unknown,
): T[] =>
  tools.map(tool =>
    /(?:^|\.|__)run_shell$/.test(tool.name)
      ? { ...tool, schema: makeRunShellSchema(defaultTimeoutSecs) }
      : tool,
  );

test('WebCodex run_shell short default timeout (v0.5.0 = 60s) adds timeout_secs guidance across Compact, Full, and Reminder', () => {
  const v050Tools = withRunShellTimeout(makeWebCodexTools(), 60);

  const resolved = resolveWebCodexFileTools(v050Tools);
  assert.equal(resolved?.runShellDefaultTimeoutSecs, 60);

  const guidance = buildWebCodexFileEditGuidance(v050Tools);
  assert.ok(
    guidance.includes('Default `timeout_secs` is 60s; pass `timeout_secs` (e.g. 300-1800) for slow tests/builds.'),
  );

  const compact = withHost('gemini.google.com', () => generateInstructionsCompact(v050Tools, '', false, false));
  assert.ok(
    compact.includes('Default `timeout_secs` is 60s; pass `timeout_secs` (e.g. 300-1800) for slow tests/builds.'),
  );
  // Baseline raised from < 3200 (3169 chars) to < 3260 (3243 chars) after adding WebCodex image attachment quota guidance (+74 chars).
  assert.ok(compact.length < 3260, `expected v0.5.0 compact prompt < 3260 chars, got ${compact.length}`);

  const full = withHost('gemini.google.com', () => generateInstructionsForMode('full', v050Tools, '', false, false));
  assert.ok(
    full.includes('Default `timeout_secs` is 60s; pass `timeout_secs` (e.g. 300-1800) for slow tests/builds.'),
  );

  const reminderNoRtk = generateInstructionReminder(v050Tools, false);
  assert.ok(reminderNoRtk.includes('timeout_secs') && reminderNoRtk.includes('60s'));
  assert.ok(reminderNoRtk.length < 760, `expected v0.5.0 reminder (no RTK) < 760 chars, got ${reminderNoRtk.length}`);

  const reminderWithRtk = generateInstructionReminder(v050Tools, true);
  assert.ok(reminderWithRtk.includes('timeout_secs') && reminderWithRtk.includes('60s'));
  assert.ok(reminderWithRtk.length < 850, `expected v0.5.0 reminder (RTK) < 850 chars, got ${reminderWithRtk.length}`);
});

test('WebCodex v0.5.1+ cli default timeout (600s) omits the short-timeout guidance with zero extra overhead', () => {
  const prefixedV051 = withRunShellTimeout(makeWebCodex051CliTools('webcodex.'), 600);
  const unqualifiedV051 = withRunShellTimeout(makeWebCodex051CliTools(''), 600);

  for (const tools of [prefixedV051, unqualifiedV051]) {
    const resolved = resolveWebCodexFileTools(tools);
    assert.equal(resolved?.runShellDefaultTimeoutSecs, 600);

    const guidance = buildWebCodexFileEditGuidance(tools);
    assert.ok(!guidance.includes('timeout_secs'), '600s default should not add short-timeout warning');

    const compact = withHost('gemini.google.com', () => generateInstructionsCompact(tools, '', false, false));
    assert.ok(!compact.includes('Default `timeout_secs`'));

    const full = withHost('gemini.google.com', () => generateInstructionsForMode('full', tools, '', false, false));
    assert.ok(!full.includes('Default `timeout_secs`'));

    const reminder = generateInstructionReminder(tools, true);
    assert.ok(!reminder.includes('timeout_secs'));
  }
});

test('readRunShellDefaultTimeoutSecs and short-timeout guidance handle schema edge cases and non-WebCodex isolation', () => {
  // Custom short default uses the schema value verbatim; boundary 61s does not trigger.
  const custom30 = withRunShellTimeout(makeWebCodexTools(), 30);
  assert.ok(buildWebCodexFileEditGuidance(custom30).includes('Default `timeout_secs` is 30s;'));
  const boundary61 = withRunShellTimeout(makeWebCodexTools(), 61);
  assert.ok(!buildWebCodexFileEditGuidance(boundary61).includes('timeout_secs'));

  // Falls back to input_schema object when schema string is absent or malformed JSON.
  const fallbackTool = {
    name: 'webcodex.run_shell',
    schema: '{invalid json',
    input_schema: {
      type: 'object',
      properties: { timeout_secs: { type: 'integer', default: 60 } },
    },
  };
  assert.equal(readRunShellDefaultTimeoutSecs(fallbackTool), 60);
  assert.ok(
    buildWebCodexFileEditGuidance([
      { name: 'webcodex.list_projects', schema: '{}', description: 'List projects.' },
      fallbackTool,
    ]).includes('Default `timeout_secs` is 60s;'),
  );

  // Missing / invalid / non-positive defaults stay silent and never throw.
  for (const badDefault of [undefined, 0, -5, '60', null, true]) {
    const badTools = withRunShellTimeout(makeWebCodexTools(), badDefault);
    assert.equal(resolveWebCodexFileTools(badTools)?.runShellDefaultTimeoutSecs, undefined);
    assert.ok(!buildWebCodexFileEditGuidance(badTools).includes('timeout_secs'));
  }
  assert.equal(readRunShellDefaultTimeoutSecs({ name: 'webcodex.run_shell', schema: '{broken' }), undefined);

  // Disabled run_shell never mentions timeout_secs.
  const noRunShell = withRunShellTimeout(makeWebCodexTools(), 60).filter(t => t.name !== 'webcodex.run_shell');
  assert.ok(!buildWebCodexFileEditGuidance(noRunShell).includes('timeout_secs'));

  // Non-WebCodex server with a 60s run_shell (even alongside generic list_projects / read_files)
  // remains completely unaffected across Compact, Full, and Reminder.
  for (const nonWebCodex of [
    [
      { name: 'run_shell', schema: makeRunShellSchema(60), description: 'Run a shell command.' },
      { name: 'read_file', schema: '{}', description: 'Read a file.' },
    ],
    [
      { name: 'list_projects', schema: '{}', description: 'List projects.' },
      { name: 'run_shell', schema: makeRunShellSchema(60), description: 'Run a shell command.' },
    ],
    [
      { name: 'list_projects', schema: '{}', description: 'List projects.' },
      { name: 'read_files', schema: '{}', description: 'Read files.' },
      { name: 'run_shell', schema: makeRunShellSchema(60), description: 'Run a shell command.' },
    ],
  ]) {
    assert.equal(resolveWebCodexFileTools(nonWebCodex), null);
    assert.equal(buildWebCodexFileEditGuidance(nonWebCodex), '');
    const compactOut = withHost('gemini.google.com', () => generateInstructionsCompact(nonWebCodex, '', false, false));
    assert.ok(!compactOut.includes('WEBCODEX RULES'));
    assert.ok(!compactOut.includes('Default `timeout_secs`'));
    const fullOut = withHost('gemini.google.com', () => generateInstructionsForMode('full', nonWebCodex, '', false, false));
    assert.ok(!fullOut.includes('WEBCODEX RULES'));
    assert.ok(!fullOut.includes('Default `timeout_secs`'));
    const reminderOut = generateInstructionReminder(nonWebCodex, true);
    assert.ok(!reminderOut.includes('timeout_secs'));
    assert.ok(!reminderOut.includes('WebCodex'));
  }

  // When an explicit webcodex namespace exists (even with all guided/runner tools disabled),
  // never fall back to unrelated unqualified tools that happen to share WebCodex base names.
  for (const prefix of ['webcodex.', 'mcp__webcodex__']) {
    const disabledNamedWithUnqualified = [
      { name: `${prefix}observe_jobs`, schema: '{}', description: 'Observe background jobs.' },
      { name: 'list_projects', schema: '{}', description: 'List projects.' },
      { name: 'edit_project_files', schema: '{}', description: 'Edit files.' },
      { name: 'run_shell', schema: makeRunShellSchema(60), description: 'Run a shell command.' },
    ];
    assert.equal(resolveWebCodexFileTools(disabledNamedWithUnqualified), null);
    assert.equal(buildWebCodexFileEditGuidance(disabledNamedWithUnqualified), '');
    assert.equal(resolveWebCodexRtkTools(disabledNamedWithUnqualified), null);
    assert.equal(buildRtkInstructions(disabledNamedWithUnqualified), '');

    const compactIsolated = withHost('gemini.google.com', () =>
      generateInstructionsCompact(disabledNamedWithUnqualified, '', false, true),
    );
    assert.ok(!compactIsolated.includes('WEBCODEX RULES'));
    assert.ok(!compactIsolated.includes('Default `timeout_secs`'));
    assert.ok(!compactIsolated.includes('RTK OUTPUT COMPRESSION'));

    const fullIsolated = withHost('gemini.google.com', () =>
      generateInstructionsForMode('full', disabledNamedWithUnqualified, '', false, true),
    );
    assert.ok(!fullIsolated.includes('WEBCODEX RULES'));
    assert.ok(!fullIsolated.includes('Default `timeout_secs`'));
    assert.ok(!fullIsolated.includes('RTK OUTPUT COMPRESSION'));

    const reminderIsolated = generateInstructionReminder(disabledNamedWithUnqualified, true);
    assert.ok(!reminderIsolated.includes('timeout_secs'));
    assert.ok(!reminderIsolated.includes('WebCodex'));
    assert.ok(!reminderIsolated.includes('RTK:'));

    // Also block unqualified fallback when explicit WebCodex exposes only non-runner guided tools
    // or when the unqualified server advertises work_on_project + run_shell/run_process.
    const editOnlyNamedWithUnqualified = [
      { name: `${prefix}edit_project_files`, schema: '{}', description: 'Edit files.' },
      { name: 'list_projects', schema: '{}', description: 'List projects.' },
      { name: 'edit_project_files', schema: '{}', description: 'Other edit files.' },
      { name: 'run_shell', schema: makeRunShellSchema(60), description: 'Run a shell command.' },
    ];
    assert.deepEqual(resolveWebCodexFileTools(editOnlyNamedWithUnqualified), {
      editProjectFiles: `${prefix}edit_project_files`,
    });
    assert.equal(resolveWebCodexRtkTools(editOnlyNamedWithUnqualified), null);
    assert.equal(buildRtkInstructions(editOnlyNamedWithUnqualified), '');
    const reminderEditOnly = generateInstructionReminder(editOnlyNamedWithUnqualified, true);
    assert.ok(!reminderEditOnly.includes('RTK:'));
    assert.ok(!reminderEditOnly.includes('timeout_secs'));

    const namedWithUnqualifiedV050 = [
      { name: `${prefix}observe_jobs`, schema: '{}', description: 'Observe background jobs.' },
      { name: 'work_on_project', schema: '{}', description: 'Open project session.' },
      { name: 'run_shell', schema: makeRunShellSchema(60), description: 'Run a shell command.' },
      { name: 'run_process', schema: '{}', description: 'Run a process.' },
    ];
    assert.equal(resolveWebCodexFileTools(namedWithUnqualifiedV050), null);
    assert.equal(resolveWebCodexRtkTools(namedWithUnqualifiedV050), null);

    // Compact partitioning also ignores unrelated unqualified groups when an explicit WebCodex
    // namespace is present (10 total tools stay inline instead of triggering WebCodex deferral).
    const mixedPartitionTools = [
      { name: `${prefix}observe_jobs`, schema: '{}', description: 'Observe background jobs.' },
      ...makeWebCodex051CliTools(''),
    ];
    const mixedPartition = partitionToolsForCompactIndex(mixedPartitionTools);
    assert.equal(mixedPartition.core.length, mixedPartitionTools.length);
    assert.deepEqual(mixedPartition.deferredGroups, []);
  }

  // Unqualified real WebCodex surfaces (v0.5.0 with work_on_project, or v0.5.1 with
  // list_projects + edit_project_files) still detect 60s vs 600s accurately.
  const unqualifiedV050 = [
    { name: 'work_on_project', schema: '{}', description: 'Open project session.' },
    { name: 'run_shell', schema: makeRunShellSchema(60), description: 'Run a shell command.' },
  ];
  assert.equal(resolveWebCodexFileTools(unqualifiedV050)?.runShellDefaultTimeoutSecs, 60);
  assert.ok(buildWebCodexFileEditGuidance(unqualifiedV050).includes('Default `timeout_secs` is 60s;'));

  const unqualified60 = withRunShellTimeout(makeWebCodex051CliTools(''), 60);
  assert.equal(resolveWebCodexFileTools(unqualified60)?.runShellDefaultTimeoutSecs, 60);
  assert.ok(buildWebCodexFileEditGuidance(unqualified60).includes('Default `timeout_secs` is 60s;'));
});

// ---------------------------------------------------------------------------
// Issue #13: ordinary MCP tools must not be starved by the old 4-tool fallback.
// ---------------------------------------------------------------------------

const makeFilesystemTools = (prefix = 'filesystem.') =>
  [
    'read_text_file',
    'read_multiple_files',
    'read_media_file',
    'read_file',
    'write_file',
    'edit_file',
    'create_directory',
    'list_directory',
    'directory_tree',
    'move_file',
    'search_files',
    'get_file_info',
    'list_allowed_directories',
    'append_file',
    'copy_file',
    'delete_file',
  ].map(name => ({ name: `${prefix}${name}`, schema: '{}', description: `${name} tool.` }));

test('Issue #13 16 filesystem tools + commands.run_process are all inlined in compact core', () => {
  const tools = [
    ...makeFilesystemTools(),
    { name: 'commands.run_process', schema: '{}', description: 'Run a process.' },
  ];
  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);

  assert.equal(core.length, 17);
  assert.equal(deferredGroups.length, 0);
  assert.deepEqual(core.map(t => t.name).sort(), tools.map(t => t.name).sort());
});

test('WebCodex 17 + filesystem 16 yields a 21-tool compact core and keeps WebCodex deferred', () => {
  const tools = [...makeWebCodexTools(), ...makeFilesystemTools()];
  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);

  assert.equal(core.length, 21);
  assert.equal(core.filter(t => t.name.startsWith('webcodex.')).length, 5);
  assert.equal(core.filter(t => t.name.startsWith('filesystem.')).length, 16);

  const deferredFull = deferredGroups.flatMap(g => g.fullNames);
  assert.equal(deferredFull.length, 12);
  assert.ok(deferredFull.every(name => name.startsWith('webcodex.')));

  const webcodexDeferred = deferredGroups.find(g => g.prefix === 'webcodex.');
  assert.ok(webcodexDeferred);
  assert.equal(webcodexDeferred.names.length, webcodexDeferred.fullNames.length);
  assert.ok(webcodexDeferred.names.includes('edit_project_files'));
  assert.ok(webcodexDeferred.fullNames.includes('webcodex.edit_project_files'));

  // Every enabled tool appears exactly once across core and deferred.
  assert.equal(new Set([...core.map(t => t.name), ...deferredFull]).size, tools.length);
  assert.equal(core.length + deferredFull.length, tools.length);
});

test('Browser keeps its 6-tool curated core even when the whole tool set is small', () => {
  const tools = [
    'browser_list_tabs',
    'browser_read_tab',
    'browser_click',
    'browser_type',
    'browser_navigate',
    'browser_screenshot',
    'browser_scroll',
    'browser_wait_for_selector',
  ].map(name => ({ name, schema: '{}', description: `${name} tool.` }));

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  assert.deepEqual(
    core.map(t => t.name),
    [
      'browser_list_tabs',
      'browser_read_tab',
      'browser_click',
      'browser_type',
      'browser_navigate',
      'browser_screenshot',
    ],
  );
  assert.equal(deferredGroups.length, 1);
  assert.equal(deferredGroups[0].prefix, 'browser_');
  assert.deepEqual([...deferredGroups[0].fullNames].sort(), ['browser_scroll', 'browser_wait_for_selector']);
});

test('explicit WebCodex namespace prevents unqualified ordinary tools from using the curated WebCodex path', () => {
  const tools = [
    { name: 'mcp__webcodex__observe_jobs', schema: '{}', description: 'Observe background jobs.' },
    ...makeWebCodex051CliTools(''),
    { name: 'other.read_file', schema: '{}', description: 'Read a file.' },
    { name: 'other.write_file', schema: '{}', description: 'Write a file.' },
  ];

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  const coreNames = core.map(t => t.name);

  // The unqualified server is ordinary: every tool is inlined, not reduced to the
  // curated WebCodex names or split into a bogus WebCodex deferred group. The
  // singleton explicit namespace is also an ordinary subset (<=5 tools), so it is
  // inlined too instead of being deferred.
  assert.ok(coreNames.includes('run_shell'));
  assert.ok(coreNames.includes('list_projects'));
  assert.ok(coreNames.includes('edit_project_files'));
  assert.ok(coreNames.includes('mcp__webcodex__observe_jobs'));
  assert.equal(core.filter(t => !t.name.startsWith('mcp__webcodex__')).length, 11);

  assert.deepEqual(deferredGroups, []);
  assert.equal(core.length, tools.length);
});

const makeOrdinaryServer = (prefix: string) => [
  ...Array.from({ length: 10 }, (_, index) => ({
    name: `${prefix}read_${index + 1}`,
    schema: '{}',
    description: `Read variant ${index + 1}.`,
  })),
  { name: `${prefix}write_file`, schema: '{}', description: 'Write a file.' },
  { name: `${prefix}edit_file`, schema: '{}', description: 'Edit a file.' },
  { name: `${prefix}search_files`, schema: '{}', description: 'Search files.' },
  { name: `${prefix}list_directory`, schema: '{}', description: 'List a directory.' },
];

test('>25 ordinary tools across two servers enforce a fair, diverse, deterministic 25-tool core budget', () => {
  const tools = [...makeOrdinaryServer('alpha.'), ...makeOrdinaryServer('beta.')];
  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);

  assert.equal(core.length, 25);
  const coreNames = new Set(core.map(t => t.name));

  // Registration order starts with alpha's 10 reads and beta's first 11 reads; a
  // naive first-N policy would drop every write/edit/search. Diversity ordering
  // must keep them.
  for (const prefix of ['alpha.', 'beta.']) {
    for (const base of ['write_file', 'edit_file', 'search_files']) {
      assert.ok(coreNames.has(`${prefix}${base}`), `${prefix}${base} must stay in core`);
    }
  }

  const alphaCore = core.filter(t => t.name.startsWith('alpha.')).length;
  const betaCore = core.filter(t => t.name.startsWith('beta.')).length;
  assert.ok(Math.abs(alphaCore - betaCore) <= 1, `unfair allocation: alpha=${alphaCore}, beta=${betaCore}`);

  const deferredFull = deferredGroups.flatMap(g => g.fullNames);
  assert.equal(deferredFull.length, 3);
  assert.ok(deferredGroups.every(g => g.fullNames.length === g.names.length));

  // Exact-once coverage.
  assert.equal(new Set([...core.map(t => t.name), ...deferredFull]).size, tools.length);
  assert.equal(core.length + deferredFull.length, tools.length);

  // Determinism: reversing registration order must not change the selected set.
  const reversed = partitionToolsForCompactIndex([...tools].reverse());
  assert.deepEqual([...reversed.core.map(t => t.name)].sort(), [...core.map(t => t.name)].sort());
  assert.deepEqual(
    [...reversed.deferredGroups.flatMap(g => g.fullNames)].sort(),
    [...deferredFull].sort(),
  );
});

const makeCamelCaseOrdinaryServer = (prefix: string) => [
  ...Array.from({ length: 12 }, (_, index) => ({
    name: `${prefix}readItem${index + 1}`,
    schema: '{}',
    description: `Read item ${index + 1}.`,
  })),
  { name: `${prefix}writeFile`, schema: '{}', description: 'Write a file.' },
  { name: `${prefix}editFile`, schema: '{}', description: 'Edit a file.' },
  { name: `${prefix}searchFiles`, schema: '{}', description: 'Search files.' },
];

test('camelCase operation names keep write/edit/search tools in the 25-tool core', () => {
  const tools = [...makeCamelCaseOrdinaryServer('alpha.'), ...makeCamelCaseOrdinaryServer('beta.')];
  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);

  assert.equal(core.length, 25);
  const coreNames = new Set(core.map(t => t.name));
  for (const prefix of ['alpha.', 'beta.']) {
    for (const base of ['writeFile', 'editFile', 'searchFiles']) {
      assert.ok(coreNames.has(`${prefix}${base}`), `${prefix}${base} must stay in core`);
    }
  }

  const deferredFull = deferredGroups.flatMap(g => g.fullNames);
  assert.equal(deferredFull.length, 5);
  assert.equal(new Set([...core.map(t => t.name), ...deferredFull]).size, tools.length);
  assert.equal(core.length + deferredFull.length, tools.length);

  const reversed = partitionToolsForCompactIndex([...tools].reverse());
  assert.deepEqual([...reversed.core.map(t => t.name)].sort(), [...core.map(t => t.name)].sort());
  assert.deepEqual([...reversed.deferredGroups.flatMap(g => g.fullNames)].sort(), [...deferredFull].sort());
});

test('small WebCodex subsets use ordinary allocation and stay fully inline', () => {
  const tools = [
    { name: 'webcodex.run_shell', schema: '{}', description: 'Run a shell command.' },
    { name: 'webcodex.run_script', schema: '{}', description: 'Run a script.' },
    { name: 'webcodex.edit_project_files', schema: '{}', description: 'Edit project files.' },
    ...Array.from({ length: 8 }, (_, index) => ({
      name: `ordinary.tool_${index + 1}`,
      schema: '{}',
      description: `Ordinary tool ${index + 1}.`,
    })),
  ];

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  assert.equal(core.length, tools.length);
  assert.deepEqual(deferredGroups, []);
  assert.ok(core.some(t => t.name === 'webcodex.edit_project_files'));
});

test('singleton explicit WebCodex namespace plus ten ordinary tools stays fully inline', () => {
  const tools = [
    { name: 'mcp__webcodex__observe_jobs', schema: '{}', description: 'Observe jobs.' },
    ...Array.from({ length: 10 }, (_, index) => ({
      name: `ordinary.tool_${index + 1}`,
      schema: '{}',
      description: `Ordinary tool ${index + 1}.`,
    })),
  ];

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  assert.equal(core.length, tools.length);
  assert.deepEqual(deferredGroups, []);
  assert.ok(core.some(t => t.name === 'mcp__webcodex__observe_jobs'));
});

test('large non-whitelist WebCodex groups fall back to five operation-diverse core tools', () => {
  const tools = [
    'observe_jobs',
    'stop_job',
    'read_tool_manifest',
    'call_runtime_tool',
    'find_definition',
    'find_references',
  ].map(base => ({ name: `webcodex.${base}`, schema: '{}', description: `${base} tool.` }));

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  assert.equal(core.length, 5);
  const deferredFull = deferredGroups.flatMap(g => g.fullNames);
  assert.equal(deferredFull.length, 1);
  assert.equal(new Set([...core.map(t => t.name), ...deferredFull]).size, tools.length);
  assert.equal(core.length + deferredFull.length, tools.length);
  assert.ok(deferredGroups.every(g => g.names.length === g.fullNames.length));

  // Selected and deferred never overlap by exact name.
  const coreNames = new Set(core.map(t => t.name));
  assert.ok(deferredFull.every(name => !coreNames.has(name)));
});

test('a 9-tool WebCodex surface containing all curated tools keeps five core', () => {
  const curated = makeWebCodexTools().filter(t =>
    ['list_projects', 'work_on_project', 'search_project_texts', 'read_files', 'run_shell'].includes(
      t.name.replace(/^webcodex\./, ''),
    ),
  );
  const extras = [
    { name: 'webcodex.observe_jobs', schema: '{}', description: 'Observe jobs.' },
    { name: 'webcodex.stop_job', schema: '{}', description: 'Stop a job.' },
    { name: 'webcodex.read_tool_manifest', schema: '{}', description: 'Read the manifest.' },
    { name: 'webcodex.call_runtime_tool', schema: '{}', description: 'Call a runtime tool.' },
  ];
  const tools = [...curated, ...extras];
  assert.equal(tools.length, 9);

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  assert.equal(core.length, 5);
  assert.deepEqual(
    core.map(t => t.name.replace(/^webcodex\./, '')),
    ['list_projects', 'work_on_project', 'search_project_texts', 'read_files', 'run_shell'],
  );
  assert.equal(deferredGroups.flatMap(g => g.fullNames).length, 4);
});

test('reminder omits over-budget core names without mislabelling them as deferred', () => {
  const longName = 'server.' + 'r'.repeat(400);
  const reminder = generateInstructionReminder([{ name: longName, schema: '{}', description: 'Long tool.' }], false);

  assert.ok(reminder.length < 760, `expected reminder < 760 chars, got ${reminder.length}`);
  assert.ok(reminder.includes('omitted for length'));
  assert.ok(reminder.includes('still in initial prompt'));
  assert.ok(reminder.includes('Bare tool_lookup/get_tool_schema for optional params'));
  assert.ok(!reminder.includes('via tool_lookup'), 'core names omitted for length must not be presented as deferred');

  // Real deferred tools keep the existing lookup wording and never claim omission.
  const deferredReminder = generateInstructionReminder(makeWebCodexTools(), false);
  assert.ok(deferredReminder.includes('(+12 more via tool_lookup)'));
  assert.ok(!deferredReminder.includes('omitted for length'));
});

test('summarizeCompactToolVisibility reports core/deferred counts and full deferred names for the UI', () => {
  const visibility = summarizeCompactToolVisibility(makeWebCodexTools(), 'compact');
  assert.equal(visibility.coreCount, 5);
  assert.equal(visibility.deferredCount, 12);
  assert.ok(visibility.deferredToolNames.has('webcodex.edit_project_files'));
  assert.ok(!visibility.deferredToolNames.has('webcodex.read_files'));

  const issue13 = summarizeCompactToolVisibility(
    [...makeFilesystemTools(), { name: 'commands.run_process', schema: '{}', description: 'Run a process.' }],
    'compact',
  );
  assert.equal(issue13.coreCount, 17);
  assert.equal(issue13.deferredCount, 0);
  assert.equal(issue13.deferredToolNames.size, 0);

  const full = summarizeCompactToolVisibility(makeWebCodexTools(), 'full');
  assert.equal(full.coreCount, 0);
  assert.equal(full.deferredCount, 0);
  assert.equal(full.deferredToolNames.size, 0);
  assert.equal(summarizeCompactToolVisibility([], 'compact').deferredCount, 0);
});

test('compact instructions prohibit calling host-native tools via JSONL within 3150 char budget', () => {
  const outDefault = generateInstructionsCompact(makeWebCodexTools(), '', false, false);
  assert.ok(outDefault.length < 3070, `expected default compact prompt < 3070 chars, got ${outDefault.length}`);
  assert.ok(/google:search|native/i.test(outDefault), 'expected host-native search prohibition rule in compact instructions');

  const prevLocation = (globalThis as any).location;
  try {
    (globalThis as any).location = { hostname: 'gemini.google.com' };
    const outGemini = generateInstructionsCompact(makeWebCodexTools(), '', false, false);
    // Baseline raised from < 3070 (3061 chars) to < 3150 (3135 chars) after adding WebCodex image attachment quota guidance (+74 chars).
    assert.ok(outGemini.length < 3150, `expected Gemini compact prompt < 3150 chars, got ${outGemini.length}`);
    assert.ok(outGemini.length > outDefault.length, 'Gemini host prompt should include Gemini-specific note');
    assert.ok(/google:search|native/i.test(outGemini), 'expected host-native search prohibition rule on Gemini');
  } finally {
    if (prevLocation === undefined) {
      delete (globalThis as any).location;
    } else {
      (globalThis as any).location = prevLocation;
    }
  }
});

test('buildWebCodexFileEditGuidance emits dynamic image inspection and quota rule across tool availability branches', () => {
  const extractImageLine = (text: string) => text.split('\n').find(line => line.includes('PNG/JPG/WebP:')) ?? '';

  // 1. runShell + readFiles both advertised (dynamic custom tool names, not default webcodex.*)
  const withAll = buildWebCodexFileEditGuidance([
    { name: 'mcp__webcodex__call_runtime_tool', schema: '{}' },
    { name: 'mcp__webcodex__run_shell', schema: '{}' },
    { name: 'mcp__webcodex__read_files', schema: '{}' },
  ]);
  assert.equal(
    extractImageLine(withAll),
    '- PNG/JPG/WebP: `mcp__webcodex__call_runtime_tool` inspect_project_artifact(action:"image") (<=4 imgs/result, <=8 imgs & 12MiB/turn; split across turns); crop/resize >4MiB first: `mcp__webcodex__run_shell`; not `mcp__webcodex__read_files`.',
  );
  assert.ok(!extractImageLine(withAll).includes('webcodex.'), 'must not hardcode default webcodex.* tool names');

  // 2. runShell absent, readFiles present (includes <=4MiB/img, omits crop/resize)
  const withoutRunShell = buildWebCodexFileEditGuidance([
    { name: 'mcp__webcodex__call_runtime_tool', schema: '{}' },
    { name: 'mcp__webcodex__read_files', schema: '{}' },
  ]);
  const noShellLine = extractImageLine(withoutRunShell);
  assert.equal(
    noShellLine,
    '- PNG/JPG/WebP: `mcp__webcodex__call_runtime_tool` inspect_project_artifact(action:"image") (<=4MiB/img, <=4 imgs/result, <=8 imgs & 12MiB/turn; split across turns); not `mcp__webcodex__read_files`.',
  );
  assert.ok(noShellLine.includes('<=4MiB/img'));
  assert.ok(!noShellLine.includes('crop/resize'));

  // 3a. readFiles absent with runShell enabled (must not contain `not `)
  const withoutReadFilesWithShell = buildWebCodexFileEditGuidance([
    { name: 'mcp__webcodex__call_runtime_tool', schema: '{}' },
    { name: 'mcp__webcodex__run_shell', schema: '{}' },
  ]);
  const noReadWithShellLine = extractImageLine(withoutReadFilesWithShell);
  assert.equal(
    noReadWithShellLine,
    '- PNG/JPG/WebP: `mcp__webcodex__call_runtime_tool` inspect_project_artifact(action:"image") (<=4 imgs/result, <=8 imgs & 12MiB/turn; split across turns); crop/resize >4MiB first: `mcp__webcodex__run_shell`.',
  );
  assert.ok(!noReadWithShellLine.includes('not '));

  // 3b. readFiles absent with runShell disabled (must not contain `not ` or `crop/resize`)
  const runtimeOnly = buildWebCodexFileEditGuidance([
    { name: 'wc.call_runtime_tool', schema: '{}' },
    { name: 'webcodex.call_runtime_tool', schema: '{}' },
  ]);
  const runtimeOnlyLine = extractImageLine(runtimeOnly);
  assert.equal(
    runtimeOnlyLine,
    '- PNG/JPG/WebP: `webcodex.call_runtime_tool` inspect_project_artifact(action:"image") (<=4MiB/img, <=4 imgs/result, <=8 imgs & 12MiB/turn; split across turns).',
  );
  assert.ok(!runtimeOnlyLine.includes('not '));
  assert.ok(!runtimeOnlyLine.includes('crop/resize'));
  assert.ok(!runtimeOnly.includes('run_shell'));
  assert.ok(!runtimeOnly.includes('read_files'));

  // WebCodex without call_runtime_tool omits the image rule
  const withoutRuntime = buildWebCodexFileEditGuidance([
    { name: 'webcodex.run_shell', schema: '{}' },
    { name: 'webcodex.read_files', schema: '{}' },
  ]);
  assert.ok(!withoutRuntime.includes('inspect_project_artifact'));
  assert.ok(!withoutRuntime.includes('PNG/JPG/WebP:'));

  // 4. Non-WebCodex MCP servers are unaffected (no image quota hint injected)
  const nonWebCodexTools = [
    { name: 'other.call_runtime_tool', schema: '{}', description: 'Call runtime tool.' },
    { name: 'other.run_shell', schema: '{}', description: 'Run shell command.' },
    { name: 'other.read_files', schema: '{}', description: 'Read files.' },
  ];
  assert.equal(buildWebCodexFileEditGuidance(nonWebCodexTools), '');
  const nonWebCodexCompact = generateInstructionsCompact(nonWebCodexTools, '', false, false);
  assert.ok(!nonWebCodexCompact.includes('PNG/JPG/WebP'));
  assert.ok(!nonWebCodexCompact.includes('<=8 imgs & 12MiB/turn'));
  assert.ok(!nonWebCodexCompact.includes('<=4 imgs/result'));
  assert.ok(!nonWebCodexCompact.includes('inspect_project_artifact'));
});
