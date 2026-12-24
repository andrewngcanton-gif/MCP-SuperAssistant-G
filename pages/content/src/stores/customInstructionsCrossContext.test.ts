// Cross-context regression for multi-preset custom-instruction races & revision ordering.
// Run: pnpm dlx tsx --test pages/content/src/stores/customInstructionsCrossContext.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { handleCustomInstructionsMutation } from '../../../../chrome-extension/src/background/custom-instructions';
import {
  CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
  DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
  getActiveCustomInstructionPreset,
  type CustomInstructionPreset,
  type CustomInstructionsMutationResponse,
  type CustomInstructionsRecord,
} from '@extension/shared/lib/custom-instructions';

type StorageChangeListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;

const repoRoot = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../..');
const nodeRequire = createRequire(import.meta.url);
const PAGE_KEY = 'mcp-super-assistant-ui-store';

const bundleResult = await build({
  stdin: {
    contents: `
      import './index';
      export { useUIStore } from './ui.store';
      export {
        initializeCustomInstructionsStorage,
        setCustomInstructionsEnabled,
        selectCustomInstructionPreset,
        createCustomInstructionPreset,
        updateCustomInstructionPreset,
        deleteCustomInstructionPreset,
      } from './customInstructionsStorage';
    `,
    resolveDir: path.resolve(repoRoot, 'pages/content/src/stores'),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'cjs',
  external: ['react'],
  alias: { '@src': path.resolve(repoRoot, 'pages/content/src') },
  plugins: [
    {
      name: 'stub-unrelated-stores',
      setup(b) {
        b.onResolve({ filter: /^\.\/(app|connection|tool|adapter|config)\.store$/ }, args => ({
          path: args.path,
          namespace: 'stores',
        }));
        b.onLoad({ filter: /.*/, namespace: 'stores' }, args => {
          const name = args.path.slice(2).split('.')[0];
          return {
            contents: `export const use${name[0].toUpperCase()}${name.slice(1)}Store = { subscribe() {} };`,
          };
        });
        b.onResolve({ filter: /^\.\.\/events$/ }, () => ({ path: 'events', namespace: 'other' }));
        b.onLoad({ filter: /.*/, namespace: 'other' }, () => ({
          contents: 'export const eventBus = { emit() {} };',
        }));
      },
    },
  ],
});
const bundleCode = bundleResult.outputFiles![0].text;

interface ContentModule {
  useUIStore: {
    getState: () => {
      customInstructionPresets: CustomInstructionPreset[];
      activeCustomInstructionPresetId: string;
      preferences: { customInstructions: string; customInstructionsEnabled: boolean; autoSubmit?: boolean };
    };
  };
  initializeCustomInstructionsStorage: () => Promise<boolean>;
  setCustomInstructionsEnabled: (enabled: boolean) => Promise<CustomInstructionsMutationResponse>;
  selectCustomInstructionPreset: (presetId: string) => Promise<CustomInstructionsMutationResponse>;
  createCustomInstructionPreset: (name: string, content: string, activate?: boolean) => Promise<CustomInstructionsMutationResponse>;
  updateCustomInstructionPreset: (presetId: string, patch: { name?: string; content?: string }) => Promise<CustomInstructionsMutationResponse>;
  deleteCustomInstructionPreset: (presetId: string) => Promise<CustomInstructionsMutationResponse>;
}

interface PageStorage {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
}

interface ContentContext {
  name: string;
  module: ContentModule;
  listeners: Set<StorageChangeListener>;
  pageFile: string;
  gate?: (message: unknown) => Promise<void>;
  responseGate?: (message: unknown, response: unknown) => Promise<void>;
}

function createPageStorage(file: string): PageStorage {
  return {
    getItem: (key: string) => (key === PAGE_KEY && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    setItem: (key: string, value: string) => {
      if (key === PAGE_KEY) {
        fs.writeFileSync(file, value);
      }
    },
    removeItem: (key: string) => {
      if (key === PAGE_KEY && fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    },
  };
}

interface Owner {
  handle: (message: unknown) => Promise<unknown>;
}

function createContext(name: string, pageFile: string, owner: Owner): ContentContext {
  const context: ContentContext = {
    name,
    module: {} as ContentModule,
    listeners: new Set(),
    pageFile,
  };

  const chromeShim = {
    runtime: {
      getURL: () => '',
      sendMessage: async (message: unknown) => {
        const type = (message as { type?: string } | null)?.type;
        if (type !== CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE) {
          return {};
        }
        if (context.gate) {
          await context.gate(message);
        }
        const response = await owner.handle(message);
        if (context.responseGate) {
          await context.responseGate(message, response);
        }
        return response;
      },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
      onChanged: {
        addListener: (listener: StorageChangeListener) => context.listeners.add(listener),
        removeListener: (listener: StorageChangeListener) => context.listeners.delete(listener),
      },
    },
  };

  const moduleShim = { exports: {} as ContentModule };
  const factory = new Function('require', 'module', 'exports', 'chrome', 'localStorage', bundleCode);
  factory(nodeRequire, moduleShim, moduleShim.exports, chromeShim, createPageStorage(pageFile));
  context.module = moduleShim.exports;
  return context;
}

interface Harness {
  dir: string;
  durableFile: string;
  contexts: ContentContext[];
  createContext: (name: string, pageFile: string) => ContentContext;
  readDurable: () => Record<string, unknown>;
  writeDurableRaw: (data: Record<string, unknown>) => void;
}

function createHarness(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'presets-cross-'));
  const durableFile = path.join(dir, 'extension.json');
  const contexts: ContentContext[] = [];

  const readDurable = (): Record<string, unknown> => {
    if (!fs.existsSync(durableFile)) {
      return {};
    }
    return JSON.parse(fs.readFileSync(durableFile, 'utf8')) as Record<string, unknown>;
  };

  const broadcast = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    for (const context of contexts) {
      for (const listener of context.listeners) {
        listener(changes, areaName);
      }
    }
  };

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { getURL: () => '', sendMessage: async () => ({}) },
    storage: {
      local: {
        get: async (key: string) => {
          const data = readDurable();
          return key in data ? { [key]: data[key] } : {};
        },
        set: async (items: Record<string, unknown>) => {
          const data = readDurable();
          const changes: Record<string, chrome.storage.StorageChange> = {};
          for (const [key, newValue] of Object.entries(items)) {
            changes[key] = { oldValue: data[key], newValue };
            data[key] = newValue;
          }
          fs.writeFileSync(durableFile, JSON.stringify(data));
          broadcast(changes, 'local');
        },
        remove: async (key: string) => {
          const data = readDurable();
          delete data[key];
          fs.writeFileSync(durableFile, JSON.stringify(data));
        },
      },
      onChanged: { addListener: () => {}, removeListener: () => {} },
    },
  };

  const owner: Owner = {
    handle: message =>
      new Promise(resolve => {
        handleCustomInstructionsMutation(message, resolve);
      }),
  };

  return {
    dir,
    durableFile,
    contexts,
    readDurable,
    writeDurableRaw(data) {
      fs.writeFileSync(durableFile, JSON.stringify(data));
    },
    createContext(name, pageFile) {
      const context = createContext(name, pageFile, owner);
      contexts.push(context);
      return context;
    },
  };
}

function seedLegacyPage(file: string, value: { customInstructions: string; customInstructionsEnabled: boolean }): void {
  fs.writeFileSync(
    file,
    JSON.stringify({
      state: {
        preferences: { ...value, autoSubmit: true },
        sidebar: { width: 345, position: 'left', isVisible: false, isMinimized: false },
        theme: 'system',
        mcpEnabled: true,
      },
      version: 0,
    }),
  );
}

function readPagePreferences(file: string): Record<string, unknown> {
  if (!fs.existsSync(file)) return {};
  const blob = JSON.parse(fs.readFileSync(file, 'utf8')) as { state?: { preferences?: Record<string, unknown> } };
  return blob.state?.preferences ?? {};
}

function assertPageHasNoInstructionCopy(file: string): void {
  const preferences = readPagePreferences(file);
  assert.equal('customInstructions' in preferences, false);
  assert.equal('customInstructionsEnabled' in preferences, false);
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function cleanup(harness: Harness): void {
  fs.rmSync(harness.dir, { recursive: true, force: true });
}
test('delayed A migration cannot overwrite B save; notification during startup wins', async () => {
  const harness = createHarness();
  const pageA = path.join(harness.dir, 'origin-A.json');
  const pageB = path.join(harness.dir, 'origin-B.json');
  seedLegacyPage(pageA, { customInstructions: 'legacy text', customInstructionsEnabled: true });

  try {
    const tabA = harness.createContext('A', pageA);
    const tabB = harness.createContext('B', pageB);

    let releaseA!: () => void;
    const aRelease = new Promise<void>(resolve => { releaseA = resolve; });
    let aMigrateHeld = false;
    tabA.gate = async message => {
      if ((message as { mode?: string }).mode === 'migrate') {
        aMigrateHeld = true;
        await aRelease;
      }
    };

    const initA = tabA.module.initializeCustomInstructionsStorage();
    await waitFor(() => aMigrateHeld, 'A migrate held');

    assert.equal(await tabB.module.initializeCustomInstructionsStorage(), true);
    const saveRes = await tabB.module.updateCustomInstructionPreset(DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, {
      content: 'newer text',
    });
    assert.equal(saveRes.ok, true);
    await tabB.module.setCustomInstructionsEnabled(false);

    await waitFor(
      () => tabA.module.useUIStore.getState().preferences.customInstructions === 'newer text',
      'A notification before startup reply',
    );

    releaseA();
    assert.equal(await initA, true);

    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructions, 'newer text');
    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructionsEnabled, false);
    assert.equal(tabB.module.useUIStore.getState().preferences.customInstructions, 'newer text');
    assertPageHasNoInstructionCopy(pageA);
    assertPageHasNoInstructionCopy(pageB);
  } finally {
    cleanup(harness);
  }
});

test('Tab A edits preset P1 while Tab B switches to P2 or edits P2 -> zero lost updates and no misdirected write', async () => {
  const harness = createHarness();
  const pageA = path.join(harness.dir, 'origin-A.json');
  const pageB = path.join(harness.dir, 'origin-B.json');

  try {
    const tabA = harness.createContext('A', pageA);
    const tabB = harness.createContext('B', pageB);
    assert.equal(await tabA.module.initializeCustomInstructionsStorage(), true);
    assert.equal(await tabB.module.initializeCustomInstructionsStorage(), true);

    await tabA.module.updateCustomInstructionPreset(DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, { content: 'P1 initial' });
    const created = await tabA.module.createCustomInstructionPreset('P2', 'P2 initial', false);
    assert.equal(created.ok, true);
    const p2Id = created.createdPresetId!;

    // Tab B switches active preset to P2 and edits P2
    await tabB.module.selectCustomInstructionPreset(p2Id);
    await tabB.module.updateCustomInstructionPreset(p2Id, { content: 'P2 edited by B' });

    // Tab A saves its draft targeting explicit P1 id
    const saveA = await tabA.module.updateCustomInstructionPreset(DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, {
      content: 'P1 edited by A',
    });
    assert.equal(saveA.ok, true);

    const durable = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as CustomInstructionsRecord;
    const p1 = durable.presets.find(p => p.id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
    const p2 = durable.presets.find(p => p.id === p2Id);
    assert.equal(p1?.content, 'P1 edited by A');
    assert.equal(p2?.content, 'P2 edited by B');
    assert.equal(durable.activePresetId, p2Id);
    assert.equal(tabA.module.useUIStore.getState().activeCustomInstructionPresetId, p2Id);
    assert.equal(tabB.module.useUIStore.getState().preferences.customInstructions, 'P2 edited by B');
  } finally {
    cleanup(harness);
  }
});

test('delayed v1 wrapped startup response (revision 0) is strictly rejected after revision 1 is applied', async () => {
  const harness = createHarness();
  const pageA = path.join(harness.dir, 'origin-A.json');
  const pageB = path.join(harness.dir, 'origin-B.json');
  // Seed raw v1 chrome record
  harness.writeDurableRaw({
    [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: {
      customInstructions: 'old v1 text',
      customInstructionsEnabled: true,
      updatedAt: 10,
    },
  });

  try {
    const tabA = harness.createContext('A', pageA);
    const tabB = harness.createContext('B', pageB);

    let releaseReply!: () => void;
    const replyRelease = new Promise<void>(resolve => { releaseReply = resolve; });
    let aReplyHeld = false;
    tabA.responseGate = async message => {
      if ((message as { mode?: string }).mode === 'migrate') {
        aReplyHeld = true;
        await replyRelease;
      }
    };

    const initA = tabA.module.initializeCustomInstructionsStorage();
    await waitFor(() => aReplyHeld, 'A v1 revision 0 reply held');

    // Tab B initializes and writes revision 1 (upgrades to v2)
    assert.equal(await tabB.module.initializeCustomInstructionsStorage(), true);
    const resB = await tabB.module.updateCustomInstructionPreset(DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, {
      content: 'upgraded v2 text',
    });
    assert.equal(resB.ok, true);
    assert.equal(resB.record?.revision, 1);

    // Tab A receives revision 1 via onChanged before its revision 0 reply arrives
    await waitFor(
      () => tabA.module.useUIStore.getState().preferences.customInstructions === 'upgraded v2 text',
      'A applies revision 1',
    );

    releaseReply();
    assert.equal(await initA, true);

    // Delayed revision 0 must NOT roll back revision 1
    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructions, 'upgraded v2 text');
    const durable = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as CustomInstructionsRecord;
    assert.equal(getActiveCustomInstructionPreset(durable).content, 'upgraded v2 text');
    assert.equal(durable.revision, 1);
  } finally {
    cleanup(harness);
  }
});

test('Tab A saving a preset deleted by Tab B returns preset_not_found with authoritative record and converges Tab A', async () => {
  const harness = createHarness();
  const pageA = path.join(harness.dir, 'origin-A.json');
  const pageB = path.join(harness.dir, 'origin-B.json');

  try {
    const tabA = harness.createContext('A', pageA);
    const tabB = harness.createContext('B', pageB);
    assert.equal(await tabA.module.initializeCustomInstructionsStorage(), true);
    assert.equal(await tabB.module.initializeCustomInstructionsStorage(), true);

    const created = await tabA.module.createCustomInstructionPreset('Ephemeral', 'draft base', true);
    assert.equal(created.ok, true);
    const targetId = created.createdPresetId!;

    // Tab B deletes that preset
    const delB = await tabB.module.deleteCustomInstructionPreset(targetId);
    assert.equal(delB.ok, true);

    // Tab A tries to save edits to the deleted preset
    const saveA = await tabA.module.updateCustomInstructionPreset(targetId, { content: 'unsaved draft' });
    assert.equal(saveA.ok, false);
    if (!saveA.ok) {
      assert.equal(saveA.error, 'preset_not_found');
      assert.equal(saveA.record?.presets.length, 1);
      assert.equal(saveA.record?.activePresetId, DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
    }
    assert.equal(tabA.module.useUIStore.getState().customInstructionPresets.length, 1);
    assert.equal(tabA.module.useUIStore.getState().activeCustomInstructionPresetId, DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
  } finally {
    cleanup(harness);
  }
});

test('baseline regression: intentional clear after confirmed migration is not resurrected by another origin legacy copy', async () => {
  const harness = createHarness();
  const pageA = path.join(harness.dir, 'origin-A.json');
  const pageB = path.join(harness.dir, 'origin-B.json');
  seedLegacyPage(pageA, { customInstructions: 'legacy rule', customInstructionsEnabled: true });
  seedLegacyPage(pageB, { customInstructions: 'legacy rule', customInstructionsEnabled: true });

  try {
    const tabA = harness.createContext('A', pageA);
    assert.equal(await tabA.module.initializeCustomInstructionsStorage(), true);
    assert.equal(tabA.module.useUIStore.getState().preferences.customInstructions, 'legacy rule');
    assertPageHasNoInstructionCopy(pageA);

    // Tab A intentionally clears custom instructions and disables them
    const clearRes = await tabA.module.updateCustomInstructionPreset(DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, { content: '' });
    assert.equal(clearRes.ok, true);
    const disableRes = await tabA.module.setCustomInstructionsEnabled(false);
    assert.equal(disableRes.ok, true);

    // Tab B later opens on another origin that still has the old legacy localStorage copy
    const tabB = harness.createContext('B', pageB);
    assert.equal(await tabB.module.initializeCustomInstructionsStorage(), true);
    assert.equal(tabB.module.useUIStore.getState().preferences.customInstructions, '');
    assert.equal(tabB.module.useUIStore.getState().preferences.customInstructionsEnabled, false);
    assertPageHasNoInstructionCopy(pageB);

    const durable = harness.readDurable()[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as CustomInstructionsRecord;
    assert.equal(getActiveCustomInstructionPreset(durable).content, '');
    assert.equal(durable.customInstructionsEnabled, false);
  } finally {
    cleanup(harness);
  }
});
