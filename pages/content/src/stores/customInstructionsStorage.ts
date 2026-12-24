/**
 * Chrome-local persistence for multi-preset custom instructions.
 *
 * All migration decisions and preset mutations are sent to the background owner
 * (`chrome-extension/src/background/custom-instructions.ts`), which serializes
 * reads, validation, capacity checks, and writes with a monotonic revision.
 * Content contexts never write `chrome.storage.local` directly.
 *
 * The Zustand store keeps its synchronous `localStorage` adapter for every
 * other preference, while `writeCustomInstructionsFilteredPageBlob` ensures
 * custom-instruction fields and presets never leak into host-page `localStorage`.
 */
import { createLogger } from '@extension/shared/lib/logger';
import {
  CUSTOM_INSTRUCTIONS_BUNDLE_EXPORT_FILE_NAME,
  CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME,
  CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
  CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_MUTATION_ERRORS,
  CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
  CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
  CUSTOM_INSTRUCTIONS_STORAGE_MAX_BYTES,
  DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME,
  MAX_CUSTOM_INSTRUCTION_PRESETS,
  areCustomInstructionsStatesEqual,
  generateCustomInstructionPresetId,
  getActiveCustomInstructionPreset,
  getCustomInstructionsUtf8ByteLength,
  isInitialEmptyDefaultState,
  isRecordWithinCapacityBounds,
  isSinglePresetWithinExportBound,
  normalizePresetName,
  resolveInitialCustomInstructions,
  resolveUniquePresetName,
  sanitizeCustomInstructionsRecord,
  serializePresetsBundleExport,
  serializeSinglePresetExport,
  type CustomInstructionPreset,
  type CustomInstructionsBundleImportPayload,
  type CustomInstructionsImportPayload,
  type CustomInstructionsImportStrategy,
  type CustomInstructionsLegacyValue,
  type CustomInstructionsMutationError,
  type CustomInstructionsMutationRequest,
  type CustomInstructionsMutationResponse,
  type CustomInstructionsRecord,
  type CustomInstructionsResolution,
  type CustomInstructionsSingleImportPayload,
  type CustomInstructionsSource,
  type CustomInstructionsState,
  type CustomInstructionsValue,
  type CustomInstructionsWriteRequest,
} from '@extension/shared/lib/custom-instructions';

export {
  CUSTOM_INSTRUCTIONS_BUNDLE_EXPORT_FILE_NAME,
  CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME,
  CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
  CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
  CUSTOM_INSTRUCTIONS_STORAGE_MAX_BYTES,
  getActiveCustomInstructionPreset,
  getCustomInstructionsUtf8ByteLength,
  isInitialEmptyDefaultState,
  resolveInitialCustomInstructions,
  serializePresetsBundleExport,
  serializeSinglePresetExport,
};
export type {
  CustomInstructionPreset,
  CustomInstructionsBundleImportPayload,
  CustomInstructionsImportPayload,
  CustomInstructionsImportStrategy,
  CustomInstructionsLegacyValue,
  CustomInstructionsMutationError,
  CustomInstructionsMutationResponse,
  CustomInstructionsRecord,
  CustomInstructionsResolution,
  CustomInstructionsSingleImportPayload,
  CustomInstructionsSource,
  CustomInstructionsState,
  CustomInstructionsValue,
};

const logger = createLogger('customInstructionsStorage');

const LEGACY_UI_STORE_STORAGE_KEY = 'mcp-super-assistant-ui-store';
const CUSTOM_INSTRUCTIONS_PREFERENCE_KEYS = ['customInstructions', 'customInstructionsEnabled'] as const;

export interface CustomInstructionsLoadResult {
  record: CustomInstructionsRecord | null;
  value: CustomInstructionsLegacyValue;
  shouldPersistToChrome: boolean;
  source: CustomInstructionsSource | 'unavailable';
  migrated: boolean;
  stale: boolean;
  storageError: boolean;
  confirmed: boolean;
}

export interface CustomInstructionsStorageUpdate {
  state: CustomInstructionsState;
  source: 'startup' | 'cross-tab' | 'mutation';
}

export type CustomInstructionsImportErrorCode =
  | 'too_large'
  | 'invalid_json'
  | 'missing_field'
  | 'unsupported_version'
  | 'max_presets_exceeded';

export type CustomInstructionsImportResult =
  | { ok: true; payload: CustomInstructionsImportPayload }
  | { ok: false; error: CustomInstructionsImportErrorCode };

export type CustomInstructionsExportResult = { ok: true; json: string } | { ok: false; error: 'too_large' };

let lastAppliedRevision = -1;
let lastAppliedState: CustomInstructionsState | null = null;
let localWriteRevision = 0;
let remoteApplyRevision = 0;

let storageApplier: ((update: CustomInstructionsStorageUpdate) => void) | null = null;
let initializationPromise: Promise<boolean> | null = null;
let storageSubscription: (() => void) | null = null;

function isMutationResponse(value: unknown): value is CustomInstructionsMutationResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.ok === true) {
    const record = candidate.record;
    return (
      typeof candidate.written === 'boolean' &&
      (record === null || sanitizeCustomInstructionsRecord(record) !== null)
    );
  }
  if (candidate.ok === false) {
    const error = candidate.error;
    const record = candidate.record;
    return (
      typeof error === 'string' &&
      CUSTOM_INSTRUCTIONS_MUTATION_ERRORS.has(error as CustomInstructionsMutationError) &&
      (record === undefined || record === null || sanitizeCustomInstructionsRecord(record) !== null)
    );
  }
  return false;
}

async function sendCustomInstructionsMutation(
  request: CustomInstructionsMutationRequest,
): Promise<CustomInstructionsMutationResponse | null> {
  try {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      return null;
    }
    const response: unknown = await chrome.runtime.sendMessage(request);
    if (!isMutationResponse(response)) {
      return null;
    }
    if (response.ok) {
      return {
        ...response,
        record: response.record === null ? null : sanitizeCustomInstructionsRecord(response.record),
      };
    }
    return {
      ...response,
      ...(response.record !== undefined
        ? { record: response.record === null ? null : sanitizeCustomInstructionsRecord(response.record) }
        : {}),
    };
  } catch (error) {
    logger.warn(`[customInstructionsStorage] Mutation (${request.mode}) request failed:`, error);
    return null;
  }
}

function applyAuthoritativeRecord(
  record: CustomInstructionsRecord,
  source: 'startup' | 'cross-tab' | 'mutation',
): boolean {
  if (record.revision < lastAppliedRevision) {
    return false;
  }
  if (record.revision === lastAppliedRevision) {
    if (record.revision > 0) {
      return false;
    }
    if (lastAppliedState && areCustomInstructionsStatesEqual(lastAppliedState, record)) {
      return false;
    }
  }

  lastAppliedRevision = record.revision;
  lastAppliedState = record;
  if (source === 'cross-tab') {
    remoteApplyRevision += 1;
  }

  storageApplier?.({ state: record, source });
  cleanupLegacyCustomInstructionsFromPageStorage();
  return true;
}

async function submitWriteOperation(
  request: CustomInstructionsWriteRequest,
): Promise<CustomInstructionsMutationResponse> {
  localWriteRevision += 1;
  const response = await sendCustomInstructionsMutation(request);
  if (!response) {
    return { ok: false, error: 'storage_error' };
  }

  if (response.ok) {
    if (response.record) {
      applyAuthoritativeRecord(response.record, 'mutation');
    } else {
      cleanupLegacyCustomInstructionsFromPageStorage();
    }
    return response;
  }

  if (response.record) {
    applyAuthoritativeRecord(response.record, 'mutation');
  }
  return response;
}

export function setCustomInstructionsEnabled(enabled: boolean): Promise<CustomInstructionsMutationResponse> {
  return submitWriteOperation({
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'set-enabled',
    enabled,
  });
}

export function selectCustomInstructionPreset(presetId: string): Promise<CustomInstructionsMutationResponse> {
  return submitWriteOperation({
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'select-preset',
    presetId,
  });
}

export function createCustomInstructionPreset(
  name: string,
  content: string,
  activate = true,
): Promise<CustomInstructionsMutationResponse> {
  return submitWriteOperation({
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'create-preset',
    name,
    content,
    activate,
  });
}

export function updateCustomInstructionPreset(
  presetId: string,
  patch: { name?: string; content?: string },
): Promise<CustomInstructionsMutationResponse> {
  return submitWriteOperation({
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'update-preset',
    presetId,
    patch,
  });
}

export function deleteCustomInstructionPreset(presetId: string): Promise<CustomInstructionsMutationResponse> {
  return submitWriteOperation({
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'delete-preset',
    presetId,
  });
}

export function importCustomInstructionPresets(
  strategy: CustomInstructionsImportStrategy,
  payload: CustomInstructionsImportPayload,
  options?: { requireInitialEmpty?: boolean },
): Promise<CustomInstructionsMutationResponse> {
  return submitWriteOperation({
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'import-presets',
    strategy,
    payload,
    ...(options?.requireInitialEmpty ? { requireInitialEmpty: true } : {}),
  });
}
export function readLegacyCustomInstructionsFromLocalStorage(): CustomInstructionsLegacyValue | null {
  try {
    if (typeof localStorage === 'undefined') {
      return null;
    }
    const raw = localStorage.getItem(LEGACY_UI_STORE_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw) as { state?: { preferences?: unknown } } | null;
    const preferences = parsed?.state?.preferences;
    if (!preferences || typeof preferences !== 'object') {
      return null;
    }
    const candidate = preferences as Partial<CustomInstructionsLegacyValue>;
    return {
      customInstructions: typeof candidate.customInstructions === 'string' ? candidate.customInstructions : '',
      customInstructionsEnabled:
        typeof candidate.customInstructionsEnabled === 'boolean' ? candidate.customInstructionsEnabled : false,
    };
  } catch {
    return null;
  }
}

export async function loadAndMigrateCustomInstructions(): Promise<CustomInstructionsLoadResult> {
  const revisionAtStart = localWriteRevision;
  const legacyStored = readLegacyCustomInstructionsFromLocalStorage();

  const response = await sendCustomInstructionsMutation({
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'migrate',
    value: legacyStored ?? { customInstructions: '', customInstructionsEnabled: false },
  });

  if (!response || !response.ok) {
    return {
      record: null,
      value: { customInstructions: '', customInstructionsEnabled: false },
      shouldPersistToChrome: false,
      source: 'unavailable',
      migrated: false,
      stale: false,
      storageError: true,
      confirmed: false,
    };
  }

  const stale = localWriteRevision !== revisionAtStart;

  if (!response.record) {
    return {
      record: null,
      value: { customInstructions: '', customInstructionsEnabled: false },
      shouldPersistToChrome: false,
      source: 'default',
      migrated: false,
      stale,
      storageError: false,
      confirmed: true,
    };
  }

  const activePreset = getActiveCustomInstructionPreset(response.record);
  return {
    record: response.record,
    value: {
      customInstructions: activePreset.content,
      customInstructionsEnabled: response.record.customInstructionsEnabled,
    },
    shouldPersistToChrome: false,
    source: response.written ? 'legacy' : 'chrome',
    migrated: response.written && !stale,
    stale,
    storageError: false,
    confirmed: true,
  };
}

export function subscribeCustomInstructionsStorageChanges(
  listener: (record: CustomInstructionsRecord) => void,
): () => void {
  if (typeof chrome === 'undefined' || !chrome.storage?.onChanged) {
    return () => {};
  }
  const handleChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    if (areaName !== 'local') {
      return;
    }
    const change = changes[CUSTOM_INSTRUCTIONS_STORAGE_KEY];
    if (!change) {
      return;
    }
    const record = sanitizeCustomInstructionsRecord(change.newValue);
    if (!record) {
      return;
    }
    listener(record);
  };
  chrome.storage.onChanged.addListener(handleChanged);
  return () => chrome.storage.onChanged.removeListener(handleChanged);
}

export function setCustomInstructionsStorageApplier(
  applier: (update: CustomInstructionsStorageUpdate) => void,
): void {
  storageApplier = applier;
}

function ensureStorageSubscription(): void {
  if (storageSubscription) {
    return;
  }
  storageSubscription = subscribeCustomInstructionsStorageChanges(record => {
    applyAuthoritativeRecord(record, 'cross-tab');
  });
}

interface PersistedPageBlob {
  state?: { preferences?: Record<string, unknown>; [key: string]: unknown };
  [key: string]: unknown;
}

function parsePageBlob(raw: string | null): PersistedPageBlob | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as PersistedPageBlob) : null;
  } catch {
    return null;
  }
}

function readInstructionFields(preferences: Record<string, unknown>): Partial<CustomInstructionsLegacyValue> | null {
  const fields: Partial<CustomInstructionsLegacyValue> = {};
  if (typeof preferences.customInstructions === 'string') {
    fields.customInstructions = preferences.customInstructions;
  }
  if (typeof preferences.customInstructionsEnabled === 'boolean') {
    fields.customInstructionsEnabled = preferences.customInstructionsEnabled;
  }
  return Object.keys(fields).length > 0 ? fields : null;
}

export function writeCustomInstructionsFilteredPageBlob(
  storage: Pick<Storage, 'getItem' | 'setItem'>,
  storageKey: string,
  nextSerializedState: string,
): void {
  try {
    const existingBlob = parsePageBlob(storage.getItem(storageKey));
    const nextBlob = parsePageBlob(nextSerializedState);
    if (!nextBlob) {
      return;
    }
    const preferences = nextBlob.state?.preferences;
    if (!preferences || typeof preferences !== 'object') {
      storage.setItem(storageKey, nextSerializedState);
      return;
    }
    for (const key of CUSTOM_INSTRUCTIONS_PREFERENCE_KEYS) {
      delete preferences[key];
    }
    const existingPreferences = existingBlob?.state?.preferences;
    const legacyFields =
      existingPreferences && typeof existingPreferences === 'object'
        ? readInstructionFields(existingPreferences)
        : null;
    if (legacyFields) {
      Object.assign(preferences, legacyFields);
    }
    storage.setItem(storageKey, JSON.stringify(nextBlob));
  } catch (error) {
    logger.warn('[customInstructionsStorage] Failed to filter page storage blob:', error);
  }
}

export function cleanupLegacyCustomInstructionsFromPageStorage(
  storageKey: string = LEGACY_UI_STORE_STORAGE_KEY,
): void {
  try {
    if (typeof localStorage === 'undefined') {
      return;
    }
    const raw = localStorage.getItem(storageKey);
    const blob = parsePageBlob(raw);
    const preferences = blob?.state?.preferences;
    if (!raw || !blob || !preferences || typeof preferences !== 'object') {
      return;
    }
    let changed = false;
    for (const key of CUSTOM_INSTRUCTIONS_PREFERENCE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(preferences, key)) {
        delete preferences[key];
        changed = true;
      }
    }
    if (changed) {
      localStorage.setItem(storageKey, JSON.stringify(blob));
    }
  } catch (error) {
    logger.warn('[customInstructionsStorage] Failed to clean legacy page storage fields:', error);
  }
}

export function initializeCustomInstructionsStorage(): Promise<boolean> {
  if (initializationPromise) {
    return initializationPromise;
  }

  const run = (async (): Promise<boolean> => {
    if (!storageApplier) {
      logger.warn('[customInstructionsStorage] No applier registered; skipping initialization');
      return false;
    }

    ensureStorageSubscription();
    const remoteRevisionAtStart = remoteApplyRevision;

    const loadResult = await loadAndMigrateCustomInstructions();
    if (loadResult.storageError) {
      return false;
    }

    if (loadResult.record) {
      if (loadResult.record.revision > 0) {
        applyAuthoritativeRecord(loadResult.record, 'startup');
      } else if (!loadResult.stale && remoteApplyRevision === remoteRevisionAtStart) {
        applyAuthoritativeRecord(loadResult.record, 'startup');
      }
    }

    if (loadResult.confirmed) {
      cleanupLegacyCustomInstructionsFromPageStorage();
    }

    return true;
  })();

  initializationPromise = run.then(
    success => {
      if (!success) {
        initializationPromise = null;
      }
      return success;
    },
    error => {
      initializationPromise = null;
      logger.warn('[customInstructionsStorage] Initialization failed:', error);
      return false;
    },
  );

  return initializationPromise;
}

export function getCustomInstructionsFileSizeLimit(fileName?: string): number {
  return fileName?.toLowerCase().endsWith('.json')
    ? CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES
    : CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES;
}

export interface CustomInstructionsImportFileInfo {
  name?: string;
  size: number;
}

export type CustomInstructionsImportPreflightResult = { ok: true } | { ok: false; error: 'too_large' };

export function preflightCustomInstructionsImportFile(
  file: CustomInstructionsImportFileInfo,
): CustomInstructionsImportPreflightResult {
  return file.size > getCustomInstructionsFileSizeLimit(file.name) ? { ok: false, error: 'too_large' } : { ok: true };
}

export function createCustomInstructionsExportFile(
  preset: { name?: string; content: string; customInstructionsEnabled: boolean },
  now: Date = new Date(),
): CustomInstructionsExportResult {
  const json = serializeSinglePresetExport(preset, preset.customInstructionsEnabled, now);
  if (getCustomInstructionsUtf8ByteLength(json) > CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES) {
    return { ok: false, error: 'too_large' };
  }
  return { ok: true, json };
}

export function createCustomInstructionsBundleExportFile(
  state: CustomInstructionsState,
  now: Date = new Date(),
): CustomInstructionsExportResult {
  const json = serializePresetsBundleExport(state, now);
  if (getCustomInstructionsUtf8ByteLength(json) > CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES) {
    return { ok: false, error: 'too_large' };
  }
  return { ok: true, json };
}

function derivePresetNameFromFileName(fileName?: string): string {
  if (!fileName) {
    return DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME;
  }
  const base = fileName.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
  return resolveUniquePresetName(base, [], DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME);
}

export function parseCustomInstructionsImport(rawText: string, fileName?: string): CustomInstructionsImportResult {
  const trimmed = rawText.trim();
  const looksLikeJson = (fileName?.toLowerCase().endsWith('.json') ?? false) || trimmed.startsWith('{');
  const fileLimit = looksLikeJson
    ? CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES
    : CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES;

  if (getCustomInstructionsUtf8ByteLength(rawText) > fileLimit) {
    return { ok: false, error: 'too_large' };
  }

  if (!looksLikeJson) {
    const name = derivePresetNameFromFileName(fileName);
    const enabled = trimmed.length > 0;
    if (!isSinglePresetWithinExportBound({ name, content: rawText }, enabled)) {
      return { ok: false, error: 'too_large' };
    }
    return {
      ok: true,
      payload: {
        kind: 'single',
        name,
        content: rawText,
        customInstructionsEnabled: enabled,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'invalid_json' };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'missing_field' };
  }

  const candidate = parsed as Record<string, unknown>;
  if (typeof candidate.schemaVersion === 'number' && candidate.schemaVersion > CUSTOM_INSTRUCTIONS_SCHEMA_VERSION) {
    return { ok: false, error: 'unsupported_version' };
  }

  if (candidate.schemaVersion === CUSTOM_INSTRUCTIONS_SCHEMA_VERSION || Array.isArray(candidate.presets)) {
    if (!Array.isArray(candidate.presets) || candidate.presets.length === 0) {
      return { ok: false, error: 'missing_field' };
    }
    if (candidate.presets.length > MAX_CUSTOM_INSTRUCTION_PRESETS) {
      return { ok: false, error: 'max_presets_exceeded' };
    }

    const now = Date.now();
    const presets: CustomInstructionPreset[] = [];
    const usedIds = new Set<string>();
    let mappedActiveId: string | null = null;

    for (const rawPreset of candidate.presets) {
      if (!rawPreset || typeof rawPreset !== 'object' || Array.isArray(rawPreset)) {
        return { ok: false, error: 'missing_field' };
      }
      const p = rawPreset as Record<string, unknown>;
      if (typeof p.name !== 'string' || typeof p.content !== 'string') {
        return { ok: false, error: 'missing_field' };
      }
      const normalizedName = normalizePresetName(p.name);
      if (!normalizedName) {
        return { ok: false, error: 'missing_field' };
      }
      const rawId = typeof p.id === 'string' && p.id.trim().length > 0 ? p.id.trim() : '';
      const id = rawId && !usedIds.has(rawId) ? rawId : generateCustomInstructionPresetId(usedIds, now);
      usedIds.add(id);
      const safeName = resolveUniquePresetName(normalizedName, presets, DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME);
      const presetUpdatedAt =
        typeof p.updatedAt === 'number' && Number.isFinite(p.updatedAt) ? p.updatedAt : now;
      presets.push({
        id,
        name: safeName,
        content: p.content,
        updatedAt: presetUpdatedAt,
      });
      if (typeof candidate.activePresetId === 'string' && p.id === candidate.activePresetId && mappedActiveId === null) {
        mappedActiveId = id;
      }
    }

    const enabled =
      typeof candidate.customInstructionsEnabled === 'boolean'
        ? candidate.customInstructionsEnabled
        : presets.some(preset => preset.content.trim().length > 0);
    const activePresetId = mappedActiveId ?? presets[0].id;

    const bundleRecord: CustomInstructionsRecord = {
      schemaVersion: CUSTOM_INSTRUCTIONS_SCHEMA_VERSION,
      customInstructionsEnabled: enabled,
      activePresetId,
      presets,
      revision: 1,
      updatedAt: now,
    };
    if (!isRecordWithinCapacityBounds(bundleRecord)) {
      return { ok: false, error: 'too_large' };
    }

    return {
      ok: true,
      payload: {
        kind: 'bundle',
        customInstructionsEnabled: enabled,
        activePresetId,
        presets,
      },
    };
  }

  if (typeof candidate.customInstructions !== 'string') {
    return { ok: false, error: 'missing_field' };
  }

  const rawName =
    typeof candidate.name === 'string' && normalizePresetName(candidate.name)
      ? candidate.name
      : derivePresetNameFromFileName(fileName);
  const name = resolveUniquePresetName(rawName, [], DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME);
  const enabled =
    typeof candidate.customInstructionsEnabled === 'boolean'
      ? candidate.customInstructionsEnabled
      : candidate.customInstructions.trim().length > 0;

  if (!isSinglePresetWithinExportBound({ name, content: candidate.customInstructions }, enabled)) {
    return { ok: false, error: 'too_large' };
  }

  return {
    ok: true,
    payload: {
      kind: 'single',
      name,
      content: candidate.customInstructions,
      customInstructionsEnabled: enabled,
    },
  };
}

export function resetCustomInstructionsStorageForTesting(): void {
  storageSubscription?.();
  storageSubscription = null;
  initializationPromise = null;
  localWriteRevision = 0;
  remoteApplyRevision = 0;
  lastAppliedRevision = -1;
  lastAppliedState = null;
}
