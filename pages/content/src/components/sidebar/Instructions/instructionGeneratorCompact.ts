// pages/content/src/components/sidebar/Instructions/instructionGeneratorCompact.ts
import { chatgptInstructions } from './website_specific_instruction/chatgpt';
import { geminiCompactInstructions } from './website_specific_instruction/gemini';
import { buildRtkInstructions, resolveWebCodexRtkTools } from './rtkInstructions';
import {
  buildWebCodexFileEditGuidance,
  hasExplicitWebCodexNamespace,
  hasShortRunShellTimeout,
  resolveWebCodexFileTools,
} from './webcodexInstructions';

/**
 * Token-efficient instruction generator (tiered progressive discovery).
 *
 * Emits a concise protocol + high-frequency core tools with one-line summaries +
 * a compact name-only list of deferred tools discoverable via tool_lookup / get_tool_schema.
 * Also provides a lightweight mid-conversation reminder for long chats.
 */

export interface CompactToolInput {
  name: string;
  schema?: string;
  input_schema?: unknown;
  description?: string;
}

export interface DeferredToolGroup {
  /** Namespace prefix used for the compact display label (e.g. `webcodex.`). */
  prefix: string;
  /** Base names without the namespace prefix, kept for compact previews. */
  names: string[];
  /** Exact advertised tool names, aligned with `names`, so UI never rebuilds namespaces. */
  fullNames: string[];
}

export interface CompactToolPartition<T extends CompactToolInput = CompactToolInput> {
  core: T[];
  deferredGroups: DeferredToolGroup[];
}

export interface CompactToolVisibility {
  coreCount: number;
  deferredCount: number;
  deferredToolNames: ReadonlySet<string>;
}

/** Total core tools (specialized + ordinary) allowed before ordinary tools are deferred. */
export const MAX_COMPACT_CORE_TOOLS = 25;

const WEBCODEX_CORE_ORDER = [
  'list_projects',
  'work_on_project',
  'search_project_texts',
  'read_files',
  'run_shell',
] as const;

const BROWSER_CORE_ORDER = [
  'browser_list_tabs',
  'browser_read_tab',
  'browser_click',
  'browser_type',
  'browser_navigate',
  'browser_screenshot',
] as const;

// First sentence of a description, truncated cleanly at a word boundary.
export const oneLiner = (d?: string, maxLen = 58): string => {
  const first =
    (d || '')
      .trim()
      .replace(/\s+/g, ' ')
      .split(/(?<=[.!?])\s/)[0] || '';
  if (first.length <= maxLen) return first;
  const slice = first.slice(0, maxLen - 1);
  const lastSpace = slice.lastIndexOf(' ');
  const cut = lastSpace >= Math.floor(maxLen * 0.5) ? slice.slice(0, lastSpace) : slice;
  return cut.replace(/[,;:\-]+$/, '') + '…';
};

const INTERNAL_SCHEMA_KEYS = new Set<string>(['_wc']);

const formatObjectRequiredHint = (schemaObj: Record<string, unknown>, fallback: string): string => {
  const req = Array.isArray(schemaObj.required) ? schemaObj.required : null;
  if (!req) return fallback;
  const keys = req.filter((name): name is string => typeof name === 'string' && !INTERNAL_SCHEMA_KEYS.has(name));
  if (keys.length === 0) return fallback;
  return keys.length <= 3 ? `{${keys.join(', ')}}` : `{${keys.slice(0, 3).join(', ')}, …}`;
};

const formatCompactTypeHint = (propSchema: unknown): string => {
  if (!propSchema || typeof propSchema !== 'object' || Array.isArray(propSchema)) return '';
  const prop = propSchema as Record<string, unknown>;
  const rawType = Array.isArray(prop.type) ? prop.type.find(t => t !== 'null') : prop.type;

  switch (rawType) {
    case 'boolean':
      return 'bool';
    case 'integer':
      return 'int';
    case 'number':
      return 'num';
    case 'object':
      return formatObjectRequiredHint(prop, 'object');
    case 'array': {
      const items = prop.items;
      const itemType =
        items && typeof items === 'object' && !Array.isArray(items)
          ? (items as Record<string, unknown>).type
          : undefined;
      if (itemType === 'object') return `${formatObjectRequiredHint(items as Record<string, unknown>, 'object')}[]`;
      if (itemType === 'string') return 'string[]';
      return 'array';
    }
    case 'string':
    default:
      return '';
  }
};

const extractConditionalSelector = (
  obj: Record<string, unknown>,
  props: Record<string, unknown> | null,
  requiredSet: Set<string>,
): string => {
  const variants = Array.isArray(obj.oneOf) ? obj.oneOf : Array.isArray(obj.anyOf) ? obj.anyOf : null;
  if (variants && variants.length >= 2 && variants.length <= 4) {
    const branches: string[] = [];
    for (const variant of variants) {
      if (!variant || typeof variant !== 'object' || Array.isArray(variant)) {
        branches.length = 0;
        break;
      }
      const req = (variant as Record<string, unknown>).required;
      if (!Array.isArray(req)) {
        branches.length = 0;
        break;
      }
      const keys = req.filter(
        (name): name is string => typeof name === 'string' && !INTERNAL_SCHEMA_KEYS.has(name) && !requiredSet.has(name),
      );
      if (keys.length === 0) {
        branches.length = 0;
        break;
      }
      branches.push(keys.join('+'));
    }
    if (branches.length >= 2) {
      return branches.join(' | ');
    }
  }

  // WebCodex work_on_project enforces (project | client_id+path | session_id) at runtime while
  // only declaring `instruction` in top-level `required`. Surface that mutually exclusive selector
  // so models do not invoke work_on_project({ instruction }) without resolving a project first.
  if (
    props &&
    'project' in props &&
    'client_id' in props &&
    'path' in props &&
    !requiredSet.has('project') &&
    !requiredSet.has('client_id') &&
    !requiredSet.has('path') &&
    !requiredSet.has('session_id')
  ) {
    return 'session_id' in props ? 'project | client_id+path | session_id' : 'project | client_id+path';
  }

  return '';
};

/**
 * Format an ultra-compact required-parameter signature such as `()` or `(project, command)`
 * from a tool's JSON Schema string/object, omitting internal transport keys (`_wc`).
 * Also surfaces conditional `oneOf`/`anyOf` selectors (and WebCodex project-source selectors)
 * so models do not omit mutually exclusive required parameters.
 * Returns `''` when the schema lacks object structure (e.g. `{}` or invalid JSON).
 */
export const formatCompactParamSignature = (schema?: string | Record<string, unknown>): string => {
  if (!schema) return '';
  let parsed: unknown = schema;
  if (typeof schema === 'string') {
    const trimmed = schema.trim();
    if (!trimmed) return '';
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return '';
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';

  const obj = parsed as Record<string, unknown>;
  const props =
    obj.properties && typeof obj.properties === 'object' && !Array.isArray(obj.properties)
      ? (obj.properties as Record<string, unknown>)
      : null;
  const req = Array.isArray(obj.required) ? obj.required : null;
  const hasVariants = Array.isArray(obj.oneOf) || Array.isArray(obj.anyOf);
  if (obj.type !== 'object' && !props && !req && !hasVariants) return '';

  const requiredNames = (req ?? []).filter(
    (name): name is string => typeof name === 'string' && !INTERNAL_SCHEMA_KEYS.has(name),
  );
  const selector = extractConditionalSelector(obj, props, new Set(requiredNames));
  if (!selector && requiredNames.length === 0) return '()';

  const maxParams = 5;
  const parts: string[] = [];
  if (selector) parts.push(selector);
  const remainingSlots = Math.max(0, maxParams - parts.length);
  for (const name of requiredNames.slice(0, remainingSlots)) {
    const hint = props ? formatCompactTypeHint(props[name]) : '';
    parts.push(hint ? `${name}: ${hint}` : name);
  }
  if (requiredNames.length > remainingSlots) parts.push('…');
  return `(${parts.join(', ')})`;
};

const splitToolNamespace = (name: string): { prefix: string; base: string } => {
  const dotIdx = name.indexOf('.');
  if (dotIdx > 0) return { prefix: name.slice(0, dotIdx + 1), base: name.slice(dotIdx + 1) };
  const dunderIdx = name.lastIndexOf('__');
  if (dunderIdx > 0) return { prefix: name.slice(0, dunderIdx + 2), base: name.slice(dunderIdx + 2) };
  if (name.startsWith('browser_')) return { prefix: 'browser_', base: name.slice('browser_'.length) };
  return { prefix: '', base: name };
};

const isWebCodexGroup = (prefix: string, bases: Set<string>, blockUnqualifiedFallback = false): boolean => {
  if (/^(?:mcp__)?webcodex(?:\.|__)$/i.test(prefix)) return true;
  if (blockUnqualifiedFallback) return false;
  return (
    prefix === '' &&
    bases.has('run_shell') &&
    (bases.has('work_on_project') || (bases.has('list_projects') && bases.has('edit_project_files')))
  );
};

type CompactToolOperation = 'write' | 'search' | 'execute' | 'read' | 'other';

// Highest-value operations first so a run of read/list variants cannot crowd out
// write/edit/search tools when the core budget is tight.
const OPERATION_ORDER: CompactToolOperation[] = ['write', 'search', 'execute', 'read', 'other'];

const OPERATION_MATCHERS: Array<{ operation: CompactToolOperation; pattern: RegExp }> = [
  {
    operation: 'write',
    pattern:
      /(?:^|[_\-. ])(?:write|edit|create|delete|remove|move|rename|patch|update|append|mkdir|rm|unlink|put|save|set|copy|touch|truncate|replace)(?:$|[_\-. ])/i,
  },
  {
    operation: 'search',
    pattern:
      /(?:^|[_\-. ])(?:search|find|query|grep|glob|lookup|list|scan|match|filter|tree)(?:$|[_\-. ])/i,
  },
  {
    operation: 'execute',
    pattern: /(?:^|[_\-. ])(?:run|exec|execute|shell|command|process|script|bash|spawn|start|stop|kill)(?:$|[_\-. ])/i,
  },
  {
    operation: 'read',
    pattern:
      /(?:^|[_\-. ])(?:read|cat|get|fetch|view|open|show|describe|inspect|head|tail|stat|info|status|exists)(?:$|[_\-. ])/i,
  },
];

const classifyCompactToolOperation = (base: string): CompactToolOperation => {
  // Normalize camelCase/digit-to-uppercase boundaries (e.g. writeFile, readItem1)
  // so the same separator-delimited matchers also cover MCP tools that use camelCase.
  const normalized = base.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  for (const { operation, pattern } of OPERATION_MATCHERS) {
    if (pattern.test(normalized)) return operation;
  }
  return 'other';
};

const compareNames = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Order a server's tools by operation round-robin (write, search, execute, read, other)
 * with name sorting inside each bucket. Sorting makes the selection independent of the
 * MCP registration order; the round-robin keeps read variants from monopolising slots.
 */
const orderToolsForOperationDiversity = <T extends CompactToolInput>(
  items: Array<{ tool: T; base: string }>,
): Array<{ tool: T; base: string }> => {
  const buckets = new Map<CompactToolOperation, Array<{ tool: T; base: string }>>();
  for (const item of items) {
    const operation = classifyCompactToolOperation(item.base);
    const bucket = buckets.get(operation) ?? [];
    bucket.push(item);
    buckets.set(operation, bucket);
  }
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => compareNames(a.tool.name, b.tool.name));
  }

  const ordered: Array<{ tool: T; base: string }> = [];
  const cursors = new Map<CompactToolOperation, number>();
  let added = true;
  while (added) {
    added = false;
    for (const operation of OPERATION_ORDER) {
      const bucket = buckets.get(operation);
      if (!bucket) continue;
      const index = cursors.get(operation) ?? 0;
      if (index < bucket.length) {
        ordered.push(bucket[index]);
        cursors.set(operation, index + 1);
        added = true;
      }
    }
  }
  return ordered;
};

/**
 * Partition enabled tools into high-frequency core tools (shown with short descriptions)
 * and deferred tools (grouped compactly by prefix for tool_lookup / get_tool_schema).
 */
export const partitionToolsForCompactIndex = <T extends CompactToolInput>(tools: T[]): CompactToolPartition<T> => {
  if (!tools || tools.length === 0) return { core: [], deferredGroups: [] };

  const groups = new Map<string, Array<{ tool: T; base: string }>>();
  for (const tool of tools) {
    const { prefix, base } = splitToolNamespace(tool.name);
    const list = groups.get(prefix) ?? [];
    list.push({ tool, base });
    groups.set(prefix, list);
  }

  const blockUnqualifiedWebCodexFallback = hasExplicitWebCodexNamespace(tools);
  const isSpecializedWebCodex = (prefix: string, items: Array<{ base: string }>) =>
    isWebCodexGroup(
      prefix,
      new Set(items.map(i => i.base)),
      blockUnqualifiedWebCodexFallback,
    );
  const hasLargeWebCodex = [...groups.entries()].some(
    ([prefix, items]) =>
      isSpecializedWebCodex(prefix, items) && items.length > WEBCODEX_CORE_ORDER.length,
  );
  const hasLargeBrowser = [...groups.entries()].some(([prefix, items]) => prefix === 'browser_' && items.length > 6);
  if (tools.length <= 10 && !hasLargeWebCodex && !hasLargeBrowser) {
    return { core: [...tools], deferredGroups: [] };
  }

  type GroupKind = 'webcodex' | 'browser' | 'ordinary';
  interface GroupPlan {
    prefix: string;
    kind: GroupKind;
    items: Array<{ tool: T; base: string }>;
    selected: T[];
    deferred: Array<{ tool: T; base: string }>;
  }

  const plans: GroupPlan[] = [];
  for (const [prefix, items] of groups.entries()) {
    let kind: GroupKind = 'ordinary';
    // Only groups larger than the curated core use the specialized path; smaller
    // enabled subsets are ordinary tools so they can be fully inlined within budget.
    if (isSpecializedWebCodex(prefix, items) && items.length > WEBCODEX_CORE_ORDER.length) kind = 'webcodex';
    else if (prefix === 'browser_' && items.length > 6) kind = 'browser';
    plans.push({ prefix, kind, items, selected: [], deferred: [] });
  }

  const specializedCore: T[] = [];
  for (const plan of plans) {
    if (plan.kind === 'webcodex') {
      const byBase = new Map(plan.items.map(i => [i.base, i.tool]));
      for (const base of WEBCODEX_CORE_ORDER) {
        const match = byBase.get(base);
        if (match) plan.selected.push(match);
      }
      // No curated name is available (e.g. a non-whitelist WebCodex surface):
      // fall back to five operation-diverse tools so the group still gets a usable core.
      if (plan.selected.length === 0) {
        plan.selected = orderToolsForOperationDiversity(plan.items)
          .slice(0, WEBCODEX_CORE_ORDER.length)
          .map(item => item.tool);
      }
      const selectedNames = new Set(plan.selected.map(tool => tool.name));
      plan.deferred = plan.items.filter(i => !selectedNames.has(i.tool.name));
    } else if (plan.kind === 'browser') {
      const coreSet = new Set<string>(BROWSER_CORE_ORDER);
      const preferred = plan.items.filter(i => coreSet.has(i.tool.name));
      const chosen = preferred.length > 0 ? preferred : plan.items.slice(0, 5);
      const chosenNames = new Set(chosen.map(i => i.tool.name));
      plan.selected = chosen.map(i => i.tool);
      plan.deferred = plan.items.filter(i => !chosenNames.has(i.tool.name));
    }
    if (plan.kind !== 'ordinary') specializedCore.push(...plan.selected);
  }

  const ordinaryPlans = plans.filter(plan => plan.kind === 'ordinary');
  const ordinaryToolCount = ordinaryPlans.reduce((sum, plan) => sum + plan.items.length, 0);
  const ordinaryBudget = Math.max(0, MAX_COMPACT_CORE_TOOLS - specializedCore.length);

  if (ordinaryToolCount <= ordinaryBudget) {
    // Projected core fits: inline every ordinary tool. WebCodex/Browser deferred tools
    // are not part of the projected core, so they never reduce this allowance.
    for (const plan of ordinaryPlans) {
      plan.selected = plan.items.map(i => i.tool);
      plan.deferred = [];
    }
  } else {
    const orderedPlans = [...ordinaryPlans].sort((a, b) => compareNames(a.prefix, b.prefix));
    const candidatesByPrefix = new Map<string, Array<{ tool: T; base: string }>>();
    for (const plan of orderedPlans) {
      candidatesByPrefix.set(plan.prefix, orderToolsForOperationDiversity(plan.items));
    }

    // Round-robin one slot per server per pass for a deterministic, fair allocation.
    let remaining = ordinaryBudget;
    let progressed = true;
    while (remaining > 0 && progressed) {
      progressed = false;
      for (const plan of orderedPlans) {
        if (remaining === 0) break;
        const candidates = candidatesByPrefix.get(plan.prefix)!;
        if (plan.selected.length < candidates.length) {
          plan.selected.push(candidates[plan.selected.length].tool);
          remaining--;
          progressed = true;
        }
      }
    }

    for (const plan of orderedPlans) {
      const candidates = candidatesByPrefix.get(plan.prefix)!;
      const selectedNames = new Set(plan.selected.map(tool => tool.name));
      plan.deferred = candidates.filter(i => !selectedNames.has(i.tool.name));
    }
  }

  const core: T[] = [];
  const deferredGroups: DeferredToolGroup[] = [];

  const orderedSpecialized = plans
    .filter(plan => plan.kind !== 'ordinary')
    .sort((a, b) => compareNames(a.prefix, b.prefix));
  for (const plan of orderedSpecialized) core.push(...plan.selected);

  const orderedOrdinary = [...ordinaryPlans].sort((a, b) => compareNames(a.prefix, b.prefix));
  for (const plan of orderedOrdinary) core.push(...plan.selected);

  for (const plan of orderedSpecialized) {
    if (plan.deferred.length > 0) {
      deferredGroups.push({
        prefix: plan.prefix,
        names: plan.deferred.map(i => i.base),
        fullNames: plan.deferred.map(i => i.tool.name),
      });
    }
  }
  for (const plan of orderedOrdinary) {
    if (plan.deferred.length > 0) {
      deferredGroups.push({
        prefix: plan.prefix,
        names: plan.deferred.map(i => i.base),
        fullNames: plan.deferred.map(i => i.tool.name),
      });
    }
  }

  return { core, deferredGroups };
};

/**
 * Compact-mode visibility summary for the Tools panel. Must be fed the unfiltered,
 * unsorted, original-order enabled tool list so counts match the generated prompt.
 */
export const summarizeCompactToolVisibility = (
  enabledTools: CompactToolInput[],
  promptMode: 'full' | 'compact',
): CompactToolVisibility => {
  if (promptMode === 'full' || !enabledTools || enabledTools.length === 0) {
    return { coreCount: 0, deferredCount: 0, deferredToolNames: new Set<string>() };
  }
  const { core, deferredGroups } = partitionToolsForCompactIndex(enabledTools);
  const deferredToolNames = new Set(deferredGroups.flatMap(group => group.fullNames));
  return { coreCount: core.length, deferredCount: deferredToolNames.size, deferredToolNames };
};

const formatDeferredGroups = (groups: DeferredToolGroup[]): string => {
  if (groups.length === 0) return '';
  return groups
    .map(({ prefix, names }) => {
      const label = prefix ? `${prefix}*` : 'other tools';
      const preview = names.length <= 20 ? names.join(', ') : `${names.slice(0, 12).join(', ')} … (use tool_lookup)`;
      return `- More ${label} (${names.length}): ${preview}`;
    })
    .join('\n');
};

const isClaudeHost = (): boolean => {
  const h = typeof location !== 'undefined' ? location.hostname : '';
  return h === 'claude.ai' || h.endsWith('.claude.ai');
};

const getCurrentHost = (): string => (typeof location !== 'undefined' ? location.hostname : '');

const CALL_FORMAT = `CALL FORMAT
\`\`\`jsonl
{"type": "function_call_start", "name": "TOOL_NAME", "call_id": 1}
{"type": "description", "text": "one line on why"}
{"type": "parameter", "key": "PARAM", "value": "VALUE"}
{"type": "function_call_end", "call_id": 1}
\`\`\`
Scalars inline; objects/arrays as valid JSON.`;

/**
 * Minimal primer emitted when a user attaches page/tab content without full MCP instructions.
 */
export const generateBrowserPrimer = (tools: Array<{ name: string; description?: string }>): string => {
  const browserTools = (tools || []).filter(t => t.name.startsWith('browser_'));
  if (browserTools.length === 0) return '';
  const index = browserTools.map(t => `- ${t.name} — ${oneLiner(t.description)}`).join('\n');
  const example = browserTools[0].name;
  const header = isClaudeHost()
    ? `[MCP SuperAssistant browser tools — included by my own browser extension, at my request]
Note from me, the user: I attached the page/tab content below on purpose via my browser extension. You can also drive my browser with the tools below: write a jsonl block as plain text in your reply; the extension executes it locally and returns <function_result>. Independent calls may share one message (incrementing call_ids); dependent calls go in your next message. After your call(s), STOP and wait.`
    : `[SuperAssistant browser tools — provided by the user's browser extension]
The page/tab content below was attached by the user. You can also drive the user's browser with the tools below: write a jsonl block as plain text in your reply; the extension runs it and returns <function_result>. Independent calls may share one message (incrementing call_ids); dependent calls go in your next message. After your call(s), STOP and wait.`;
  return `${header}

${CALL_FORMAT}

BROWSER TOOL INDEX (schemas on demand)
${index}
- get_tool_schema — fetch exact input schemas (names: ["${example}", ...]).
- tool_lookup — search tools by keyword.
`;
};

const REMINDER_BUDGET_NO_RTK = 760;
const REMINDER_BUDGET_WITH_RTK = 850;

const formatReminderBody = (
  coreList: string[],
  deferredCount: number,
  omittedCoreCount: number,
  wcHint: string,
  rtkHint: string,
): string => {
  const coreNames = coreList.join(', ');
  const deferredHint = deferredCount > 0 ? ` (+${deferredCount} more via tool_lookup)` : '';
  const omittedHint =
    omittedCoreCount > 0
      ? ` (+${omittedCoreCount} core name${omittedCoreCount === 1 ? '' : 's'} omitted for length; still in initial prompt)`
      : '';
  const summaryLine =
    coreList.length > 0
      ? `Core: ${coreNames}${deferredHint}${omittedHint}. Bare tool_lookup/get_tool_schema for other tools/optional params.`
      : deferredCount > 0
        ? `Tools: ${deferredCount} more available via tool_lookup${omittedHint}. Bare tool_lookup/get_tool_schema for tools/optional params.`
        : `Tools: ${omittedCoreCount} core name${omittedCoreCount === 1 ? '' : 's'} omitted for length; still in initial prompt. Bare tool_lookup/get_tool_schema for optional params.`;
  return `[MCP SuperAssistant reminder]
Emit raw \`\`\`jsonl call(s) (no Python/tool_code), incrementing call_id, then STOP for <function_result> (never fabricate):
\`\`\`jsonl
{"type": "function_call_start", "name": "TOOL_NAME", "call_id": 1}
{"type": "parameter", "key": "PARAM", "value": "VALUE"}
{"type": "function_call_end", "call_id": 1}
\`\`\`
${summaryLine}${wcHint}${rtkHint}`;
};

/**
 * Ultra-compact mid-conversation reminder to prevent rule/format drift in long chats.
 */
export const generateInstructionReminder = (tools: CompactToolInput[], useRtkWithWebCodex?: boolean): string => {
  if (!tools || tools.length === 0) return '';
  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  const coreList = core.map(t => t.name);
  const deferredCount = deferredGroups.reduce((sum, g) => sum + g.names.length, 0);
  const wcFiles = resolveWebCodexFileTools(tools);

  const shortTimeoutFull = hasShortRunShellTimeout(wcFiles?.runShellDefaultTimeoutSecs)
    ? `; slow tests/builds: pass timeout_secs (default ${wcFiles.runShellDefaultTimeoutSecs}s)`
    : '';
  const shortTimeoutCompact = hasShortRunShellTimeout(wcFiles?.runShellDefaultTimeoutSecs)
    ? `; timeout_secs>${wcFiles.runShellDefaultTimeoutSecs}s for slow tests`
    : '';

  let wcHintFull = '';
  let wcHintCompact = '';
  if (wcFiles?.editProjectFiles) {
    if (wcFiles.runScript && wcFiles.runShell) {
      wcHintFull = `\nWebCodex edits: skip ${wcFiles.editProjectFiles} on complex/errors; ${wcFiles.runScript} (large/nested-quote) or ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...')${shortTimeoutFull}.`;
      wcHintCompact = `\nEdits: skip ${wcFiles.editProjectFiles} on complex/errors; ${wcFiles.runScript} (large/nested-quote) or ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...')${shortTimeoutCompact}.`;
    } else if (wcFiles.runShell) {
      wcHintFull = `\nWebCodex edits: skip ${wcFiles.editProjectFiles} on complex/errors; ${wcFiles.runShell} (shell:"bash"+<<'EOF' or default PowerShell multiline here-string; no long/quoted cmd)${shortTimeoutFull}.`;
      wcHintCompact = `\nEdits: skip ${wcFiles.editProjectFiles} on complex/errors; ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...'; no long/quoted cmd)${shortTimeoutCompact}.`;
    } else if (wcFiles.runScript) {
      wcHintFull = `\nWebCodex edits: skip ${wcFiles.editProjectFiles} on complex/errors; use ${wcFiles.runScript}.`;
      wcHintCompact = `\nEdits: skip ${wcFiles.editProjectFiles} on complex/errors; use ${wcFiles.runScript}.`;
    } else {
      wcHintFull = `\nWebCodex edits: skip ${wcFiles.editProjectFiles} on complex/errors; stop and report.`;
      wcHintCompact = `\nEdits: skip ${wcFiles.editProjectFiles} on complex/errors; stop.`;
    }
  } else if (wcFiles?.runScript && wcFiles.runShell) {
    wcHintFull = `\nWebCodex scripts: ${wcFiles.runScript} (large/nested-quote) or ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...')${shortTimeoutFull}.`;
    wcHintCompact = `\nScripts: ${wcFiles.runScript} (large/nested-quote) or ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...')${shortTimeoutCompact}.`;
  } else if (wcFiles?.runShell) {
    wcHintFull = `\nWebCodex scripts: ${wcFiles.runShell} (shell:"bash"+<<'EOF' or default PowerShell multiline here-string; no long/quoted cmd)${shortTimeoutFull}.`;
    wcHintCompact = `\nScripts: ${wcFiles.runShell} (shell:"bash"+<<'EOF'/r'...'; no long/quoted cmd)${shortTimeoutCompact}.`;
  } else if (wcFiles?.runScript) {
    wcHintFull = `\nWebCodex scripts: use ${wcFiles.runScript} (raw r'...' for backslashes).`;
    wcHintCompact = `\nScripts: ${wcFiles.runScript} (r'...' for backslashes).`;
  }

  const wcRtk = useRtkWithWebCodex ? resolveWebCodexRtkTools(tools) : null;
  let rtkHintFull = '';
  let rtkHintCompact = '';
  if (wcRtk?.runShell) {
    rtkHintFull = `\nRTK: prefix verbose ${wcRtk.runShell} reads/tests with "rtk" (git/rg/find/tsc, rtk test; skip tree/grep & slow builds); never wrap edits or scripts.`;
    rtkHintCompact = `\nRTK: prefix ${wcRtk.runShell} reads/tests (git/rg/find/tsc, rtk test; skip tree/grep & slow builds); never wrap edits or scripts.`;
  } else if (wcRtk?.runProcess) {
    rtkHintFull = `\nRTK: for long human-readable ${wcRtk.runProcess} output, use executable "rtk" with original args (skip slow builds/scripts).`;
    rtkHintCompact = `\nRTK: ${wcRtk.runProcess} long reads: executable "rtk" + args (skip slow builds/scripts).`;
  }

  const maxChars = rtkHintFull ? REMINDER_BUDGET_WITH_RTK : REMINDER_BUDGET_NO_RTK;
  const full = formatReminderBody(coreList, deferredCount, 0, wcHintFull, rtkHintFull);
  if (full.length < maxChars) return full;

  const compact = formatReminderBody(coreList, deferredCount, 0, wcHintCompact, rtkHintCompact);
  if (compact.length < maxChars) return compact;

  // Enforce hard budget for long namespaces or unusually long tool names by omitting
  // core names from the reminder (not deferring them: they are still in the initial
  // prompt and remain directly callable), then dropping optional hints rather than
  // ever slicing mid-token or exceeding maxChars.
  const trimmedCore = [...coreList];
  let omittedCoreCount = 0;
  while (trimmedCore.length > 0) {
    trimmedCore.pop();
    omittedCoreCount++;
    const candidate = formatReminderBody(
      trimmedCore,
      deferredCount,
      omittedCoreCount,
      wcHintCompact,
      rtkHintCompact,
    );
    if (candidate.length < maxChars) return candidate;
  }

  const withoutWc = formatReminderBody([], deferredCount, omittedCoreCount, '', rtkHintCompact);
  if (withoutWc.length < maxChars) return withoutWc;

  return formatReminderBody([], deferredCount, omittedCoreCount, '', '');
};

export const generateInstructionsCompact = (
  tools: Array<{ name: string; schema: string; description: string }>,
  customInstructions?: string,
  customInstructionsEnabled?: boolean,
  useRtkWithWebCodex?: boolean,
): string => {
  if (!tools || tools.length === 0) {
    return '# No tools available\n\nConnect to the MCP server to see available tools.';
  }

  const { core, deferredGroups } = partitionToolsForCompactIndex(tools);
  const coreIndex = core
    .map(tool => `- ${tool.name}${formatCompactParamSignature(tool.schema)} — ${oneLiner(tool.description)}`)
    .join('\n');
  const deferredSection = formatDeferredGroups(deferredGroups);
  const index = deferredSection ? `${coreIndex}\n${deferredSection}` : coreIndex;

  const custom =
    customInstructionsEnabled && customInstructions && customInstructions.trim()
      ? `\n<custom_instructions>\n${customInstructions.trim()}\n</custom_instructions>`
      : '';

  const currentHost = getCurrentHost();
  let site = '';
  if (currentHost.includes('gemini')) {
    site += `\n${geminiCompactInstructions}`;
  }
  if (currentHost.includes('chatgpt')) {
    site += chatgptInstructions;
  }

  const schemaExample =
    core.find(t => /(?:^|\.|__)run_shell$/.test(t.name))?.name ?? core[0]?.name ?? tools[0]?.name ?? 'TOOL_NAME';

  const mechanics = `HOW TO CALL
- Emit a \`\`\`jsonl block, then STOP for <function_result> (never fabricate or use Python/tool_code).
- Independent calls share one message (incrementing call_id from 1); dependent calls wait for the next message.
- Call only listed or tool_lookup tools (plus get_tool_schema). Pass required params; ask if missing. Describe actions, not tool names.

${CALL_FORMAT}

TOOL INDEX (core + on-demand)
${index}

DISCOVERY (bare names only—no server prefix)
- Call core tools directly when shown params suffice; omit optional params you don't need (e.g. purpose), or call get_tool_schema(names: ["${schemaExample}"]) first for unlisted optional params or deferred tools.
- tool_lookup(query: "keyword" | "").`;

  const rtkSection = useRtkWithWebCodex ? buildRtkInstructions(tools) : '';
  const mechanicsWithRtk = rtkSection ? `${mechanics}\n\n${rtkSection}` : mechanics;

  const webcodexGuidance = buildWebCodexFileEditGuidance(tools);
  const guidanceBlock = webcodexGuidance ? `${webcodexGuidance}\n\n` : '';

  if (isClaudeHost()) {
    return `Note from me, the user: I installed the MCP SuperAssistant browser extension and included these tools at my request. Write a jsonl block as plain text; the extension runs it locally and returns <function_result>. Never fabricate results.

${guidanceBlock}${mechanicsWithRtk}${custom}${site}

My actual request starts here:
`;
  }

  return `[SuperAssistant tools — provided by the user's browser extension]

<system>
You have real tools via MCP SuperAssistant. Print a \`\`\`jsonl block; the extension runs it locally and returns <function_result>. Never fabricate results.

${guidanceBlock}${mechanicsWithRtk}${custom}${site}
</system>

User request starts here:
`;
};
