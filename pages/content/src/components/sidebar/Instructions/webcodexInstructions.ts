// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Concise, always-on WebCodex search, read, and file-edit guidance for the initial instructions.
 *
 * It is independent of the RTK toggle and custom instructions. Tool names are taken only from the
 * advertised WebCodex surface so disabled tools are never referenced. When `edit_project_files` is
 * advertised without `run_shell`, the guidance keeps the schema/skip/no-retry rules and tells the
 * model to stop/report rather than inventing a tool or naming another server.
 */

export const SHORT_RUN_SHELL_TIMEOUT_SECS = 60;

export interface AdvertisedTool {
  name: string;
  schema?: string;
  input_schema?: unknown;
  description?: string;
}

export interface WebCodexFileTools {
  editProjectFiles?: string;
  runShell?: string;
  runShellDefaultTimeoutSecs?: number;
  runScript?: string;
  searchProjectTexts?: string;
  readFiles?: string;
  callRuntimeTool?: string;
}

const parseToolSchemaObject = (tool: AdvertisedTool | undefined): Record<string, unknown> | null => {
  if (!tool) return null;
  if (typeof tool.schema === 'string' && tool.schema.trim()) {
    try {
      const parsed = JSON.parse(tool.schema);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Fall back to input_schema if available.
    }
  }
  if (tool.input_schema && typeof tool.input_schema === 'object' && !Array.isArray(tool.input_schema)) {
    return tool.input_schema as Record<string, unknown>;
  }
  return null;
};

/**
 * Extract a positive finite `properties.timeout_secs.default` from a tool's JSON Schema.
 * WebCodex v0.5.0 (and non-cli surfaces) advertises `default: 60`, while v0.5.1+ cli
 * raises it to `600`.
 */
export const readRunShellDefaultTimeoutSecs = (tool: AdvertisedTool | undefined): number | undefined => {
  const schema = parseToolSchemaObject(tool);
  const props = schema?.properties;
  if (!props || typeof props !== 'object' || Array.isArray(props)) return undefined;
  const timeoutProp = (props as Record<string, unknown>).timeout_secs;
  if (!timeoutProp || typeof timeoutProp !== 'object' || Array.isArray(timeoutProp)) return undefined;
  const rawDefault = (timeoutProp as Record<string, unknown>).default;
  if (typeof rawDefault !== 'number' || !Number.isFinite(rawDefault) || rawDefault <= 0) return undefined;
  return rawDefault;
};

export const hasShortRunShellTimeout = (defaultTimeoutSecs: number | undefined): defaultTimeoutSecs is number =>
  typeof defaultTimeoutSecs === 'number' &&
  Number.isFinite(defaultTimeoutSecs) &&
  defaultTimeoutSecs > 0 &&
  defaultTimeoutSecs <= SHORT_RUN_SHELL_TIMEOUT_SECS;

export const hasExplicitWebCodexNamespace = (
  tools: ReadonlyArray<{ name?: string }> | undefined,
): boolean => !!tools?.some(tool => /^(?:mcp__)?webcodex(?:\.|__).+/i.test(tool?.name?.trim() ?? ''));

const BASE_NAMES = [
  'edit_project_files',
  'run_shell',
  'run_script',
  'work_on_project',
  'list_projects',
  'search_project_texts',
  'read_files',
  'call_runtime_tool',
] as const;
type BaseName = (typeof BASE_NAMES)[number];

const matchBaseName = (advertised: string, base: BaseName): { prefix: string; full: string } | null => {
  if (advertised === base) return { prefix: '', full: advertised };
  for (const separator of ['.', '__']) {
    const suffix = `${separator}${base}`;
    if (advertised.endsWith(suffix) && advertised.length > suffix.length) {
      return { prefix: advertised.slice(0, -suffix.length), full: advertised };
    }
  }
  return null;
};

/**
 * Resolve one WebCodex server's search/read/file-edit surface, or null when no unambiguous
 * WebCodex surface is advertised. Individual tools may be absent when disabled by the user.
 */
export const resolveWebCodexFileTools = (tools: AdvertisedTool[] | undefined): WebCodexFileTools | null => {
  if (!tools || tools.length === 0) return null;

  // server prefix -> base name -> matched advertised tool entry
  const servers = new Map<string, Map<BaseName, { full: string; tool: AdvertisedTool }>>();
  for (const tool of tools) {
    const name = tool?.name?.trim();
    if (!name) continue;
    for (const base of BASE_NAMES) {
      const match = matchBaseName(name, base);
      if (!match) continue;
      const group = servers.get(match.prefix) ?? new Map<BaseName, { full: string; tool: AdvertisedTool }>();
      const existing = group.get(base);
      if (!existing || name < existing.full) group.set(base, { full: match.full, tool });
      servers.set(match.prefix, group);
    }
  }

  const hasGuidedTool = (
    group: Map<BaseName, { full: string; tool: AdvertisedTool }> | undefined,
  ): group is Map<BaseName, { full: string; tool: AdvertisedTool }> =>
    !!(
      group &&
      (group.has('edit_project_files') ||
        group.has('search_project_texts') ||
        group.has('read_files') ||
        group.has('run_shell') ||
        group.has('run_script') ||
        group.has('call_runtime_tool'))
    );

  // Prefer an explicit WebCodex namespace, even when run_shell (or all guided tools) is disabled
  // there. Fall back only to an unqualified local server that advertises run_shell together with
  // work_on_project or both list_projects and edit_project_files (matching rtkInstructions and
  // compact partitioning so generic unqualified `list_projects` + `run_shell` servers are ignored).
  const explicitNamespace = hasExplicitWebCodexNamespace(tools);
  const named = [...servers.entries()]
    .filter(([prefix, group]) => /^(?:mcp__)?webcodex$/i.test(prefix) && hasGuidedTool(group))
    .map(([, group]) => group);
  const fallback = explicitNamespace
    ? []
    : [...servers.entries()]
        .filter(
          ([prefix, group]) =>
            prefix === '' &&
            hasGuidedTool(group) &&
            !!group.has('run_shell') &&
            (group.has('work_on_project') ||
              (group.has('list_projects') && group.has('edit_project_files'))),
        )
        .map(([, group]) => group);
  const candidates = named.length ? named : fallback;
  if (candidates.length !== 1) return null;

  const group = candidates[0];
  const edit = group.get('edit_project_files')?.full;
  const shellEntry = group.get('run_shell');
  const shell = shellEntry?.full;
  const runShellDefaultTimeoutSecs = readRunShellDefaultTimeoutSecs(shellEntry?.tool);
  const script = group.get('run_script')?.full;
  const search = group.get('search_project_texts')?.full;
  const read = group.get('read_files')?.full;
  const runtime = group.get('call_runtime_tool')?.full;
  if (!edit && !shell && !script && !search && !read && !runtime) return null;

  return {
    ...(edit ? { editProjectFiles: edit } : {}),
    ...(shell ? { runShell: shell } : {}),
    ...(runShellDefaultTimeoutSecs !== undefined ? { runShellDefaultTimeoutSecs } : {}),
    ...(script ? { runScript: script } : {}),
    ...(search ? { searchProjectTexts: search } : {}),
    ...(read ? { readFiles: read } : {}),
    ...(runtime ? { callRuntimeTool: runtime } : {}),
  };
};

/** Concise shared English section; '' when no WebCodex search/read/edit/script tool is advertised. */
export const buildWebCodexFileEditGuidance = (tools: AdvertisedTool[] | undefined): string => {
  const names = resolveWebCodexFileTools(tools);
  if (!names) return '';

  const bullets: string[] = [];

  const searchReadClauses: string[] = [];
  if (names.searchProjectTexts) {
    searchReadClauses.push(
      `In \`${names.searchProjectTexts}\`, start from \`{project, queries: [{pattern, path?}]}\` (keep \`path\` inside \`queries[]\`; use only schema-declared top-level fields; omit \`context_before\`/\`context_after\`, <=5 only for unique defs).`,
    );
  }
  if (names.readFiles) {
    searchReadClauses.push(
      `Combine needed file ranges into one \`${names.readFiles}\` call (use \`start_line\`+\`limit\`, not \`end_line\`).`,
    );
  }
  if (searchReadClauses.length > 0) {
    bullets.push(`- ${searchReadClauses.join(' ')}`);
  }

  if (names.editProjectFiles) {
    bullets.push(
      `- \`${names.editProjectFiles}\`: \`project\`,\`changes[]\`(\`kind\`,\`path\`); no multiline/quote/retry.`,
    );
  }

  if (names.runShell) {
    const scriptHint = names.runScript
      ? `Large/nested-quote scripts (read/parse/edit): \`${names.runScript}\`.`
      : 'Split long scripts.';
    const timeoutHint = hasShortRunShellTimeout(names.runShellDefaultTimeoutSecs)
      ? ` Default \`timeout_secs\` is ${names.runShellDefaultTimeoutSecs}s; pass \`timeout_secs\` (e.g. 300-1800) for slow tests/builds.`
      : '';
    bullets.push(
      `- ${scriptHint} \`${names.runShell}\`: \`shell:"bash"\`+\`<<'EOF'\`. Default PowerShell: omit \`shell\`, use a multiline single-quoted here-string (col-0 \`'@\`) to write files or pipe to \`python -\`. No long/quoted \`python -c\`. \`replace/split/join\` or \`r'...'\`; verify edits in same call.${timeoutHint}`,
    );
  } else if (names.runScript) {
    bullets.push(
      `- Scripts/edits via \`${names.runScript}\`: literal \`replace\`/\`split\`/\`join\` or Python \`r'...'\` for backslashes; verify edited lines in same call.`,
    );
  } else if (names.editProjectFiles) {
    bullets.push(
      `- No WebCodex \`run_shell\` is available; stop and report instead of inventing tools (within project permissions/scope).`,
    );
  }

  if (names.callRuntimeTool) {
    // `<=8 imgs & 12MiB/turn` reflects the extension's per-auto-delivery batch cap
    // (<=4 MiB per image, <=4 images / 12 MiB per result, <=8 images / 12 MiB per batch).
    const readFilesSuffix = names.readFiles ? `; not \`${names.readFiles}\`` : '';
    const imageRule = names.runShell
      ? `\`${names.callRuntimeTool}\` inspect_project_artifact(action:"image") (<=4 imgs/result, <=8 imgs & 12MiB/turn; split across turns); crop/resize >4MiB first: \`${names.runShell}\`${readFilesSuffix}`
      : `\`${names.callRuntimeTool}\` inspect_project_artifact(action:"image") (<=4MiB/img, <=4 imgs/result, <=8 imgs & 12MiB/turn; split across turns)${readFilesSuffix}`;
    bullets.push(`- PNG/JPG/WebP: ${imageRule}.`);
  }

  if (bullets.length === 0) return '';
  return `WEBCODEX RULES\n${bullets.join('\n')}`;
};
