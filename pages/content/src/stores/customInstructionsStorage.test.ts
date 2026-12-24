// Run: pnpm dlx tsx --test pages/content/src/stores/customInstructionsStorage.test.ts
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { handleCustomInstructionsMutation } from '../../../../chrome-extension/src/background/custom-instructions';
import {
  CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
  CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES,
  CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
  CUSTOM_INSTRUCTIONS_STORAGE_MAX_BYTES,
  DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
  DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME,
  MAX_CUSTOM_INSTRUCTION_PRESETS,
  MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH,
  applyCustomInstructionsOperation,
  isInitialEmptyDefaultState,
  resolveUniquePresetName,
  sanitizeCustomInstructionsRecord,
  validatePresetName,
  type CustomInstructionsRecord,
} from '@extension/shared/lib/custom-instructions';
import {
  cleanupLegacyCustomInstructionsFromPageStorage,
  createCustomInstructionPreset,
  createCustomInstructionsBundleExportFile,
  createCustomInstructionsExportFile,
  deleteCustomInstructionPreset,
  getActiveCustomInstructionPreset,
  getCustomInstructionsFileSizeLimit,
  getCustomInstructionsUtf8ByteLength,
  importCustomInstructionPresets,
  loadAndMigrateCustomInstructions,
  parseCustomInstructionsImport,
  preflightCustomInstructionsImportFile,
  resetCustomInstructionsStorageForTesting,
  resolveInitialCustomInstructions,
  selectCustomInstructionPreset,
  serializeSinglePresetExport,
  setCustomInstructionsEnabled,
  subscribeCustomInstructionsStorageChanges,
  updateCustomInstructionPreset,
  writeCustomInstructionsFilteredPageBlob,
  type CustomInstructionsValue,
} from './customInstructionsStorage';

type StorageChangeListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;

const globalScope = globalThis as unknown as { chrome?: unknown; localStorage?: unknown };
const LEGACY_UI_STORE_KEY = 'mcp-super-assistant-ui-store';

const mutationTransport = (message: unknown) =>
  new Promise(resolve => {
    handleCustomInstructionsMutation(message, resolve);
  });

beforeEach(() => {
  resetCustomInstructionsStorageForTesting();
  globalScope.chrome = undefined;
  globalScope.localStorage = undefined;
});

function installChromeMock(initialData: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initialData };
  const listeners = new Set<StorageChangeListener>();

  const chromeMock = {
    runtime: { sendMessage: mutationTransport },
    storage: {
      local: {
        async get(key: string) {
          return key in data ? { [key]: data[key] } : {};
        },
        async set(items: Record<string, unknown>) {
          const changes: Record<string, chrome.storage.StorageChange> = {};
          for (const [key, newValue] of Object.entries(items)) {
            changes[key] = { oldValue: data[key], newValue };
            data[key] = newValue;
          }
          for (const listener of listeners) {
            listener(changes, 'local');
          }
        },
        async remove(key: string) {
          delete data[key];
        },
      },
      onChanged: {
        addListener(listener: StorageChangeListener) {
          listeners.add(listener);
        },
        removeListener(listener: StorageChangeListener) {
          listeners.delete(listener);
        },
      },
    },
  };

  const previousChrome = globalScope.chrome;
  globalScope.chrome = chromeMock;

  return {
    data,
    emit(changes: Record<string, chrome.storage.StorageChange>, areaName = 'local') {
      for (const listener of listeners) {
        listener(changes, areaName);
      }
    },
    listenerCount() {
      return listeners.size;
    },
    restore() {
      globalScope.chrome = previousChrome;
    },
  };
}

function installLocalStorageMock(initialValue: CustomInstructionsValue | null) {
  const data = new Map<string, string>();
  if (initialValue) {
    data.set(LEGACY_UI_STORE_KEY, JSON.stringify({ state: { preferences: initialValue }, version: 0 }));
  }

  const previousLocalStorage = globalScope.localStorage;
  globalScope.localStorage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value);
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
  };

  return {
    data,
    restore() {
      globalScope.localStorage = previousLocalStorage;
    },
  };
}

const recordFrom = (value: unknown) => value as CustomInstructionsRecord | undefined;

test('resolveInitialCustomInstructions: valid v1 chrome record wraps lazily with revision 0 and beats legacy', () => {
  const result = resolveInitialCustomInstructions(
    { customInstructions: '', customInstructionsEnabled: false, updatedAt: 1 },
    { customInstructions: 'legacy prompt', customInstructionsEnabled: true },
  );

  assert.equal(result.source, 'chrome');
  assert.equal(result.shouldPersistToChrome, false);
  assert.equal(result.record?.revision, 0);
  assert.equal(result.record?.customInstructionsEnabled, false);
  assert.equal(result.record?.presets.length, 1);
  assert.equal(result.record?.presets[0].id, DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
  assert.equal(result.record?.presets[0].content, '');
});

test('v1 lossless lazy upgrade preserves >512 KiB (~1 MiB) historical content without dropping or writing', async () => {
  const longLegacy = '中'.repeat(Math.floor((1024 * 1024) / 3));
  const chromeMock = installChromeMock({
    [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: {
      customInstructions: longLegacy,
      customInstructionsEnabled: true,
      updatedAt: 100,
    },
  });
  const localStorageMock = installLocalStorageMock(null);

  try {
    const result = await loadAndMigrateCustomInstructions();
    assert.equal(result.source, 'chrome');
    assert.equal(result.migrated, false);
    assert.equal(result.record?.revision, 0);
    assert.equal(result.value.customInstructions, longLegacy);
    assert.equal(result.value.customInstructionsEnabled, true);
    // Still raw v1 in storage until next write (lazy upgrade)
    assert.equal('presets' in (chromeMock.data[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as object), false);
  } finally {
    chromeMock.restore();
    localStorageMock.restore();
  }
});

test('loadAndMigrateCustomInstructions: migrates non-default legacy localStorage into v2 record with revision 1', async () => {
  const chromeMock = installChromeMock();
  const localStorageMock = installLocalStorageMock({
    customInstructions: 'legacy prompt',
    customInstructionsEnabled: true,
  });

  try {
    const result = await loadAndMigrateCustomInstructions();
    assert.equal(result.source, 'legacy');
    assert.equal(result.migrated, true);
    assert.equal(result.record?.schemaVersion, 2);
    assert.equal(result.record?.revision, 1);
    assert.equal(result.value.customInstructions, 'legacy prompt');
    assert.equal(result.value.customInstructionsEnabled, true);

    const stored = recordFrom(chromeMock.data[CUSTOM_INSTRUCTIONS_STORAGE_KEY]);
    assert.equal(stored?.schemaVersion, 2);
    assert.equal(stored?.revision, 1);
    assert.equal(stored?.presets.length, 1);
    assert.equal(stored?.presets[0].content, 'legacy prompt');
    assert.equal('customInstructions' in (stored as unknown as object), false);
  } finally {
    chromeMock.restore();
    localStorageMock.restore();
  }
});

test('loadAndMigrateCustomInstructions: untouched origin writes no empty tombstone', async () => {
  const chromeMock = installChromeMock();
  const localStorageMock = installLocalStorageMock(null);

  try {
    const result = await loadAndMigrateCustomInstructions();
    assert.equal(result.source, 'default');
    assert.equal(result.migrated, false);
    assert.equal(result.record, null);
    assert.equal(CUSTOM_INSTRUCTIONS_STORAGE_KEY in chromeMock.data, false);
  } finally {
    chromeMock.restore();
    localStorageMock.restore();
  }
});

test('name helpers: normalize, case-insensitive duplicate check, and bounded unique suffix', () => {
  assert.deepEqual(validatePresetName('  Code\nReview  ', []), { ok: true, name: 'Code Review' });
  assert.deepEqual(validatePresetName('   ', []), { ok: false, error: 'invalid_name' });
  assert.deepEqual(validatePresetName('a'.repeat(MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH + 1), []), {
    ok: false,
    error: 'invalid_name',
  });
  assert.deepEqual(validatePresetName('code review', [{ id: '1', name: 'Code Review' }]), {
    ok: false,
    error: 'duplicate_name',
  });
  assert.deepEqual(validatePresetName('code review', [{ id: '1', name: 'Code Review' }], '1'), {
    ok: true,
    name: 'code review',
  });

  const longName = 'X'.repeat(MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH);
  const unique = resolveUniquePresetName(longName, [{ name: longName }]);
  assert.ok(unique.length <= MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH);
  assert.ok(unique.endsWith(' (2)'));
});

test('operation reducer: create, rename, select, delete, fallback to remaining[0], and protect last preset', async () => {
  const chromeMock = installChromeMock();
  try {
    const enableRes = await setCustomInstructionsEnabled(true);
    assert.equal(enableRes.ok, true);
    assert.equal(enableRes.record?.revision, 1);

    const createRes = await createCustomInstructionPreset('Code Review', 'Be strict', true);
    assert.equal(createRes.ok, true);
    assert.ok(createRes.createdPresetId);
    assert.equal(createRes.record?.revision, 2);
    assert.equal(createRes.record?.activePresetId, createRes.createdPresetId);
    assert.equal(createRes.record?.presets.length, 2);

    // Manual duplicate name (case-insensitive) is rejected
    const dupRes = await createCustomInstructionPreset('code review', 'Dup', true);
    assert.equal(dupRes.ok, false);
    if (!dupRes.ok) assert.equal(dupRes.error, 'duplicate_name');

    // Rename works
    const renameRes = await updateCustomInstructionPreset(createRes.createdPresetId!, { name: 'PR Review' });
    assert.equal(renameRes.ok, true);
    assert.equal(getActiveCustomInstructionPreset(renameRes.record!).name, 'PR Review');

    // Select default
    const selectRes = await selectCustomInstructionPreset(DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
    assert.equal(selectRes.ok, true);
    assert.equal(selectRes.record?.activePresetId, DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);

    // Switch back to PR Review and delete it -> falls back to remaining[0] and keeps enabled=true
    await selectCustomInstructionPreset(createRes.createdPresetId!);
    const delRes = await deleteCustomInstructionPreset(createRes.createdPresetId!);
    assert.equal(delRes.ok, true);
    assert.equal(delRes.record?.presets.length, 1);
    assert.equal(delRes.record?.activePresetId, DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
    assert.equal(delRes.record?.customInstructionsEnabled, true);

    // Deleting last preset is rejected
    const delLast = await deleteCustomInstructionPreset(DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
    assert.equal(delLast.ok, false);
    if (!delLast.ok) assert.equal(delLast.error, 'cannot_delete_last');

    // Missing preset returns preset_not_found with authoritative record
    const missingRes = await updateCustomInstructionPreset('non-existent', { content: 'x' });
    assert.equal(missingRes.ok, false);
    if (!missingRes.ok) {
      assert.equal(missingRes.error, 'preset_not_found');
      assert.equal(missingRes.record?.presets.length, 1);
    }
  } finally {
    chromeMock.restore();
  }
});

test('operation reducer: rejects creating beyond 50 presets', () => {
  const presets = Array.from({ length: MAX_CUSTOM_INSTRUCTION_PRESETS }, (_, idx) => ({
    id: `p-${idx}`,
    name: `Preset ${idx}`,
    content: '',
    updatedAt: 1,
  }));
  const record: CustomInstructionsRecord = {
    schemaVersion: 2,
    customInstructionsEnabled: false,
    activePresetId: 'p-0',
    presets,
    revision: 1,
    updatedAt: 1,
  };
  const result = applyCustomInstructionsOperation(record, {
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'create-preset',
    name: 'Preset 51',
    content: 'hi',
  });
  assert.deepEqual(result, { ok: false, error: 'max_presets_exceeded' });
});
test('tiered capacity checks: plain text 512 KiB, single ~1 MiB CJK JSON, escape inflation, and >4 MiB bundle', () => {
  assert.equal(getCustomInstructionsFileSizeLimit('backup.txt'), CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES);
  assert.equal(getCustomInstructionsFileSizeLimit('BACKUP.JSON'), CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES);
  assert.equal(getCustomInstructionsFileSizeLimit(), CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES);

  assert.deepEqual(preflightCustomInstructionsImportFile({ name: 'huge.txt', size: CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES + 1 }), {
    ok: false,
    error: 'too_large',
  });
  assert.deepEqual(
    preflightCustomInstructionsImportFile({ name: 'huge.json', size: CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES + 1 }),
    { ok: false, error: 'too_large' },
  );
  assert.deepEqual(
    preflightCustomInstructionsImportFile({ name: 'ok.json', size: CUSTOM_INSTRUCTIONS_BUNDLE_JSON_MAX_BYTES }),
    { ok: true },
  );

  // Exact 512 KiB plain text accepted, +1 byte rejected
  const exactText = 'a'.repeat(CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES);
  const parsedTxt = parseCustomInstructionsImport(exactText, 'rules.txt');
  assert.equal(parsedTxt.ok, true);
  if (parsedTxt.ok && parsedTxt.payload.kind === 'single') {
    assert.equal(parsedTxt.payload.name, 'rules');
    assert.equal(parsedTxt.payload.content, exactText);
    assert.equal(parsedTxt.payload.customInstructionsEnabled, true);
  }
  assert.deepEqual(parseCustomInstructionsImport('a'.repeat(CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES + 1), 'rules.txt'), {
    ok: false,
    error: 'too_large',
  });

  // ~1 MiB CJK single preset exports and imports back cleanly
  const cjk = '中'.repeat(Math.floor((1024 * 1024) / 3));
  const exported = createCustomInstructionsExportFile({ name: '中文预设', content: cjk, customInstructionsEnabled: true });
  assert.equal(exported.ok, true);
  if (exported.ok) {
    const reimported = parseCustomInstructionsImport(exported.json, 'backup.json');
    assert.equal(reimported.ok, true);
    if (reimported.ok && reimported.payload.kind === 'single') {
      assert.equal(reimported.payload.name, '中文预设');
      assert.equal(reimported.payload.content, cjk);
      assert.equal(reimported.payload.customInstructionsEnabled, true);
    }
  }

  // \u0000 escape inflation refused by single export and write reducer
  const inflated = '\u0000'.repeat(CUSTOM_INSTRUCTIONS_IMPORT_MAX_BYTES + 50_000);
  assert.deepEqual(createCustomInstructionsExportFile({ name: 'Nulls', content: inflated, customInstructionsEnabled: true }), {
    ok: false,
    error: 'too_large',
  });
  assert.deepEqual(
    applyCustomInstructionsOperation(null, {
      type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
      mode: 'create-preset',
      name: 'Nulls',
      content: inflated,
    }),
    { ok: false, error: 'too_large' },
  );

  // Whole bundle exceeding 4 MiB is rejected atomically
  const bigChunk = 'b'.repeat(2 * 1024 * 1024);
  const twoPresets: CustomInstructionsRecord = {
    schemaVersion: 2,
    customInstructionsEnabled: true,
    activePresetId: 'p1',
    presets: [
      { id: 'p1', name: 'One', content: bigChunk, updatedAt: 1 },
      { id: 'p2', name: 'Two', content: bigChunk, updatedAt: 1 },
    ],
    revision: 1,
    updatedAt: 1,
  };
  const overflow = applyCustomInstructionsOperation(twoPresets, {
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'create-preset',
    name: 'Three',
    content: 'c'.repeat(200 * 1024),
  });
  assert.deepEqual(overflow, { ok: false, error: 'too_large' });
  assert.ok(CUSTOM_INSTRUCTIONS_STORAGE_MAX_BYTES === 4 * 1024 * 1024);
});

test('import parser rejects schemaVersion > 2, malformed JSON, and >50 presets', () => {
  assert.deepEqual(parseCustomInstructionsImport(JSON.stringify({ schemaVersion: 3, presets: [] }), 'future.json'), {
    ok: false,
    error: 'unsupported_version',
  });
  assert.deepEqual(parseCustomInstructionsImport('{bad json', 'broken.json'), {
    ok: false,
    error: 'invalid_json',
  });
  assert.deepEqual(parseCustomInstructionsImport(JSON.stringify({ foo: 'bar' }), 'missing.json'), {
    ok: false,
    error: 'missing_field',
  });
  const tooMany = Array.from({ length: MAX_CUSTOM_INSTRUCTION_PRESETS + 1 }, (_, i) => ({
    id: `p${i}`,
    name: `Preset ${i}`,
    content: 'x',
    updatedAt: 1,
  }));
  assert.deepEqual(
    parseCustomInstructionsImport(JSON.stringify({ schemaVersion: 2, presets: tooMany }), 'too-many.json'),
    { ok: false, error: 'max_presets_exceeded' },
  );
});

test('bundle export/import: merge-bundle keeps activePresetId & enabled unchanged, skips exact dupes, suffixes collisions; replace-all replaces atomically', async () => {
  const chromeMock = installChromeMock();
  try {
    await setCustomInstructionsEnabled(false);
    await updateCustomInstructionPreset(DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, { name: 'Work', content: 'Local work' });
    const second = await createCustomInstructionPreset('Review', 'Local review', false);
    assert.equal(second.ok, true);
    // Active is still 'default' (Work), enabled is false

    const bundleJson = createCustomInstructionsBundleExportFile(
      {
        schemaVersion: 2,
        customInstructionsEnabled: true,
        activePresetId: 'b2',
        presets: [
          { id: 'b1', name: 'Work', content: 'Local work', updatedAt: 10 }, // exact duplicate -> skipped
          { id: 'b2', name: 'Review', content: 'Incoming review', updatedAt: 20 }, // name collision -> Review (2)
          { id: 'b3', name: 'Docs', content: 'Write docs', updatedAt: 30 }, // new
        ],
      },
      new Date('2026-12-23T00:00:00.000Z'),
    );
    assert.equal(bundleJson.ok, true);
    if (!bundleJson.ok) return;

    const parsed = parseCustomInstructionsImport(bundleJson.json, 'bundle.json');
    assert.equal(parsed.ok, true);
    if (!parsed.ok || parsed.payload.kind !== 'bundle') assert.fail('expected bundle');

    const merged = await importCustomInstructionPresets('merge-bundle', parsed.payload);
    assert.equal(merged.ok, true);
    assert.equal(merged.record?.activePresetId, DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
    assert.equal(merged.record?.customInstructionsEnabled, false);
    assert.deepEqual(
      merged.record?.presets.map(p => p.name),
      ['Work', 'Review', 'Review (2)', 'Docs'],
    );

    const replaced = await importCustomInstructionPresets('replace-all', parsed.payload);
    assert.equal(replaced.ok, true);
    assert.equal(replaced.record?.customInstructionsEnabled, true);
    assert.equal(replaced.record?.activePresetId, 'b2');
    assert.deepEqual(
      replaced.record?.presets.map(p => p.name),
      ['Work', 'Review', 'Docs'],
    );
  } finally {
    chromeMock.restore();
  }
});

test('single import: replaces initial empty default in place, otherwise appends with unique suffix and never forces enabled off', async () => {
  const chromeMock = installChromeMock();
  try {
    const first = await importCustomInstructionPresets('add-single', {
      kind: 'single',
      name: 'Coding',
      content: 'Use TS',
      customInstructionsEnabled: true,
    });
    assert.equal(first.ok, true);
    assert.equal(first.record?.presets.length, 1);
    assert.equal(first.record?.presets[0].id, DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
    assert.equal(first.record?.presets[0].name, 'Coding');
    assert.equal(first.record?.customInstructionsEnabled, true);

    // Second import with same name and enabled=false appends Coding (2) and keeps global enabled=true
    const second = await importCustomInstructionPresets('add-single', {
      kind: 'single',
      name: 'Coding',
      content: 'Use Rust',
      customInstructionsEnabled: false,
    });
    assert.equal(second.ok, true);
    assert.equal(second.record?.presets.length, 2);
    assert.equal(second.record?.presets[1].name, 'Coding (2)');
    assert.equal(second.record?.activePresetId, second.record?.presets[1].id);
    assert.equal(second.record?.customInstructionsEnabled, true);
  } finally {
    chromeMock.restore();
  }
});

test('subscribeCustomInstructionsStorageChanges: normalizes both v1 and v2 records and ignores unrelated/invalid changes', () => {
  const chromeMock = installChromeMock();
  const received: CustomInstructionsRecord[] = [];

  try {
    const unsubscribe = subscribeCustomInstructionsStorageChanges(record => received.push(record));

    chromeMock.emit({
      [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: {
        newValue: { customInstructions: 'v1 text', customInstructionsEnabled: true },
      },
    });
    assert.equal(received.length, 1);
    assert.equal(received[0].revision, 0);
    assert.equal(received[0].presets[0].content, 'v1 text');

    chromeMock.emit(
      {
        [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: {
          newValue: { customInstructions: 'sync ignored', customInstructionsEnabled: true },
        },
      },
      'sync',
    );
    chromeMock.emit({ mcp_unrelated_key: { newValue: 1 } });
    chromeMock.emit({
      [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: { newValue: { schemaVersion: 2, presets: [] } },
    });
    assert.equal(received.length, 1);

    unsubscribe();
    assert.equal(chromeMock.listenerCount(), 0);
  } finally {
    chromeMock.restore();
  }
});

test('page blob adapter strips instruction fields, preserves legacy until cleaned, and cleanup removes only instruction fields', () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  };

  writeCustomInstructionsFilteredPageBlob(
    storage,
    LEGACY_UI_STORE_KEY,
    JSON.stringify({ state: { preferences: { autoSubmit: true, customInstructions: 'x', customInstructionsEnabled: true } }, version: 0 }),
  );
  const freshBlob = JSON.parse(data.get(LEGACY_UI_STORE_KEY) ?? '{}');
  assert.equal('customInstructions' in freshBlob.state.preferences, false);
  assert.equal(freshBlob.state.preferences.autoSubmit, true);

  data.set(
    LEGACY_UI_STORE_KEY,
    JSON.stringify({ state: { preferences: { autoSubmit: true, customInstructions: 'old', customInstructionsEnabled: true } }, version: 0 }),
  );
  writeCustomInstructionsFilteredPageBlob(
    storage,
    LEGACY_UI_STORE_KEY,
    JSON.stringify({ state: { preferences: { autoSubmit: false, customInstructions: 'new', customInstructionsEnabled: false } }, version: 0 }),
  );
  const keptBlob = JSON.parse(data.get(LEGACY_UI_STORE_KEY) ?? '{}');
  assert.equal(keptBlob.state.preferences.customInstructions, 'old');
  assert.equal(keptBlob.state.preferences.autoSubmit, false);

  globalScope.localStorage = storage;
  cleanupLegacyCustomInstructionsFromPageStorage();
  const cleaned = JSON.parse(data.get(LEGACY_UI_STORE_KEY) ?? '{}');
  assert.equal('customInstructions' in cleaned.state.preferences, false);
  assert.equal('customInstructionsEnabled' in cleaned.state.preferences, false);
  assert.equal(cleaned.state.preferences.autoSubmit, false);
});

test('sanitizeCustomInstructionsRecord: repairs missing activePresetId and rejects empty presets', () => {
  const repaired = sanitizeCustomInstructionsRecord({
    schemaVersion: 2,
    customInstructionsEnabled: true,
    activePresetId: 'missing-id',
    presets: [{ id: 'p1', name: 'One', content: 'hello', updatedAt: 1 }],
    revision: 3,
    updatedAt: 1,
  });
  assert.equal(repaired?.activePresetId, 'p1');
  assert.equal(repaired?.revision, 3);
  assert.equal(sanitizeCustomInstructionsRecord({ schemaVersion: 2, customInstructionsEnabled: true, presets: [] }), null);
  assert.equal(DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME, 'Default');
  assert.ok(getCustomInstructionsUtf8ByteLength(serializeSinglePresetExport({ name: 'A', content: 'B' }, true)) <= CUSTOM_INSTRUCTIONS_JSON_MAX_BYTES);
  assert.equal(CUSTOM_INSTRUCTIONS_EXPORT_TYPE, 'mcp-superassistant-custom-instructions');
});

test('P1-2: over-4MiB migrated record still allows set-enabled, select-preset, and delete-preset', () => {
  const huge = 'x'.repeat(2_200_000);
  const oversizedRecord: CustomInstructionsRecord = {
    schemaVersion: 2,
    customInstructionsEnabled: true,
    activePresetId: 'p1',
    presets: [
      { id: 'p1', name: 'Huge 1', content: huge, updatedAt: 1 },
      { id: 'p2', name: 'Huge 2', content: huge, updatedAt: 1 },
    ],
    revision: 1,
    updatedAt: 1,
  };

  const toggleRes = applyCustomInstructionsOperation(oversizedRecord, {
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'set-enabled',
    enabled: false,
  });
  assert.equal(toggleRes.ok, true);
  if (toggleRes.ok) assert.equal(toggleRes.record.customInstructionsEnabled, false);

  const selectRes = applyCustomInstructionsOperation(oversizedRecord, {
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'select-preset',
    presetId: 'p2',
  });
  assert.equal(selectRes.ok, true);
  if (selectRes.ok) assert.equal(selectRes.record.activePresetId, 'p2');

  const deleteRes = applyCustomInstructionsOperation(oversizedRecord, {
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'delete-preset',
    presetId: 'p2',
  });
  assert.equal(deleteRes.ok, true);
  if (deleteRes.ok) assert.equal(deleteRes.record.presets.length, 1);
});

test('P1-3: renamed empty default is not initial empty, and replace-all requireInitialEmpty guards against races', () => {
  assert.equal(
    isInitialEmptyDefaultState({
      presets: [{ id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: '', updatedAt: 1 }],
    }),
    true,
  );
  assert.equal(
    isInitialEmptyDefaultState({
      presets: [{ id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Renamed Empty', content: '', updatedAt: 1 }],
    }),
    false,
  );

  const renamedRecord: CustomInstructionsRecord = {
    schemaVersion: 2,
    customInstructionsEnabled: false,
    activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
    presets: [{ id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Renamed Empty', content: '', updatedAt: 1 }],
    revision: 1,
    updatedAt: 1,
  };
  const addRes = applyCustomInstructionsOperation(renamedRecord, {
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'import-presets',
    strategy: 'add-single',
    payload: { kind: 'single', name: 'Imported', content: 'rule', customInstructionsEnabled: true },
  });
  assert.equal(addRes.ok, true);
  if (addRes.ok) {
    assert.equal(addRes.record.presets.length, 2);
    assert.equal(addRes.record.presets[0].name, 'Renamed Empty');
  }

  const bundlePayload = {
    kind: 'bundle' as const,
    customInstructionsEnabled: true,
    activePresetId: 'b1',
    presets: [{ id: 'b1', name: 'B1', content: 'bundle content', updatedAt: 2 }],
  };
  const guardedReject = applyCustomInstructionsOperation(renamedRecord, {
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'import-presets',
    strategy: 'replace-all',
    requireInitialEmpty: true,
    payload: bundlePayload,
  });
  assert.deepEqual(guardedReject, { ok: false, error: 'not_initial_empty' });

  const guardedAccept = applyCustomInstructionsOperation(null, {
    type: CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
    mode: 'import-presets',
    strategy: 'replace-all',
    requireInitialEmpty: true,
    payload: bundlePayload,
  });
  assert.equal(guardedAccept.ok, true);
  if (guardedAccept.ok) {
    assert.equal(guardedAccept.record.presets.length, 1);
    assert.equal(guardedAccept.record.presets[0].name, 'B1');
  }
});

test('baseline regressions: enabled=true empty legacy migration and flexible v1 JSON import', async () => {
  // 1. Legacy enabled=true with empty content migrates and cleans up
  const chromeMock = installChromeMock();
  const localStorageMock = installLocalStorageMock({ customInstructions: '', customInstructionsEnabled: true });
  try {
    const result = await loadAndMigrateCustomInstructions();
    assert.equal(result.source, 'legacy');
    assert.equal(result.migrated, true);
    assert.equal(result.record?.customInstructionsEnabled, true);
    assert.equal(result.record?.presets[0].content, '');
    assert.equal(CUSTOM_INSTRUCTIONS_STORAGE_KEY in chromeMock.data, true);
  } finally {
    chromeMock.restore();
    localStorageMock.restore();
  }

  // 2. v1 JSON without boolean customInstructionsEnabled defaults to true
  const noBool = parseCustomInstructionsImport(
    JSON.stringify({ schemaVersion: 1, type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE, customInstructions: 'legacy rule' }),
    'v1-no-bool.json',
  );
  assert.equal(noBool.ok, true);
  if (noBool.ok && noBool.payload.kind === 'single') {
    assert.equal(noBool.payload.content, 'legacy rule');
    assert.equal(noBool.payload.customInstructionsEnabled, true);
  }

  // 3. Historical v1 JSON with extra fields imports cleanly
  const withExtra = parseCustomInstructionsImport(
    JSON.stringify({
      schemaVersion: 1,
      type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
      exportedAt: '2025-01-01T00:00:00Z',
      extraMetadata: { author: 'user' },
      customInstructions: 'with extras',
      customInstructionsEnabled: false,
    }),
    'v1-extra.json',
  );
  assert.equal(withExtra.ok, true);
  if (withExtra.ok && withExtra.payload.kind === 'single') {
    assert.equal(withExtra.payload.content, 'with extras');
    assert.equal(withExtra.payload.customInstructionsEnabled, false);
  }
});
