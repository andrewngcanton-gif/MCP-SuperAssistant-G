/**
 * Shared contract for multi-preset custom-instruction persistence.
 *
 * The background service worker is the single extension-wide owner of the
 * read-validate-write cycle. Content contexts send semantic operations with
 * explicit target preset IDs and never write chrome.storage.local directly.
 */

export const CUSTOM_INSTRUCTIONS_STORAGE_KEY = 'mcp_custom_instructions';
export const CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE = 'custom-instructions:mutate';

export const CUSTOM_INSTRUCTIONS_SCHEMA_VERSION = 2;
export const CUSTOM_INSTRUCTIONS_EXPORT_TYPE = 'mcp-superassistant-custom-instructions';
export const CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME = 'mcp-superassistant-custom-instructions.json';
export const CUSTOM_INSTRUCTIONS_BUNDLE_EXPORT_FILE_NAME = 'mcp-superassistant-custom-instructions-presets.json';

export const DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID = 'default';
export const DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME = 'Default';

export const MAX_CUSTOM_INSTRUCTION_PRESETS = 50;
export const MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH = 60;

/** Plain-text import/file limit: 512 KiB of UTF-8 text. */
export const CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES = 512 * 1024;

/**
 * Single-preset JSON import/export limit. A 512 KiB plain-text prompt can
 * serialize to up to 6 bytes per input byte (worst case `\u0000`-style control
 * escapes), plus the small metadata envelope.
 */
export const CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES = CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES * 6 + 64 * 1024;

/** Extension storage record limit (UTF-8 JSON bytes), safely inside Chrome's 10 MiB local quota. */
export const CUSTOM_INSTRUCTIONS_STORAGE_MAX_BYTES = 4 * 1024 * 1024;

/** Full bundle JSON export & .json import preflight limit (4 MiB + 64 KiB envelope/indentation). */
export const CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES = CUSTOM_INSTRUCTIONS_STORAGE_MAX_BYTES + 64 * 1024;

export interface CustomInstructionsLegacyValue {
  customInstructions: string;
  customInstructionsEnabled: boolean;
}

/** Backward-compatible alias for single-value projection / legacy snapshots. */
export type CustomInstructionsValue = CustomInstructionsLegacyValue;

export interface CustomInstructionPreset {
  id: string;
  name: string;
  content: string;
  updatedAt: number;
}

export interface CustomInstructionsState {
  schemaVersion: 2;
  customInstructionsEnabled: boolean;
  activePresetId: string;
  presets: CustomInstructionPreset[];
}

export interface CustomInstructionsRecord extends CustomInstructionsState {
  /** Monotonic background write revision (>= 1 for persisted v2; 0 for in-memory wrapped v1). */
  revision: number;
  updatedAt: number;
}

export interface CustomInstructionsSingleImportPayload {
  kind: 'single';
  name: string;
  content: string;
  customInstructionsEnabled: boolean;
}

export interface CustomInstructionsBundleImportPayload {
  kind: 'bundle';
  customInstructionsEnabled: boolean;
  activePresetId: string;
  presets: CustomInstructionPreset[];
}

export type CustomInstructionsImportPayload =
  | CustomInstructionsSingleImportPayload
  | CustomInstructionsBundleImportPayload;

export type CustomInstructionsImportStrategy = 'add-single' | 'merge-bundle' | 'replace-all';

export type CustomInstructionsMutationRequest =
  | {
      type: typeof CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE;
      mode: 'migrate';
      value: CustomInstructionsLegacyValue;
    }
  | {
      type: typeof CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE;
      mode: 'set-enabled';
      enabled: boolean;
    }
  | {
      type: typeof CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE;
      mode: 'select-preset';
      presetId: string;
    }
  | {
      type: typeof CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE;
      mode: 'create-preset';
      name: string;
      content: string;
      activate?: boolean;
    }
  | {
      type: typeof CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE;
      mode: 'update-preset';
      presetId: string;
      patch: { name?: string; content?: string };
    }
  | {
      type: typeof CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE;
      mode: 'delete-preset';
      presetId: string;
    }
  | {
      type: typeof CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE;
      mode: 'import-presets';
      strategy: CustomInstructionsImportStrategy;
      payload: CustomInstructionsImportPayload;
      requireInitialEmpty?: boolean;
    };

export type CustomInstructionsWriteRequest = Exclude<CustomInstructionsMutationRequest, { mode: 'migrate' }>;

export type CustomInstructionsMutationError =
  | 'invalid_request'
  | 'storage_error'
  | 'too_large'
  | 'max_presets_exceeded'
  | 'preset_not_found'
  | 'cannot_delete_last'
  | 'invalid_name'
  | 'duplicate_name'
  | 'not_initial_empty';

export const CUSTOM_INSTRUCTIONS_MUTATION_ERRORS: ReadonlySet<CustomInstructionsMutationError> = new Set([
  'invalid_request',
  'storage_error',
  'too_large',
  'max_presets_exceeded',
  'preset_not_found',
  'cannot_delete_last',
  'invalid_name',
  'duplicate_name',
  'not_initial_empty',
]);

export type CustomInstructionsMutationResponse =
  | { ok: true; record: CustomInstructionsRecord | null; written: boolean; createdPresetId?: string }
  | { ok: false; error: CustomInstructionsMutationError; record?: CustomInstructionsRecord | null };

export type CustomInstructionsSource = 'chrome' | 'legacy' | 'default';

export interface CustomInstructionsResolution {
  record: CustomInstructionsRecord | null;
  shouldPersistToChrome: boolean;
  source: CustomInstructionsSource;
}

export function getCustomInstructionsUtf8ByteLength(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).length;
  }
  return text.length;
}

export function createDefaultCustomInstructionPreset(content = '', updatedAt = 0): CustomInstructionPreset {
  return {
    id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
    name: DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME,
    content,
    updatedAt,
  };
}

export function createDefaultCustomInstructionsState(updatedAt = 0): CustomInstructionsState {
  return {
    schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
    customInstructionsEnabled: false,
    activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
    presets: [createDefaultCustomInstructionPreset('', updatedAt)],
  };
}

export function getActiveCustomInstructionPreset(
  state: Pick<CustomInstructionsState, 'presets' | 'activePresetId'>,
): CustomInstructionPreset {
  return state.presets.find(preset => preset.id === state.activePresetId) ?? state.presets[0] ?? createDefaultCustomInstructionPreset();
}

export function normalizePresetName(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').trim();
}

export function validatePresetName(
  raw: string,
  existingPresets: ReadonlyArray<Pick<CustomInstructionPreset, 'id' | 'name'>>,
  excludePresetId?: string,
): { ok: true; name: string } | { ok: false; error: 'invalid_name' | 'duplicate_name' } {
  if (typeof raw !== 'string') {
    return { ok: false, error: 'invalid_name' };
  }
  const normalized = normalizePresetName(raw);
  if (normalized.length === 0 || normalized.length > MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH) {
    return { ok: false, error: 'invalid_name' };
  }
  const lower = normalized.toLowerCase();
  const duplicate = existingPresets.some(
    preset => preset.id !== excludePresetId && normalizePresetName(preset.name).toLowerCase() === lower,
  );
  if (duplicate) {
    return { ok: false, error: 'duplicate_name' };
  }
  return { ok: true, name: normalized };
}

export function resolveUniquePresetName(
  raw: string,
  existingPresets: ReadonlyArray<Pick<CustomInstructionPreset, 'name'>>,
  fallbackName: string = DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME,
): string {
  const normalizedFallback =
    normalizePresetName(fallbackName).slice(0, MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH).trim() ||
    DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME;
  const normalizedRaw = typeof raw === 'string' ? normalizePresetName(raw) : '';
  const base =
    (normalizedRaw || normalizedFallback).slice(0, MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH).trim() ||
    normalizedFallback;

  const existingLower = new Set(existingPresets.map(preset => normalizePresetName(preset.name).toLowerCase()));
  if (!existingLower.has(base.toLowerCase())) {
    return base;
  }

  for (let index = 2; index < 10_000; index += 1) {
    const suffix = ` (${index})`;
    const maxBaseLength = Math.max(1, MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH - suffix.length);
    const truncatedBase = base.slice(0, maxBaseLength).trim() || normalizedFallback.slice(0, maxBaseLength).trim() || 'P';
    const candidate = `${truncatedBase}${suffix}`;
    if (!existingLower.has(candidate.toLowerCase())) {
      return candidate;
    }
  }

  return `${base.slice(0, Math.max(1, MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH - 6))} (999)`;
}

export function generateCustomInstructionPresetId(existingIds: ReadonlySet<string>, now: number = Date.now()): string {
  for (let attempt = 0; attempt < 16; attempt += 1) {
    let candidate: string;
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      candidate = crypto.randomUUID();
    } else {
      candidate = `preset-${now}-${Math.random().toString(36).slice(2, 10)}`;
    }
    if (candidate && !existingIds.has(candidate)) {
      return candidate;
    }
  }
  let counter = 1;
  while (existingIds.has(`preset-${now}-${counter}`)) {
    counter += 1;
  }
  return `preset-${now}-${counter}`;
}

export function isDefaultCustomInstructions(value: CustomInstructionsLegacyValue): boolean {
  return value.customInstructions.length === 0 && value.customInstructionsEnabled === false;
}

export function sanitizeCustomInstructionsValue(value: unknown): CustomInstructionsLegacyValue | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Partial<CustomInstructionsLegacyValue>;
  if (typeof candidate.customInstructions !== 'string' || typeof candidate.customInstructionsEnabled !== 'boolean') {
    return null;
  }
  return {
    customInstructions: candidate.customInstructions,
    customInstructionsEnabled: candidate.customInstructionsEnabled,
  };
}

export function wrapLegacyValueAsRecord(
  value: CustomInstructionsLegacyValue,
  revision: number,
  updatedAt: number,
): CustomInstructionsRecord {
  return {
    schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
    customInstructionsEnabled: value.customInstructionsEnabled,
    activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
    presets: [createDefaultCustomInstructionPreset(value.customInstructions, updatedAt)],
    revision,
    updatedAt,
  };
}

/**
 * Losslessly sanitize a stored record (v2 native or v1 legacy). Never drops
 * existing content due to size limits so upgrades never lose user data.
 */
export function sanitizeCustomInstructionsRecord(value: unknown): CustomInstructionsRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;

  // v2 multi-preset record
  if (Array.isArray(candidate.presets)) {
    if (candidate.schemaVersion !== CUSTOM_INSTRUCTIONS_SCHEMA_VERSION) {
      return null;
    }
    if (typeof candidate.customInstructionsEnabled !== 'boolean') {
      return null;
    }

    const seenIds = new Set<string>();
    const presets: CustomInstructionPreset[] = [];
    for (const rawPreset of candidate.presets) {
      if (!rawPreset || typeof rawPreset !== 'object' || Array.isArray(rawPreset)) {
        continue;
      }
      const p = rawPreset as Record<string, unknown>;
      if (typeof p.id !== 'string' || p.id.trim().length === 0 || seenIds.has(p.id)) {
        continue;
      }
      if (typeof p.content !== 'string') {
        continue;
      }
      const normalizedName = typeof p.name === 'string' ? normalizePresetName(p.name) : '';
      const safeName =
        (normalizedName || DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME)
          .slice(0, MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH)
          .trim() || DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME;
      const presetUpdatedAt =
        typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt) ? p.updatedAt : 0;

      seenIds.add(p.id);
      presets.push({
        id: p.id,
        name: safeName,
        content: p.content,
        updatedAt: presetUpdatedAt,
      });
      if (presets.length >= MAX_CUSTOM_INSTRUCTION_PRESETS) {
        break;
      }
    }

    if (presets.length === 0) {
      return null;
    }

    const activePresetId =
      typeof candidate.activePresetId === 'string' && seenIds.has(candidate.activePresetId)
        ? candidate.activePresetId
        : presets[0].id;
    const revision =
      typeof candidate.revision === 'number' && Number.isInteger(candidate.revision) && candidate.revision >= 0
        ? candidate.revision
        : 1;
    const updatedAt =
      typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt) ? candidate.updatedAt : 0;

    return {
      schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
      customInstructionsEnabled: candidate.customInstructionsEnabled,
      activePresetId,
      presets,
      revision,
      updatedAt,
    };
  }

  // v1 single-string record: losslessly wrap with revision 0 (lazy upgrade on next write)
  const legacy = sanitizeCustomInstructionsValue(candidate);
  if (legacy) {
    const updatedAt =
      typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt) ? candidate.updatedAt : 0;
    return wrapLegacyValueAsRecord(legacy, 0, updatedAt);
  }

  return null;
}

export function isValidCustomInstructionsRecord(value: unknown): value is CustomInstructionsRecord {
  return sanitizeCustomInstructionsRecord(value) !== null;
}

export function areCustomInstructionsStatesEqual(a: CustomInstructionsState, b: CustomInstructionsState): boolean {
  if (a.customInstructionsEnabled !== b.customInstructionsEnabled || a.activePresetId !== b.activePresetId) {
    return false;
  }
  if (a.presets.length !== b.presets.length) {
    return false;
  }
  for (let i = 0; i < a.presets.length; i += 1) {
    const pa = a.presets[i];
    const pb = b.presets[i];
    if (pa.id !== pb.id || pa.name !== pb.name || pa.content !== pb.content) {
      return false;
    }
  }
  return true;
}

export function resolveInitialCustomInstructions(
  chromeStored: unknown,
  legacyLocalStored: CustomInstructionsLegacyValue | null | undefined,
  now: number = Date.now(),
): CustomInstructionsResolution {
  const existing = sanitizeCustomInstructionsRecord(chromeStored);
  if (existing) {
    return {
      record: existing,
      shouldPersistToChrome: false,
      source: 'chrome',
    };
  }

  const legacy = sanitizeCustomInstructionsValue(legacyLocalStored);
  if (legacy && !isDefaultCustomInstructions(legacy)) {
    return {
      record: wrapLegacyValueAsRecord(legacy, 1, now),
      shouldPersistToChrome: true,
      source: 'legacy',
    };
  }

  return {
    record: null,
    shouldPersistToChrome: false,
    source: 'default',
  };
}

export function serializeSinglePresetExport(
  preset: { name?: string; content: string },
  enabled: boolean,
  now: Date = new Date(),
): string {
  const payload: Record<string, unknown> = {
    schemaVersion: 1,
    type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
  };
  if (preset.name) {
    payload.name = preset.name;
  }
  payload.customInstructions = preset.content;
  payload.customInstructionsEnabled = enabled;
  payload.exportedAt = now.toISOString();
  return JSON.stringify(payload, null, 2);
}

export function serializePresetsBundleExport(state: CustomInstructionsState, now: Date = new Date()): string {
  return JSON.stringify(
    {
      schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
      type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
      customInstructionsEnabled: state.customInstructionsEnabled,
      activePresetId: state.activePresetId,
      presets: state.presets,
      exportedAt: now.toISOString(),
    },
    null,
    2,
  );
}

export function isSinglePresetWithinExportBound(
  preset: { name?: string; content: string },
  _enabled = false,
): boolean {
  // Always validate with worst-case `customInstructionsEnabled: false` (1 byte
  // longer than `true`) so saving while enabled never fails export when disabled.
  return getCustomInstructionsUtf8ByteLength(serializeSinglePresetExport(preset, false)) <= CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES;
}

export function isRecordWithinCapacityBounds(
  record: CustomInstructionsRecord,
  changedPresetIds?: ReadonlySet<string>,
): boolean {
  if (getCustomInstructionsUtf8ByteLength(JSON.stringify(record)) > CUSTOM_INSTRUCTIONS_STORAGE_MAX_BYTES) {
    return false;
  }
  if (getCustomInstructionsUtf8ByteLength(serializePresetsBundleExport(record)) > CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES) {
    return false;
  }
  for (const preset of record.presets) {
    if (changedPresetIds && !changedPresetIds.has(preset.id)) {
      continue;
    }
    if (!isSinglePresetWithinExportBound(preset, record.customInstructionsEnabled)) {
      return false;
    }
  }
  return true;
}

export function isInitialEmptyDefaultState(state: Pick<CustomInstructionsState, 'presets'>): boolean {
  return (
    state.presets.length === 1 &&
    state.presets[0].id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID &&
    state.presets[0].name === DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME &&
    state.presets[0].content === ''
  );
}

export type ApplyCustomInstructionsOperationResult =
  | { ok: true; record: CustomInstructionsRecord; createdPresetId?: string }
  | { ok: false; error: CustomInstructionsMutationError };

export function applyCustomInstructionsOperation(
  currentRecord: CustomInstructionsRecord | null,
  request: CustomInstructionsWriteRequest,
  now: number = Date.now(),
): ApplyCustomInstructionsOperationResult {
  const base: CustomInstructionsState = currentRecord
    ? {
        schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
        customInstructionsEnabled: currentRecord.customInstructionsEnabled,
        activePresetId: currentRecord.activePresetId,
        presets: currentRecord.presets.map(preset => ({ ...preset })),
      }
    : createDefaultCustomInstructionsState(now);

  const nextRevision = (currentRecord?.revision ?? 0) + 1;
  let nextState: CustomInstructionsState;
  let createdPresetId: string | undefined;
  const changedPresetIds = new Set<string>();

  switch (request.mode) {
    case 'set-enabled': {
      if (typeof request.enabled !== 'boolean') {
        return { ok: false, error: 'invalid_request' };
      }
      nextState = {
        ...base,
        customInstructionsEnabled: request.enabled,
      };
      break;
    }

    case 'select-preset': {
      if (typeof request.presetId !== 'string' || !request.presetId) {
        return { ok: false, error: 'invalid_request' };
      }
      if (!base.presets.some(preset => preset.id === request.presetId)) {
        return { ok: false, error: 'preset_not_found' };
      }
      nextState = {
        ...base,
        activePresetId: request.presetId,
      };
      break;
    }

    case 'create-preset': {
      if (typeof request.name !== 'string' || typeof request.content !== 'string') {
        return { ok: false, error: 'invalid_request' };
      }
      if (base.presets.length >= MAX_CUSTOM_INSTRUCTION_PRESETS) {
        return { ok: false, error: 'max_presets_exceeded' };
      }
      const nameCheck = validatePresetName(request.name, base.presets);
      if (!nameCheck.ok) {
        return { ok: false, error: nameCheck.error };
      }
      const existingIds = new Set(base.presets.map(preset => preset.id));
      const newId = generateCustomInstructionPresetId(existingIds, now);
      const newPreset: CustomInstructionPreset = {
        id: newId,
        name: nameCheck.name,
        content: request.content,
        updatedAt: now,
      };
      createdPresetId = newId;
      changedPresetIds.add(newId);
      nextState = {
        ...base,
        activePresetId: request.activate === false ? base.activePresetId : newId,
        presets: [...base.presets, newPreset],
      };
      break;
    }

    case 'update-preset': {
      if (
        typeof request.presetId !== 'string' ||
        !request.presetId ||
        !request.patch ||
        typeof request.patch !== 'object' ||
        Array.isArray(request.patch)
      ) {
        return { ok: false, error: 'invalid_request' };
      }
      const { name, content } = request.patch;
      if (name === undefined && content === undefined) {
        return { ok: false, error: 'invalid_request' };
      }
      if ((name !== undefined && typeof name !== 'string') || (content !== undefined && typeof content !== 'string')) {
        return { ok: false, error: 'invalid_request' };
      }
      const index = base.presets.findIndex(preset => preset.id === request.presetId);
      if (index === -1) {
        return { ok: false, error: 'preset_not_found' };
      }

      let nextName = base.presets[index].name;
      if (name !== undefined) {
        const nameCheck = validatePresetName(name, base.presets, request.presetId);
        if (!nameCheck.ok) {
          return { ok: false, error: nameCheck.error };
        }
        nextName = nameCheck.name;
      }

      const updatedPreset: CustomInstructionPreset = {
        ...base.presets[index],
        name: nextName,
        content: content !== undefined ? content : base.presets[index].content,
        updatedAt: now,
      };
      const nextPresets = [...base.presets];
      nextPresets[index] = updatedPreset;
      changedPresetIds.add(updatedPreset.id);
      nextState = {
        ...base,
        presets: nextPresets,
      };
      break;
    }

    case 'delete-preset': {
      if (typeof request.presetId !== 'string' || !request.presetId) {
        return { ok: false, error: 'invalid_request' };
      }
      if (!base.presets.some(preset => preset.id === request.presetId)) {
        return { ok: false, error: 'preset_not_found' };
      }
      if (base.presets.length <= 1) {
        return { ok: false, error: 'cannot_delete_last' };
      }
      const remaining = base.presets.filter(preset => preset.id !== request.presetId);
      const nextActiveId = base.activePresetId === request.presetId ? remaining[0].id : base.activePresetId;
      nextState = {
        ...base,
        activePresetId: nextActiveId,
        presets: remaining,
      };
      break;
    }

    case 'import-presets': {
      if (!request.payload || typeof request.payload !== 'object') {
        return { ok: false, error: 'invalid_request' };
      }

      if (request.strategy === 'add-single') {
        if (request.payload.kind !== 'single') {
          return { ok: false, error: 'invalid_request' };
        }
        const { name, content, customInstructionsEnabled } = request.payload;
        if (
          typeof name !== 'string' ||
          typeof content !== 'string' ||
          typeof customInstructionsEnabled !== 'boolean'
        ) {
          return { ok: false, error: 'invalid_request' };
        }

        const nextEnabled = customInstructionsEnabled ? true : base.customInstructionsEnabled;
        if (isInitialEmptyDefaultState(base)) {
          const resolvedName = resolveUniquePresetName(name, [], DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME);
          const updatedPreset: CustomInstructionPreset = {
            id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
            name: resolvedName,
            content,
            updatedAt: now,
          };
          createdPresetId = DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID;
          changedPresetIds.add(DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
          nextState = {
            schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
            customInstructionsEnabled: nextEnabled,
            activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
            presets: [updatedPreset],
          };
        } else {
          if (base.presets.length >= MAX_CUSTOM_INSTRUCTION_PRESETS) {
            return { ok: false, error: 'max_presets_exceeded' };
          }
          const existingIds = new Set(base.presets.map(preset => preset.id));
          const newId = generateCustomInstructionPresetId(existingIds, now);
          const resolvedName = resolveUniquePresetName(name, base.presets, DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME);
          const newPreset: CustomInstructionPreset = {
            id: newId,
            name: resolvedName,
            content,
            updatedAt: now,
          };
          createdPresetId = newId;
          changedPresetIds.add(newId);
          nextState = {
            schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
            customInstructionsEnabled: nextEnabled,
            activePresetId: newId,
            presets: [...base.presets, newPreset],
          };
        }
        break;
      }

      if (request.strategy === 'merge-bundle') {
        if (request.payload.kind !== 'bundle' || !Array.isArray(request.payload.presets) || request.payload.presets.length === 0) {
          return { ok: false, error: 'invalid_request' };
        }
        const nextPresets = [...base.presets];
        const existingIds = new Set(nextPresets.map(preset => preset.id));
        for (const incoming of request.payload.presets) {
          if (!incoming || typeof incoming !== 'object' || typeof incoming.name !== 'string' || typeof incoming.content !== 'string') {
            return { ok: false, error: 'invalid_request' };
          }
          const incomingNormalizedName =
            normalizePresetName(incoming.name).slice(0, MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH).trim() ||
            DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME;
          const isExactDuplicate = nextPresets.some(
            existing =>
              normalizePresetName(existing.name).toLowerCase() === incomingNormalizedName.toLowerCase() &&
              existing.content === incoming.content,
          );
          if (isExactDuplicate) {
            continue;
          }
          if (nextPresets.length >= MAX_CUSTOM_INSTRUCTION_PRESETS) {
            return { ok: false, error: 'max_presets_exceeded' };
          }
          const newId = generateCustomInstructionPresetId(existingIds, now);
          existingIds.add(newId);
          const uniqueName = resolveUniquePresetName(incoming.name, nextPresets, DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME);
          nextPresets.push({
            id: newId,
            name: uniqueName,
            content: incoming.content,
            updatedAt: now,
          });
          changedPresetIds.add(newId);
        }
        nextState = {
          schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
          customInstructionsEnabled: base.customInstructionsEnabled,
          activePresetId: base.activePresetId,
          presets: nextPresets,
        };
        break;
      }

      if (request.strategy === 'replace-all') {
        if (request.requireInitialEmpty && !isInitialEmptyDefaultState(base)) {
          return { ok: false, error: 'not_initial_empty' };
        }
        if (
          request.payload.kind !== 'bundle' ||
          !Array.isArray(request.payload.presets) ||
          request.payload.presets.length === 0 ||
          typeof request.payload.customInstructionsEnabled !== 'boolean'
        ) {
          return { ok: false, error: 'invalid_request' };
        }
        if (request.payload.presets.length > MAX_CUSTOM_INSTRUCTION_PRESETS) {
          return { ok: false, error: 'max_presets_exceeded' };
        }
        const nextPresets: CustomInstructionPreset[] = [];
        const usedIds = new Set<string>();
        let mappedActiveId: string | null = null;
        for (const incoming of request.payload.presets) {
          if (!incoming || typeof incoming !== 'object' || typeof incoming.name !== 'string' || typeof incoming.content !== 'string') {
            return { ok: false, error: 'invalid_request' };
          }
          const rawId = typeof incoming.id === 'string' && incoming.id.trim().length > 0 ? incoming.id.trim() : '';
          const id = rawId && !usedIds.has(rawId) ? rawId : generateCustomInstructionPresetId(usedIds, now);
          usedIds.add(id);
          const uniqueName = resolveUniquePresetName(incoming.name, nextPresets, DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME);
          const presetUpdatedAt =
            typeof incoming.updatedAt === 'number' && Number.isFinite(incoming.updatedAt) ? incoming.updatedAt : now;
          nextPresets.push({
            id,
            name: uniqueName,
            content: incoming.content,
            updatedAt: presetUpdatedAt,
          });
          changedPresetIds.add(id);
          if (incoming.id === request.payload.activePresetId && mappedActiveId === null) {
            mappedActiveId = id;
          }
        }
        nextState = {
          schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
          customInstructionsEnabled: request.payload.customInstructionsEnabled,
          activePresetId: mappedActiveId ?? nextPresets[0].id,
          presets: nextPresets,
        };
        break;
      }

      return { ok: false, error: 'invalid_request' };
    }

    default:
      return { ok: false, error: 'invalid_request' };
  }

  const nextRecord: CustomInstructionsRecord = {
    ...nextState,
    revision: nextRevision,
    updatedAt: now,
  };

  const canIncreaseSize =
    request.mode === 'create-preset' ||
    request.mode === 'update-preset' ||
    request.mode === 'import-presets';
  if (canIncreaseSize && !isRecordWithinCapacityBounds(nextRecord, changedPresetIds)) {
    return { ok: false, error: 'too_large' };
  }

  return {
    ok: true,
    record: nextRecord,
    ...(createdPresetId ? { createdPresetId } : {}),
  };
}