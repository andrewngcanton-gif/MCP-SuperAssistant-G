// Isolated integration acceptance for the production store + initialization +
// semantic preset write entry points.
// Run: pnpm dlx tsx --test pages/content/src/stores/customInstructionsStorePersistence.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleCustomInstructionsMutation } from '../../../../chrome-extension/src/background/custom-instructions';
import {
  DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
  createDefaultCustomInstructionPreset,
  type CustomInstructionsRecord,
} from '@extension/shared/lib/custom-instructions';

type StorageChangeListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;

const PAGE_KEY = 'mcp-super-assistant-ui-store';
const INSTRUCTION_KEY = 'mcp_custom_instructions';

const pageData = new Map<string, string>();
const pageStorage = {
  getItem: (key: string) => pageData.get(key) ?? null,
  setItem: (key: string, value: string) => {
    pageData.set(key, value);
  },
  removeItem: (key: string) => {
    pageData.delete(key);
  },
  clear: () => pageData.clear(),
  key: (index: number) => Array.from(pageData.keys())[index] ?? null,
  get length() {
    return pageData.size;
  },
};

const globalScope = globalThis as unknown as { chrome?: unknown; localStorage?: unknown; window?: unknown };
globalScope.localStorage = pageStorage;
globalScope.window = {
  location: { href: 'https://aistudio.google.com/', hostname: 'aistudio.google.com' },
};

interface ChromeController {
  data: Record<string, unknown>;
  listeners: Set<StorageChangeListener>;
  readError: boolean;
  writeError: boolean;
  setCalls: number;
  emit: (value: unknown) => void;
}

function installChromeController(): ChromeController {
  const state: ChromeController = {
    data: {},
    listeners: new Set(),
    readError: false,
    writeError: false,
    setCalls: 0,
    emit(value) {
      const changes: Record<string, chrome.storage.StorageChange> = {
        [INSTRUCTION_KEY]: { newValue: value },
      };
      for (const listener of state.listeners) {
        listener(changes, 'local');
      }
    },
  };

  globalScope.chrome = {
    runtime: {
      sendMessage: (message: unknown) =>
        new Promise(resolve => {
          handleCustomInstructionsMutation(message, resolve);
        }),
    },
    storage: {
      local: {
        get: async (key: string) => {
          if (state.readError) {
            throw new Error('read failed');
          }
          return key in state.data ? { [key]: state.data[key] } : {};
        },
        set: async (items: Record<string, unknown>) => {
          state.setCalls += 1;
          if (state.writeError) {
            throw new Error('write failed');
          }
          const changes: Record<string, chrome.storage.StorageChange> = {};
          for (const [key, newValue] of Object.entries(items)) {
            changes[key] = { oldValue: state.data[key], newValue };
            state.data[key] = newValue;
          }
          for (const listener of state.listeners) {
            listener(changes, 'local');
          }
        },
        remove: async (key: string) => {
          delete state.data[key];
        },
      },
      onChanged: {
        addListener: (listener: StorageChangeListener) => state.listeners.add(listener),
        removeListener: (listener: StorageChangeListener) => state.listeners.delete(listener),
      },
    },
  };

  return state;
}

let chromeState = installChromeController();

const storageModule = await import('./customInstructionsStorage');
const uiModule = await import('./ui.store');
await import('./index');

const { initialUserPreferences, useUIStore } = uiModule;

interface ScenarioSeed {
  pagePreferences?: Record<string, unknown>;
  chromeRecord?: Record<string, unknown>;
}

function resetScenario(seed: ScenarioSeed = {}): void {
  storageModule.resetCustomInstructionsStorageForTesting();
  pageData.clear();
  chromeState = installChromeController();

  useUIStore.setState({
    preferences: { ...initialUserPreferences },
    customInstructionPresets: [createDefaultCustomInstructionPreset()],
    activeCustomInstructionPresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
    theme: 'system',
    mcpEnabled: true,
  });

  if (seed.pagePreferences) {
    pageData.set(
      PAGE_KEY,
      JSON.stringify({
        state: {
          preferences: seed.pagePreferences,
          sidebar: { width: 320, position: 'left', isVisible: true, isMinimized: false },
          theme: 'system',
          mcpEnabled: true,
        },
        version: 0,
      }),
    );
  }

  if (seed.chromeRecord) {
    chromeState.data[INSTRUCTION_KEY] = seed.chromeRecord;
  }
}

function readPageBlob(): { state?: Record<string, unknown> & { preferences?: Record<string, unknown>; sidebar?: Record<string, unknown> } } {
  return JSON.parse(pageData.get(PAGE_KEY) ?? '{}');
}

function readPagePreferences(): Record<string, unknown> {
  return readPageBlob().state?.preferences ?? {};
}

function readChromeRecord(): CustomInstructionsRecord | undefined {
  return chromeState.data[INSTRUCTION_KEY] as CustomInstructionsRecord | undefined;
}

test('fresh origin: valid chrome record and preset writes never leak presets or instructions into page localStorage', async () => {
  resetScenario({ pagePreferences: { autoSubmit: true } });
  chromeState.data[INSTRUCTION_KEY] = {
    customInstructions: 'chrome text',
    customInstructionsEnabled: true,
  };

  await useUIStore.persist.rehydrate();
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);

  assert.equal(useUIStore.getState().preferences.customInstructions, 'chrome text');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, true);
  assert.equal(useUIStore.getState().customInstructionPresets.length, 1);

  const assertNoPageLeak = () => {
    const blob = readPageBlob();
    const pagePreferences = readPagePreferences();
    assert.equal('customInstructions' in pagePreferences, false);
    assert.equal('customInstructionsEnabled' in pagePreferences, false);
    assert.equal('customInstructionPresets' in (blob.state ?? {}), false);
    assert.equal('activeCustomInstructionPresetId' in (blob.state ?? {}), false);
  };

  assertNoPageLeak();
  assert.equal(readPagePreferences().autoSubmit, true);

  useUIStore.getState().updatePreferences({ autoSubmit: false });
  assert.equal(readPagePreferences().autoSubmit, false);
  assertNoPageLeak();

  // Semantic writes go to chrome only
  const created = await storageModule.createCustomInstructionPreset('Dev', 'edited on site', true);
  assert.equal(created.ok, true);
  const toggled = await storageModule.setCustomInstructionsEnabled(false);
  assert.equal(toggled.ok, true);

  assert.equal(useUIStore.getState().preferences.customInstructions, 'edited on site');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, false);
  assert.equal(useUIStore.getState().customInstructionPresets.length, 2);
  assert.equal(readChromeRecord()?.schemaVersion, 2);
  assert.equal(readChromeRecord()?.presets[1].content, 'edited on site');
  assert.equal(readChromeRecord()?.customInstructionsEnabled, false);
  assertNoPageLeak();
  assert.equal(readPageBlob().state?.sidebar?.width, 320);
});

test('legacy origin: early unrelated writes keep old copy, then migration writes v2 and cleans only those fields', async () => {
  resetScenario({
    pagePreferences: {
      autoSubmit: true,
      customInstructions: 'legacy text',
      customInstructionsEnabled: true,
    },
  });
  await useUIStore.persist.rehydrate();
  assert.equal(useUIStore.getState().preferences.customInstructions, 'legacy text');

  useUIStore.getState().resizeSidebar(345);
  useUIStore.getState().setSidebarVisibility(false);

  let pagePreferences = readPagePreferences();
  assert.equal(pagePreferences.customInstructions, 'legacy text');
  assert.equal(pagePreferences.customInstructionsEnabled, true);
  assert.equal(readPageBlob().state?.sidebar?.width, 345);
  assert.equal(readPageBlob().state?.sidebar?.isVisible, false);

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(readChromeRecord()?.schemaVersion, 2);
  assert.equal(readChromeRecord()?.revision, 1);
  assert.equal(readChromeRecord()?.presets[0].content, 'legacy text');
  assert.equal(readChromeRecord()?.customInstructionsEnabled, true);

  pagePreferences = readPagePreferences();
  assert.equal('customInstructions' in pagePreferences, false);
  assert.equal('customInstructionsEnabled' in pagePreferences, false);
  assert.equal(pagePreferences.autoSubmit, true);
  assert.equal(readPageBlob().state?.sidebar?.width, 345);
  assert.equal(readPageBlob().state?.sidebar?.isVisible, false);
});

test('an intentional empty/disabled chrome record wins and removes the legacy page copy', async () => {
  resetScenario({
    pagePreferences: { customInstructions: 'legacy text', customInstructionsEnabled: true, autoSubmit: true },
    chromeRecord: { customInstructions: '', customInstructionsEnabled: false },
  });
  await useUIStore.persist.rehydrate();

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(useUIStore.getState().preferences.customInstructions, '');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, false);

  const pagePreferences = readPagePreferences();
  assert.equal('customInstructions' in pagePreferences, false);
  assert.equal('customInstructionsEnabled' in pagePreferences, false);
  assert.equal(pagePreferences.autoSubmit, true);
});

test('fresh site and default-only legacy page write no empty chrome tombstone', async () => {
  resetScenario({ pagePreferences: { autoSubmit: true } });
  await useUIStore.persist.rehydrate();
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(INSTRUCTION_KEY in chromeState.data, false);

  resetScenario({
    pagePreferences: { customInstructions: '', customInstructionsEnabled: false, autoSubmit: true },
  });
  await useUIStore.persist.rehydrate();
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(INSTRUCTION_KEY in chromeState.data, false);
  assert.equal('customInstructions' in readPagePreferences(), false);
  assert.equal(readPagePreferences().autoSubmit, true);
});

test('read/write failure keeps legacy copy; retry completes hydration/migration and cleanup', async () => {
  resetScenario({
    pagePreferences: { customInstructions: 'older legacy', customInstructionsEnabled: true },
    chromeRecord: { customInstructions: 'newer chrome', customInstructionsEnabled: true },
  });
  await useUIStore.persist.rehydrate();
  chromeState.readError = true;

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), false);
  assert.equal(readPagePreferences().customInstructions, 'older legacy');

  chromeState.readError = false;
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(useUIStore.getState().preferences.customInstructions, 'newer chrome');
  assert.equal('customInstructions' in readPagePreferences(), false);

  resetScenario({
    pagePreferences: { customInstructions: 'legacy text', customInstructionsEnabled: true, autoSubmit: true },
  });
  await useUIStore.persist.rehydrate();
  chromeState.writeError = true;

  assert.equal(await storageModule.initializeCustomInstructionsStorage(), false);
  assert.equal(INSTRUCTION_KEY in chromeState.data, false);
  assert.equal(readPagePreferences().customInstructions, 'legacy text');

  chromeState.writeError = false;
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(readChromeRecord()?.presets[0].content, 'legacy text');
  assert.equal('customInstructions' in readPagePreferences(), false);
});

test('cross-tab v2 changes update store atomically without write-back or page copy', async () => {
  resetScenario({
    pagePreferences: { autoSubmit: true },
    chromeRecord: {
      schemaVersion: 2,
      customInstructionsEnabled: true,
      activePresetId: 'default',
      presets: [{ id: 'default', name: 'Default', content: 'initial', updatedAt: 1 }],
      revision: 1,
      updatedAt: 1,
    },
  });
  await useUIStore.persist.rehydrate();
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);

  const writesBefore = chromeState.setCalls;
  chromeState.emit({
    schemaVersion: 2,
    customInstructionsEnabled: false,
    activePresetId: 'p2',
    presets: [
      { id: 'default', name: 'Default', content: 'initial', updatedAt: 1 },
      { id: 'p2', name: 'Review', content: 'from another tab', updatedAt: 2 },
    ],
    revision: 2,
    updatedAt: 2,
  });

  assert.equal(useUIStore.getState().activeCustomInstructionPresetId, 'p2');
  assert.equal(useUIStore.getState().preferences.customInstructions, 'from another tab');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, false);
  assert.equal(chromeState.setCalls, writesBefore);
  assert.equal('customInstructions' in readPagePreferences(), false);
});

test('reload boundary: cleaned page storage plus chrome restores presets and active selection', async () => {
  resetScenario({
    pagePreferences: { customInstructions: 'legacy text', customInstructionsEnabled: true, autoSubmit: true },
  });
  await useUIStore.persist.rehydrate();
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  await storageModule.createCustomInstructionPreset('Docs', 'Write crisp docs', true);

  storageModule.resetCustomInstructionsStorageForTesting();
  useUIStore.setState({
    preferences: { ...initialUserPreferences },
    customInstructionPresets: [createDefaultCustomInstructionPreset()],
    activeCustomInstructionPresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
  });
  await useUIStore.persist.rehydrate();

  assert.equal(useUIStore.getState().preferences.customInstructions, '');
  assert.equal(await storageModule.initializeCustomInstructionsStorage(), true);
  assert.equal(useUIStore.getState().customInstructionPresets.length, 2);
  assert.equal(useUIStore.getState().preferences.customInstructions, 'Write crisp docs');
  assert.equal(useUIStore.getState().preferences.customInstructionsEnabled, true);
  assert.equal('customInstructions' in readPagePreferences(), false);
});
