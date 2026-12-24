// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * InstructionManager multi-preset, draft protection, and import/export DOM tests
 * (real React mount, in-memory chrome.storage.local + real background handler).
 */

import { createRoot, type Root } from 'react-dom/client';
import InstructionManager, {
  instructionsState,
} from '@src/components/sidebar/Instructions/InstructionManager';
import { useToolStore } from '@src/stores/tool.store';
import { useUIStore, initialUserPreferences } from '@src/stores/ui.store';
import '@src/stores/index';
import {
  CUSTOM_INSTRUCTIONS_BUNDLE_EXPORT_FILE_NAME,
  CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME,
  CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
  initializeCustomInstructionsStorage,
  resetCustomInstructionsStorageForTesting,
} from '@src/stores/customInstructionsStorage';
import {
  DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
  createDefaultCustomInstructionPreset,
  type CustomInstructionsRecord,
} from '@extension/shared/lib/custom-instructions';
import { handleCustomInstructionsMutation } from '../../chrome-extension/src/background/custom-instructions';
import { resetI18nForTesting } from '@extension/shared';

declare global {
  interface Window {
    __testResults?: Array<{ name: string; pass: boolean; error?: string }>;
    __testsDone?: boolean;
  }
}

type StorageChangeListener = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void;

const results: Array<{ name: string; pass: boolean; error?: string }> = [];
const assert = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const TOOLS = [
  { name: 'filesystem.read_file', description: 'Read a file', schema: '{"type":"object"}' },
  { name: 'filesystem.list_directory', description: 'List a directory', schema: '{"type":"object"}' },
];

const OLD_CONTENT = 'OLD\nexisting 指令 "quoted"';
const ROUND_TRIP_CONTENT = '第一行\nsecond line\n"quoted" and \\backslash\\\n中文引号“测试”';

interface ChromeEnv {
  data: Record<string, unknown>;
  emit: (record: CustomInstructionsRecord) => void;
}

let chromeEnv: ChromeEnv;

function installChromeBridge(initialRecord?: CustomInstructionsRecord): ChromeEnv {
  const data: Record<string, unknown> = initialRecord ? { [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: initialRecord } : {};
  const listeners = new Set<StorageChangeListener>();

  const emitChanges = (changes: Record<string, chrome.storage.StorageChange>) => {
    for (const listener of listeners) {
      listener(changes, 'local');
    }
  };

  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: {
      sendMessage: (message: unknown) =>
        new Promise(resolve => {
          handleCustomInstructionsMutation(message, resolve);
        }),
    },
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
          emitChanges(changes);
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

  return {
    data,
    emit(record: CustomInstructionsRecord) {
      const oldValue = data[CUSTOM_INSTRUCTIONS_STORAGE_KEY];
      data[CUSTOM_INSTRUCTIONS_STORAGE_KEY] = record;
      emitChanges({ [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: { oldValue, newValue: record } });
    },
  };
}

async function resetStores(initialRecord?: CustomInstructionsRecord): Promise<void> {
  resetCustomInstructionsStorageForTesting();
  localStorage.clear();
  chromeEnv = installChromeBridge(initialRecord);
  instructionsState.instructions = '';
  instructionsState.listeners.splice(0, instructionsState.listeners.length);
  useToolStore.setState({
    availableTools: TOOLS as never,
    detectedTools: [],
    toolExecutions: {},
    isExecuting: false,
    lastExecutionId: null,
    enabledTools: new Set(TOOLS.map(t => t.name)),
    isLoadingEnablement: false,
  });
  useUIStore.setState({
    preferences: { ...initialUserPreferences },
    customInstructionPresets: [createDefaultCustomInstructionPreset()],
    activeCustomInstructionPresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
    notifications: [],
    activeModal: null,
    isLoading: false,
  });
  await initializeCustomInstructionsStorage();
}

interface Mounted {
  container: HTMLElement;
  root: Root;
  input: HTMLInputElement;
  unmount: () => Promise<void>;
}

async function mountManager(): Promise<Mounted> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  root.render(<InstructionManager adapter={{ name: 'TestAdapter', supportsFileUpload: () => false }} tools={TOOLS} />);
  await waitFor(() => container.querySelector('input[type="file"]') !== null, 3000, 'real file input mounted');
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  return {
    container,
    root,
    input: input!,
    unmount: async () => {
      root.unmount();
      await sleep(0);
      container.remove();
    },
  };
}

function textOf(el: Element | null): string {
  return (el?.textContent || '').replace(/\s+/g, ' ').trim();
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate() && performance.now() < deadline) await sleep(20);
  assert(predicate(), `timed out waiting for ${label}`);
}

function buttonByText(container: HTMLElement, label: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => textOf(b) === label);
  assert(button, `button "${label}" exists`);
  return button!;
}

function buttonByAria(container: HTMLElement, ariaLabel: string): HTMLButtonElement {
  const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${ariaLabel}"]`);
  assert(button, `button aria-label "${ariaLabel}" exists`);
  return button!;
}

function setReactInputValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
  const proto = Object.getPrototypeOf(el);
  const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
  descriptor?.set?.call(el, value);
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  if (el.tagName !== 'SELECT') {
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
}

function makeFile(content: string, name: string, type = 'text/plain'): File {
  return new File([content], name, { type });
}

async function importFile(input: HTMLInputElement, file: File): Promise<void> {
  const dt = new DataTransfer();
  dt.items.add(file);
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function mainInstructions(container: HTMLElement): string {
  const pres = [...container.querySelectorAll('pre')];
  return pres.map(p => p.textContent || '').join('\n');
}

async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    resetI18nForTesting('en');
    await fn();
    results.push({ name, pass: true });
  } catch (err) {
    results.push({ name, pass: false, error: err instanceof Error ? (err.stack || err.message) : String(err) });
    console.error(`FAIL: ${name}`, err);
  }
}
async function main(): Promise<void> {
  await runTest('preset CRUD: create enters edit mode, unsaved draft does not pollute broadcast, save/switch/rename/delete work', async () => {
    await resetStores({
      schemaVersion: 2,
      customInstructionsEnabled: true,
      activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
      presets: [{ id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: 'BASE_RULE', updatedAt: 1 }],
      revision: 1,
      updatedAt: 1,
    });
    const mounted = await mountManager();
    try {
      await waitFor(() => instructionsState.instructions.includes('BASE_RULE'), 3000, 'base rule in broadcast');
      // Last preset cannot be deleted
      assert(buttonByAria(mounted.container, 'Delete preset').disabled === true, 'delete disabled on last preset');

      // Create new preset -> enters edit mode automatically
      buttonByAria(mounted.container, 'New preset').click();
      await waitFor(() => mounted.container.querySelector('input[placeholder="Preset name..."]') !== null, 2000, 'name input');
      const nameInput = mounted.container.querySelector('input[placeholder="Preset name..."]') as HTMLInputElement;
      setReactInputValue(nameInput, 'Code Review');
      buttonByAria(mounted.container, 'Confirm').click();
      await waitFor(() => mounted.container.querySelector('textarea') !== null, 2000, 'auto entered edit mode');

      // Unsaved draft must NOT pollute instructionsState
      const textarea = mounted.container.querySelector('textarea') as HTMLTextAreaElement;
      setReactInputValue(textarea, 'UNSAVED_DRAFT_SECRET');
      await sleep(80);
      assert(!instructionsState.instructions.includes('UNSAVED_DRAFT_SECRET'), 'unsaved draft stays out of broadcast');

      // Save -> immediately updates broadcast
      buttonByText(mounted.container, 'Save').click();
      await waitFor(() => instructionsState.instructions.includes('UNSAVED_DRAFT_SECRET'), 3000, 'saved draft in broadcast');
      assert(useUIStore.getState().customInstructionPresets.length === 2, 'two presets stored');

      // Switch back to Default via select -> broadcast immediately updates
      const select = mounted.container.querySelector('select') as HTMLSelectElement;
      setReactInputValue(select, DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID);
      await waitFor(() => instructionsState.instructions.includes('BASE_RULE'), 3000, 'switched back to Default');
      assert(!instructionsState.instructions.includes('UNSAVED_DRAFT_SECRET'), 'old preset removed from broadcast');

      // Switch to Code Review, rename, then delete -> falls back to Default and keeps enabled=true
      const reviewPreset = useUIStore.getState().customInstructionPresets.find(p => p.name === 'Code Review')!;
      setReactInputValue(select, reviewPreset.id);
      await waitFor(() => useUIStore.getState().activeCustomInstructionPresetId === reviewPreset.id, 2000, 'selected review');

      buttonByAria(mounted.container, 'Rename preset').click();
      await waitFor(() => mounted.container.querySelector('input[placeholder="Preset name..."]') !== null, 2000, 'rename input');
      setReactInputValue(mounted.container.querySelector('input[placeholder="Preset name..."]') as HTMLInputElement, 'PR Review');
      buttonByAria(mounted.container, 'Confirm').click();
      await waitFor(() => useUIStore.getState().customInstructionPresets.some(p => p.name === 'PR Review'), 2000, 'renamed');

      buttonByAria(mounted.container, 'Delete preset').click();
      await waitFor(() => textOf(mounted.container).includes('Delete "PR Review"?'), 2000, 'delete confirm');
      buttonByText(mounted.container, 'Delete').click();
      await waitFor(() => useUIStore.getState().customInstructionPresets.length === 1, 2000, 'deleted');
      assert(useUIStore.getState().activeCustomInstructionPresetId === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, 'fell back to first remaining');
      assert(useUIStore.getState().preferences.customInstructionsEnabled === true, 'enabled switch preserved');
    } finally {
      await mounted.unmount();
    }
  });

  await runTest('draft protection: cross-tab deletion does not clobber draft; save failure offers Save as new preset recovery', async () => {
    await resetStores({
      schemaVersion: 2,
      customInstructionsEnabled: true,
      activePresetId: 'p2',
      presets: [
        { id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: 'DEF', updatedAt: 1 },
        { id: 'p2', name: 'Ephemeral', content: 'ORIG', updatedAt: 1 },
      ],
      revision: 1,
      updatedAt: 1,
    });
    const mounted = await mountManager();
    try {
      await waitFor(() => instructionsState.instructions.includes('ORIG'), 3000, 'initial p2');
      buttonByText(mounted.container, 'Edit').click();
      await waitFor(() => mounted.container.querySelector('textarea') !== null, 2000, 'edit mode');
      const textarea = mounted.container.querySelector('textarea') as HTMLTextAreaElement;
      setReactInputValue(textarea, 'PRECIOUS_DRAFT');

      // Simulate another tab deleting p2
      chromeEnv.emit({
        schemaVersion: 2,
        customInstructionsEnabled: true,
        activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
        presets: [{ id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: 'DEF', updatedAt: 2 }],
        revision: 2,
        updatedAt: 2,
      });
      await sleep(80);

      // Draft must still be intact in textarea
      assert((mounted.container.querySelector('textarea') as HTMLTextAreaElement).value === 'PRECIOUS_DRAFT', 'draft preserved after cross-tab delete');

      // Clicking Save hits preset_not_found, preserves draft, and shows Save as new preset
      buttonByText(mounted.container, 'Save').click();
      await waitFor(() => textOf(mounted.container).includes('This preset was deleted in another tab'), 3000, 'deleted error');
      assert((mounted.container.querySelector('textarea') as HTMLTextAreaElement).value === 'PRECIOUS_DRAFT', 'draft preserved after failed save');

      buttonByText(mounted.container, 'Save as new preset').click();
      await waitFor(() => useUIStore.getState().preferences.customInstructions === 'PRECIOUS_DRAFT', 3000, 'saved as new preset');
      assert(useUIStore.getState().customInstructionPresets.length === 2, 'recovered as new preset');
      assert(instructionsState.instructions.includes('PRECIOUS_DRAFT'), 'recovered preset broadcast');
    } finally {
      await mounted.unmount();
    }
  });

  await runTest('import .txt, .md, v1 .json, invalid files, and oversized preflight', async () => {
    await resetStores();
    const mounted = await mountManager();
    try {
      await importFile(mounted.input, makeFile('TXT_RULE', 'daily.txt', 'text/plain'));
      await waitFor(() => useUIStore.getState().preferences.customInstructions === 'TXT_RULE', 3000, 'txt import');
      assert(useUIStore.getState().preferences.customInstructionsEnabled === true, 'txt enables');
      assert(useUIStore.getState().customInstructionPresets.length === 1, 'initial empty replaced in place');

      await importFile(mounted.input, makeFile('MD_RULE', 'review.md', 'text/markdown'));
      await waitFor(() => useUIStore.getState().preferences.customInstructions === 'MD_RULE', 3000, 'md import');
      assert(useUIStore.getState().customInstructionPresets.length === 2, 'second single import appends preset');

      const v1Json = JSON.stringify({
        schemaVersion: 1,
        type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
        customInstructions: 'V1_JSON_RULE',
        customInstructionsEnabled: false,
      });
      await importFile(mounted.input, makeFile(v1Json, 'legacy.json', 'application/json'));
      await waitFor(() => useUIStore.getState().preferences.customInstructions === 'V1_JSON_RULE', 3000, 'v1 json import');
      assert(useUIStore.getState().customInstructionPresets.length === 3, 'v1 json import appends third preset');

      // Oversized txt rejected before File.text()
      const oversized = new File([new Uint8Array(512 * 1024 + 1)], 'huge.txt', { type: 'text/plain' });
      let readCalls = 0;
      Object.defineProperty(oversized, 'text', {
        value: () => { readCalls++; return Promise.resolve('nope'); },
      });
      await importFile(mounted.input, oversized);
      await waitFor(() => textOf(mounted.container).includes('Import failed: file is too large'), 3000, 'oversized');
      assert(readCalls === 0, 'preflight blocked File.text()');

      // Invalid JSON preserves state
      await importFile(mounted.input, makeFile('{broken', 'bad.json', 'application/json'));
      await waitFor(() => textOf(mounted.container).includes('Import failed: invalid JSON format'), 3000, 'bad json');
      assert(useUIStore.getState().preferences.customInstructions === 'V1_JSON_RULE', 'state preserved');
    } finally {
      await mounted.unmount();
    }
  });

  await runTest('Export Current, Export All, and v2 Bundle inline Merge vs Replace All', async () => {
    await resetStores({
      schemaVersion: 2,
      customInstructionsEnabled: true,
      activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
      presets: [
        { id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: ROUND_TRIP_CONTENT, updatedAt: 1 },
        { id: 'p2', name: 'Second', content: OLD_CONTENT, updatedAt: 2 },
      ],
      revision: 1,
      updatedAt: 1,
    });
    const mounted = await mountManager();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    try {
      let lastBlob: Blob | null = null;
      let lastDownload = '';
      URL.createObjectURL = (value: Blob | MediaSource) => { lastBlob = value as Blob; return 'blob:test'; };
      URL.revokeObjectURL = () => {};
      HTMLAnchorElement.prototype.click = function () { lastDownload = this.download; };

      // Export Current (v1 compatible)
      buttonByText(mounted.container, 'Export Current').click();
      await waitFor(() => lastBlob !== null, 2000, 'single export blob');
      assert(lastDownload === CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME, `single filename ${lastDownload}`);
      const singleJson = JSON.parse(await lastBlob!.text());
      assert(singleJson.schemaVersion === 1 && singleJson.type === CUSTOM_INSTRUCTIONS_EXPORT_TYPE, 'v1 export');
      assert(singleJson.customInstructions === ROUND_TRIP_CONTENT, 'single content');

      // Export All (v2 bundle)
      lastBlob = null;
      buttonByText(mounted.container, 'Export All').click();
      await waitFor(() => lastBlob !== null, 2000, 'bundle export blob');
      assert(lastDownload === CUSTOM_INSTRUCTIONS_BUNDLE_EXPORT_FILE_NAME, `bundle filename ${lastDownload}`);
      const bundleText = await lastBlob!.text();
      const bundleJson = JSON.parse(bundleText);
      assert(bundleJson.schemaVersion === 2 && bundleJson.presets.length === 2, 'v2 bundle');

      // Import a v2 bundle when non-empty -> shows inline Merge / Replace All confirmation
      const incomingBundle = JSON.stringify({
        schemaVersion: 2,
        type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
        customInstructionsEnabled: false,
        activePresetId: 'inc-1',
        presets: [
          { id: 'inc-1', name: 'Incoming One', content: 'INC_1', updatedAt: 10 },
          { id: 'inc-2', name: 'Incoming Two', content: 'INC_2', updatedAt: 11 },
        ],
      });
      await importFile(mounted.input, makeFile(incomingBundle, 'presets.json', 'application/json'));
      await waitFor(() => textOf(mounted.container).includes('Found 2 presets:'), 2000, 'bundle confirm bar');
      buttonByText(mounted.container, 'Merge').click();
      await waitFor(() => useUIStore.getState().customInstructionPresets.length === 4, 3000, 'merged 4 presets');
      assert(useUIStore.getState().activeCustomInstructionPresetId === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, 'merge kept active');
      assert(useUIStore.getState().preferences.customInstructionsEnabled === true, 'merge kept enabled');

      // Import again and choose Replace All
      await importFile(mounted.input, makeFile(incomingBundle, 'presets.json', 'application/json'));
      await waitFor(() => textOf(mounted.container).includes('Found 2 presets:'), 2000, 'bundle confirm bar 2');
      buttonByText(mounted.container, 'Replace All').click();
      await waitFor(() => useUIStore.getState().customInstructionPresets.length === 2, 3000, 'replaced with 2 presets');
      assert(useUIStore.getState().preferences.customInstructions === 'INC_1', 'replace activated inc-1');
      assert(useUIStore.getState().preferences.customInstructionsEnabled === false, 'replace restored enabled=false');
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      HTMLAnchorElement.prototype.click = originalClick;
      await mounted.unmount();
    }
  });

  await runTest('too_large save failure preserves unsaved draft and shows error', async () => {
    await resetStores({
      schemaVersion: 2,
      customInstructionsEnabled: true,
      activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
      presets: [{ id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: 'SMALL', updatedAt: 1 }],
      revision: 1,
      updatedAt: 1,
    });
    const mounted = await mountManager();
    try {
      buttonByText(mounted.container, 'Edit').click();
      await waitFor(() => mounted.container.querySelector('textarea') !== null, 2000, 'edit mode');
      const textarea = mounted.container.querySelector('textarea') as HTMLTextAreaElement;
      const hugeDraft = String.fromCharCode(0).repeat(600 * 1024);
      setReactInputValue(textarea, hugeDraft);
      buttonByText(mounted.container, 'Save').click();
      await waitFor(() => textOf(mounted.container).includes('Too large to save'), 3000, 'too_large feedback');
      assert((mounted.container.querySelector('textarea') as HTMLTextAreaElement).value === hugeDraft, 'huge draft preserved');
      assert(useUIStore.getState().preferences.customInstructions === 'SMALL', 'saved content unchanged');
    } finally {
      await mounted.unmount();
    }
  });

  await runTest('P1-1: confirm-delete locks target presetId across cross-tab switch and cross-tab delete', async () => {
    await resetStores({
      schemaVersion: 2,
      customInstructionsEnabled: true,
      activePresetId: 'p2',
      presets: [
        { id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: 'DEF', updatedAt: 1 },
        { id: 'p2', name: 'Ephemeral', content: 'EPH', updatedAt: 2 },
      ],
      revision: 1,
      updatedAt: 1,
    });
    const mounted = await mountManager();
    try {
      buttonByAria(mounted.container, 'Delete preset').click();
      await waitFor(() => textOf(mounted.container).includes('Delete "Ephemeral"?'), 2000, 'confirm delete ephemeral');

      // Another tab switches active preset to Default while Ephemeral still exists
      chromeEnv.emit({
        schemaVersion: 2,
        customInstructionsEnabled: true,
        activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
        presets: [
          { id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: 'DEF', updatedAt: 1 },
          { id: 'p2', name: 'Ephemeral', content: 'EPH', updatedAt: 2 },
        ],
        revision: 2,
        updatedAt: 2,
      });
      await sleep(80);
      // Confirm bar must still reference Ephemeral, not Default
      assert(textOf(mounted.container).includes('Delete "Ephemeral"?'), 'still targeting Ephemeral');

      // Now another tab deletes Ephemeral, leaving only Default
      chromeEnv.emit({
        schemaVersion: 2,
        customInstructionsEnabled: true,
        activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
        presets: [{ id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: 'DEF', updatedAt: 3 }],
        revision: 3,
        updatedAt: 3,
      });
      await waitFor(() => !textOf(mounted.container).includes('Delete "Ephemeral"?'), 2000, 'confirm bar auto-closed');
      assert(textOf(mounted.container).includes('This preset was deleted in another tab'), 'missing target error shown');
      assert(useUIStore.getState().customInstructionPresets.length === 1, 'Default preserved');
    } finally {
      await mounted.unmount();
    }
  });

  await runTest('P1-4: zh-CN localized default name blocks duplicate create and treats default rename as no-op', async () => {
    resetI18nForTesting('zh-CN');
    await resetStores({
      schemaVersion: 2,
      customInstructionsEnabled: true,
      activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
      presets: [{ id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: 'BASE', updatedAt: 1 }],
      revision: 1,
      updatedAt: 1,
    });
    const mounted = await mountManager();
    try {
      // Creating a preset named 默认 is rejected as duplicate
      buttonByAria(mounted.container, '新建预设').click();
      await waitFor(() => mounted.container.querySelector('input[placeholder="输入预设名称..."]') !== null, 2000, 'zh name input');
      setReactInputValue(mounted.container.querySelector('input[placeholder="输入预设名称..."]') as HTMLInputElement, '默认');
      buttonByAria(mounted.container, '确认').click();
      await waitFor(() => textOf(mounted.container).includes('已存在同名预设'), 2000, 'zh duplicate error');
      buttonByAria(mounted.container, '取消').click();
      await waitFor(() => mounted.container.querySelector('input[placeholder="输入预设名称..."]') === null, 2000, 'create canceled');

      // Renaming unrenamed default preset to 默认 is a no-op that preserves underlying Default
      buttonByAria(mounted.container, '重命名预设').click();
      await waitFor(() => mounted.container.querySelector('input[placeholder="输入预设名称..."]') !== null, 2000, 'zh rename input');
      setReactInputValue(mounted.container.querySelector('input[placeholder="输入预设名称..."]') as HTMLInputElement, '默认');
      buttonByAria(mounted.container, '确认').click();
      await waitFor(() => mounted.container.querySelector('input[placeholder="输入预设名称..."]') === null, 2000, 'rename closed');
      assert(useUIStore.getState().customInstructionPresets[0].name === 'Default', 'underlying Default preserved');
    } finally {
      await mounted.unmount();
    }
  });

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
