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

async function importFile(input: HTMLInputElement, file: File): Promise<string> {
  const dt = new DataTransfer();
  dt.items.add(file);
  input.files = dt.files;
  const nativeValue = input.value;
  assert(input.files !== null && input.files.length === 1, 'real FileList assigned before change');
  assert(nativeValue === `C:\\fakepath\\${file.name}`, `native fakepath before change, got "${nativeValue}"`);
  input.dispatchEvent(new Event('change', { bubbles: true }));
  assert(input.value === '', `file input value cleared after change, got "${input.value}"`);
  assert(input.files !== null && input.files.length === 0, 'file input FileList cleared after change');
  return nativeValue;
}

function mainInstructions(container: HTMLElement): string {
  const pres = [...container.querySelectorAll('pre')];
  return pres.map(p => p.textContent || '').join('\n');
}

function storedRecord(): CustomInstructionsRecord {
  const record = chromeEnv.data[CUSTOM_INSTRUCTIONS_STORAGE_KEY] as CustomInstructionsRecord | undefined;
  assert(record !== undefined, 'authoritative storage record exists');
  return record!;
}

function snapshotStoredRecord(): CustomInstructionsRecord {
  return JSON.parse(JSON.stringify(storedRecord())) as CustomInstructionsRecord;
}

interface PreservedInstructionState {
  record: CustomInstructionsRecord;
  broadcast: string;
  customInstructions: string;
  enabled: boolean;
  activePresetId: string;
  presets: CustomInstructionsRecord['presets'];
}

function assertPreservedInstructionState(expected: PreservedInstructionState, label: string): void {
  const state = useUIStore.getState();
  assert(
    JSON.stringify(storedRecord()) === JSON.stringify(expected.record),
    `${label}: authoritative storage record (revision/presets/enabled/active) unchanged`,
  );
  assert(
    JSON.stringify(state.customInstructionPresets) === JSON.stringify(expected.presets),
    `${label}: complete preset set unchanged`,
  );
  assert(state.activeCustomInstructionPresetId === expected.activePresetId, `${label}: active preset id unchanged`);
  assert(state.preferences.customInstructions === expected.customInstructions, `${label}: active content unchanged`);
  assert(state.preferences.customInstructionsEnabled === expected.enabled, `${label}: enabled unchanged`);
  assert(instructionsState.instructions === expected.broadcast, `${label}: broadcast prompt unchanged`);
}

function customInstructionsToggle(container: HTMLElement): HTMLInputElement {
  const toggles = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  const toggle = toggles.find(input => input.getAttribute('aria-label') === null);
  assert(toggle, 'custom instructions enable checkbox exists');
  return toggle!;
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

  await runTest('import read failure and missing body/preset fields show UI errors and preserve full authoritative state and broadcast', async () => {
    const baselineRecord: CustomInstructionsRecord = {
      schemaVersion: 2,
      customInstructionsEnabled: true,
      activePresetId: 'p2',
      presets: [
        { id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: OLD_CONTENT, updatedAt: 1 },
        { id: 'p2', name: 'Second', content: ROUND_TRIP_CONTENT, updatedAt: 2 },
      ],
      revision: 7,
      updatedAt: 70,
    };
    const unreadable = makeFile('would be readable', 'unreadable.md', 'text/markdown');
    Object.defineProperty(unreadable, 'text', {
      value: () => Promise.reject(new Error('simulated read failure')),
    });
    const cases = [
      { file: unreadable, message: 'Import failed: could not read the file', label: 'read failure' },
      {
        file: makeFile(
          JSON.stringify({ schemaVersion: 1, type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE, customInstructionsEnabled: false }),
          'missing-body.json',
          'application/json',
        ),
        message: 'Import failed: no custom instructions found in file',
        label: 'missing customInstructions body',
      },
      {
        file: makeFile(
          JSON.stringify({
            schemaVersion: 2,
            type: CUSTOM_INSTRUCTIONS_EXPORT_TYPE,
            customInstructionsEnabled: true,
            presets: [{ id: 'inc', name: 'Incomplete preset' }],
          }),
          'missing-preset-content.json',
          'application/json',
        ),
        message: 'Import failed: no custom instructions found in file',
        label: 'missing preset content field',
      },
    ];
    for (const item of cases) {
      await resetStores(baselineRecord);
      const mounted = await mountManager();
      try {
        await waitFor(() => instructionsState.instructions.includes(ROUND_TRIP_CONTENT), 3000, 'baseline broadcast');
        const expected: PreservedInstructionState = {
          record: baselineRecord,
          broadcast: instructionsState.instructions,
          customInstructions: ROUND_TRIP_CONTENT,
          enabled: true,
          activePresetId: 'p2',
          presets: baselineRecord.presets,
        };
        // Each error must appear on a fresh component, rather than match feedback from the previous import.
        assert(!textOf(mounted.container).includes('Import failed'), `${item.label}: no stale error before import`);
        await importFile(mounted.input, item.file);
        await waitFor(() => textOf(mounted.container).includes(item.message), 3000, `${item.label}: UI error`);
        assertPreservedInstructionState(expected, item.label);
      } finally {
        await mounted.unmount();
      }
    }
  });

  await runTest('same File imported twice is processed twice with native fakepath/cleared input, and empty cancel is a no-op', async () => {
    await resetStores();
    const mounted = await mountManager();
    try {
      const file = makeFile('REPEAT\n重复内容', 'repeat.md', 'text/markdown');

      const firstNativeValue = await importFile(mounted.input, file);
      assert(firstNativeValue === 'C:\\fakepath\\repeat.md', `native fakepath first selection "${firstNativeValue}"`);
      assert(mounted.input.value === '', 'input.value cleared after first change');
      assert(mounted.input.files !== null && mounted.input.files.length === 0, 'FileList cleared after first change');
      await waitFor(
        () =>
          useUIStore.getState().preferences.customInstructions === 'REPEAT\n重复内容' &&
          useUIStore.getState().customInstructionPresets.length === 1,
        3000,
        'first import replaced initial empty default in place',
      );
      assert(
        useUIStore.getState().customInstructionPresets[0].id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
        'first import kept default id in place',
      );
      assert(useUIStore.getState().customInstructionPresets[0].name === 'repeat', 'first import derived name repeat');
      assert(useUIStore.getState().preferences.customInstructionsEnabled === true, 'first import enabled');
      await waitFor(() => textOf(mounted.container).includes('Imported'), 2000, 'first import feedback');

      const secondNativeValue = await importFile(mounted.input, file);
      assert(secondNativeValue === 'C:\\fakepath\\repeat.md', `native fakepath second selection "${secondNativeValue}"`);
      assert(mounted.input.value === '', 'input.value cleared after second change');
      assert(mounted.input.files !== null && mounted.input.files.length === 0, 'FileList cleared after second change');
      await waitFor(
        () => useUIStore.getState().customInstructionPresets.length === 2,
        3000,
        'second same-File import appended preset',
      );
      const presets = useUIStore.getState().customInstructionPresets;
      assert(
        presets[0].id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID &&
          presets[0].name === 'repeat' &&
          presets[0].content === 'REPEAT\n重复内容',
        'first preset retained after append',
      );
      assert(
        presets[1].name === 'repeat (2)' && presets[1].content === 'REPEAT\n重复内容',
        'second import appended disambiguated repeat (2)',
      );
      assert(presets[1].id !== DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, 'appended preset got a new id');
      const activeId = useUIStore.getState().activeCustomInstructionPresetId;
      assert(activeId === presets[1].id, 'second import activated appended preset');
      assert(useUIStore.getState().preferences.customInstructionsEnabled === true, 'enabled remains true');
      await waitFor(() => instructionsState.instructions.includes('REPEAT\n重复内容'), 3000, 'broadcast after two imports');

      const storedAfterSecond = snapshotStoredRecord();
      assert(storedAfterSecond.revision === 2, `two real writes reached authoritative storage, revision ${storedAfterSecond.revision}`);
      const expected: PreservedInstructionState = {
        record: storedAfterSecond,
        broadcast: instructionsState.instructions,
        customInstructions: 'REPEAT\n重复内容',
        enabled: true,
        activePresetId: activeId,
        presets: JSON.parse(JSON.stringify(presets)) as CustomInstructionsRecord['presets'],
      };

      mounted.input.value = '';
      mounted.input.files = new DataTransfer().files;
      assert(mounted.input.files !== null && mounted.input.files.length === 0, 'empty FileList simulates cancelled picker');
      const select = mounted.container.querySelector('select') as HTMLSelectElement;
      assert(select.value === activeId, 'select points to active appended preset before cancel');
      mounted.input.dispatchEvent(new Event('change', { bubbles: true }));
      await sleep(250);

      assertPreservedInstructionState(expected, 'empty cancel');
      assert(select.value === activeId, 'selection control unchanged after cancel');
      assert(customInstructionsToggle(mounted.container).checked === true, 'enabled switch unchanged after cancel');
      assert(!textOf(mounted.container).includes('Import failed'), 'cancelled picker shows no failure feedback');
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
      const createdUrls: string[] = [];
      const revokedUrls: string[] = [];
      URL.createObjectURL = (value: Blob | MediaSource) => {
        lastBlob = value as Blob;
        const url = `blob:test-export-${createdUrls.length + 1}`;
        createdUrls.push(url);
        return url;
      };
      URL.revokeObjectURL = (url: string) => { revokedUrls.push(url); };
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

      await waitFor(() => revokedUrls.length === 2, 3000, 'both production export URLs revoked');
      assert(createdUrls.length === 2 && createdUrls[0] !== createdUrls[1], 'two unique export object URLs created');
      assert(revokedUrls.filter(url => url === createdUrls[0]).length === 1, 'first export URL revoked exactly once');
      assert(revokedUrls.filter(url => url === createdUrls[1]).length === 1, 'second export URL revoked exactly once');
      await sleep(250);
      assert(revokedUrls.length === 2, 'no extra export URL revocations');
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      HTMLAnchorElement.prototype.click = originalClick;
      await mounted.unmount();
    }
  });

  await runTest('Export Current real Blob revokes URL once and v1 re-import appends with add-single semantics', async () => {
    const initialRecord: CustomInstructionsRecord = {
      schemaVersion: 2,
      customInstructionsEnabled: true,
      activePresetId: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
      presets: [
        { id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: '中文预设', content: ROUND_TRIP_CONTENT, updatedAt: 1 },
      ],
      revision: 4,
      updatedAt: 4,
    };
    await resetStores(initialRecord);
    const mounted = await mountManager();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    try {
      await waitFor(() => instructionsState.instructions.includes(ROUND_TRIP_CONTENT), 3000, 'baseline broadcast');

      let capturedBlob: Blob | null = null;
      const createdUrls: string[] = [];
      const revokedUrls: string[] = [];
      let downloadName = '';
      let downloadHref = '';
      URL.createObjectURL = (value: Blob | MediaSource) => {
        capturedBlob = value as Blob;
        const url = 'blob:instruction-current-export';
        createdUrls.push(url);
        return url;
      };
      URL.revokeObjectURL = (url: string) => { revokedUrls.push(url); };
      HTMLAnchorElement.prototype.click = function () {
        downloadName = this.download;
        downloadHref = this.getAttribute('href') || '';
      };

      const exportStartedAt = Date.now();
      buttonByText(mounted.container, 'Export Current').click();
      await waitFor(() => capturedBlob !== null, 2000, 'real Export Current Blob');
      const exportFinishedAt = Date.now();
      assert(downloadName === CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME, `single filename ${downloadName}`);
      assert(downloadHref === 'blob:instruction-current-export', `anchor href ${downloadHref}`);
      assert(createdUrls.length === 1 && createdUrls[0] === downloadHref, 'one created URL matches anchor href');
      assert(capturedBlob!.type === 'application/json', `Blob type ${capturedBlob!.type}`);
      assert(capturedBlob!.size > 0, 'captured real Blob has bytes');

      const exported = JSON.parse(await capturedBlob!.text());
      assert(exported.schemaVersion === 1, 'v1 schemaVersion');
      assert(exported.type === CUSTOM_INSTRUCTIONS_EXPORT_TYPE, 'v1 export type marker');
      assert(exported.name === '中文预设', `exported name ${exported.name}`);
      assert(exported.customInstructions === ROUND_TRIP_CONTENT, 'exact CJK/newline/quote content in export');
      assert(exported.customInstructionsEnabled === true, 'enabled exported as true');
      const exportedAtMs = Date.parse(exported.exportedAt);
      assert(typeof exported.exportedAt === 'string' && !Number.isNaN(exportedAtMs), 'exportedAt is valid ISO time');
      assert(new Date(exportedAtMs).toISOString() === exported.exportedAt, 'exportedAt round-trips as ISO string');
      assert(exportedAtMs >= exportStartedAt - 1000 && exportedAtMs <= exportFinishedAt + 1000, 'exportedAt near export time');
      await waitFor(() => textOf(mounted.container).includes('Exported'), 2000, 'export feedback');

      await waitFor(() => revokedUrls.length === 1, 3000, 'production timer revokes Export Current URL');
      assert(revokedUrls[0] === 'blob:instruction-current-export', 'same created URL revoked');
      await sleep(250);
      assert(createdUrls.length === 1 && revokedUrls.length === 1, 'Export Current URL revoked exactly once');

      const toggle = customInstructionsToggle(mounted.container);
      assert(toggle.checked === true, 'enabled switch starts checked');
      toggle.click();
      await waitFor(
        () => useUIStore.getState().preferences.customInstructionsEnabled === false,
        3000,
        'disabled before v1 re-import',
      );
      await waitFor(
        () => !instructionsState.instructions.includes(ROUND_TRIP_CONTENT),
        3000,
        'disabled content leaves broadcast',
      );

      const roundTripFile = new File([capturedBlob!], 'round-trip-v1.json', { type: capturedBlob!.type });
      await importFile(mounted.input, roundTripFile);
      await waitFor(
        () => useUIStore.getState().customInstructionPresets.length === 2,
        3000,
        'v1 export re-import appended via add-single',
      );
      const afterImport = useUIStore.getState();
      assert(afterImport.customInstructionPresets.length === 2, 'non-empty state appended instead of replaced');
      assert(
        afterImport.customInstructionPresets[0].id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID &&
          afterImport.customInstructionPresets[0].name === '中文预设' &&
          afterImport.customInstructionPresets[0].content === ROUND_TRIP_CONTENT,
        'original preset retained',
      );
      const appended = afterImport.customInstructionPresets[1];
      assert(appended.id !== DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, 'appended preset got new id');
      assert(appended.name === '中文预设 (2)', `disambiguated appended name ${appended.name}`);
      assert(appended.content === ROUND_TRIP_CONTENT, 're-imported content matches exact exported text');
      assert(afterImport.activeCustomInstructionPresetId === appended.id, 'appended preset became active');
      assert(afterImport.preferences.customInstructions === ROUND_TRIP_CONTENT, 'active prompt is exact content');
      assert(afterImport.preferences.customInstructionsEnabled === true, 'v1 enabled=true restored global enabled');
      await waitFor(
        () => instructionsState.instructions.includes(ROUND_TRIP_CONTENT),
        3000,
        're-imported content reaches broadcast',
      );

      const stored = storedRecord();
      assert(stored.revision === 6, `authoritative revision advanced through toggle and import, got ${stored.revision}`);
      assert(stored.activePresetId === appended.id, 'authoritative activePresetId is appended preset');
      assert(stored.customInstructionsEnabled === true, 'authoritative enabled is true');
      assert(stored.presets.length === 2 && stored.presets[1].content === ROUND_TRIP_CONTENT, 'authoritative storage has both presets');
      assert(stored.presets[0].content === ROUND_TRIP_CONTENT, 'authoritative storage retained first preset content');
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
      HTMLAnchorElement.prototype.click = originalClick;
      await mounted.unmount();
    }
  });

  await runTest('Export All real v2 Blob round-trips through Merge and Replace All restoring presets, active selection and enabled switch', async () => {
    const originalRecord: CustomInstructionsRecord = {
      schemaVersion: 2,
      customInstructionsEnabled: false,
      activePresetId: 'p2',
      presets: [
        { id: DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID, name: 'Default', content: ROUND_TRIP_CONTENT, updatedAt: 1 },
        { id: 'p2', name: 'Second', content: OLD_CONTENT, updatedAt: 2 },
      ],
      revision: 3,
      updatedAt: 3,
    };
    await resetStores(originalRecord);
    const mounted = await mountManager();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const originalClick = HTMLAnchorElement.prototype.click;
    try {
      await waitFor(
        () => useUIStore.getState().preferences.customInstructions === OLD_CONTENT,
        3000,
        'initial active p2 content loaded',
      );

      let capturedBundleBlob: Blob | null = null;
      const createdUrls: string[] = [];
      const revokedUrls: string[] = [];
      let downloadName = '';
      let downloadHref = '';
      URL.createObjectURL = (value: Blob | MediaSource) => {
        capturedBundleBlob = value as Blob;
        const url = 'blob:instruction-bundle-export';
        createdUrls.push(url);
        return url;
      };
      URL.revokeObjectURL = (url: string) => { revokedUrls.push(url); };
      HTMLAnchorElement.prototype.click = function () {
        downloadName = this.download;
        downloadHref = this.getAttribute('href') || '';
      };

      buttonByText(mounted.container, 'Export All').click();
      await waitFor(() => capturedBundleBlob !== null, 2000, 'real Export All Blob');
      assert(downloadName === CUSTOM_INSTRUCTIONS_BUNDLE_EXPORT_FILE_NAME, `bundle filename ${downloadName}`);
      assert(downloadHref === 'blob:instruction-bundle-export', `bundle anchor href ${downloadHref}`);
      assert(createdUrls.length === 1 && createdUrls[0] === downloadHref, 'one created bundle URL matches anchor href');
      assert(capturedBundleBlob!.type === 'application/json', `bundle Blob type ${capturedBundleBlob!.type}`);
      assert(capturedBundleBlob!.size > 0, 'captured real bundle Blob has bytes');

      const parsedBundle = JSON.parse(await capturedBundleBlob!.text());
      assert(parsedBundle.schemaVersion === 2, 'v2 bundle schemaVersion');
      assert(parsedBundle.type === CUSTOM_INSTRUCTIONS_EXPORT_TYPE, 'v2 bundle export type marker');
      assert(parsedBundle.customInstructionsEnabled === false, 'bundle captured enabled=false');
      assert(parsedBundle.activePresetId === 'p2', `bundle captured active p2, got ${parsedBundle.activePresetId}`);
      assert(Array.isArray(parsedBundle.presets) && parsedBundle.presets.length === 2, 'bundle captured two presets');
      assert(
        parsedBundle.presets[0].id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID &&
          parsedBundle.presets[0].name === 'Default' &&
          parsedBundle.presets[0].content === ROUND_TRIP_CONTENT &&
          parsedBundle.presets[0].updatedAt === 1,
        'bundle captured Default preset exactly',
      );
      assert(
        parsedBundle.presets[1].id === 'p2' &&
          parsedBundle.presets[1].name === 'Second' &&
          parsedBundle.presets[1].content === OLD_CONTENT &&
          parsedBundle.presets[1].updatedAt === 2,
        'bundle captured Second preset exactly',
      );
      const bundleExportedAt = Date.parse(parsedBundle.exportedAt);
      assert(typeof parsedBundle.exportedAt === 'string' && !Number.isNaN(bundleExportedAt), 'bundle exportedAt valid');

      await waitFor(() => revokedUrls.length === 1, 3000, 'production timer revokes Export All URL');
      assert(revokedUrls[0] === downloadHref, 'same created bundle URL revoked');
      await sleep(250);
      assert(createdUrls.length === 1 && revokedUrls.length === 1, 'Export All URL revoked exactly once');

      // Mutate local state via real UI: delete active p2, then switch enabled on.
      buttonByAria(mounted.container, 'Delete preset').click();
      await waitFor(() => textOf(mounted.container).includes('Delete "Second"?'), 2000, 'delete Second confirm');
      buttonByText(mounted.container, 'Delete').click();
      await waitFor(() => useUIStore.getState().customInstructionPresets.length === 1, 3000, 'Second deleted');
      assert(
        useUIStore.getState().activeCustomInstructionPresetId === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
        'local active fell back to Default',
      );
      assert(useUIStore.getState().preferences.customInstructions === ROUND_TRIP_CONTENT, 'local active content is Default');
      const toggle = customInstructionsToggle(mounted.container);
      assert(toggle.checked === false, 'enabled switch starts unchecked from original false');
      toggle.click();
      await waitFor(
        () => useUIStore.getState().preferences.customInstructionsEnabled === true,
        3000,
        'local enabled switched on',
      );
      await waitFor(() => instructionsState.instructions.includes(ROUND_TRIP_CONTENT), 3000, 'local Default broadcast');

      const makeBundleFile = () => new File([capturedBundleBlob!], downloadName, { type: capturedBundleBlob!.type });

      // Merge the actual exported v2 Blob: single remaining local Default is an exact duplicate; Second is appended.
      await importFile(mounted.input, makeBundleFile());
      await waitFor(() => textOf(mounted.container).includes('Found 2 presets:'), 2000, 'bundle confirm bar for Merge');
      buttonByText(mounted.container, 'Merge').click();
      await waitFor(() => useUIStore.getState().customInstructionPresets.length === 2, 3000, 'Merge restored missing Second');
      const merged = useUIStore.getState();
      assert(
        merged.customInstructionPresets[0].id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID &&
          merged.customInstructionPresets[0].name === 'Default' &&
          merged.customInstructionPresets[0].content === ROUND_TRIP_CONTENT,
        'Merge kept local Default preset',
      );
      assert(
        merged.customInstructionPresets[1].name === 'Second' && merged.customInstructionPresets[1].content === OLD_CONTENT,
        'Merge appended Second from exported bundle',
      );
      assert(
        merged.activeCustomInstructionPresetId === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
        'Merge kept local active Default',
      );
      assert(merged.preferences.customInstructions === ROUND_TRIP_CONTENT, 'Merge kept local active content');
      assert(merged.preferences.customInstructionsEnabled === true, 'Merge kept local enabled=true');
      await waitFor(
        () =>
          instructionsState.instructions.includes(ROUND_TRIP_CONTENT) &&
          !instructionsState.instructions.includes(OLD_CONTENT),
        3000,
        'Merge broadcast follows kept active Default only',
      );

      // Replace All with the same real exported v2 Blob restores the complete original snapshot.
      await importFile(mounted.input, makeBundleFile());
      await waitFor(() => textOf(mounted.container).includes('Found 2 presets:'), 2000, 'bundle confirm bar for Replace All');
      buttonByText(mounted.container, 'Replace All').click();
      await waitFor(
        () => useUIStore.getState().activeCustomInstructionPresetId === 'p2' &&
          useUIStore.getState().customInstructionPresets.length === 2,
        3000,
        'Replace All restored active p2',
      );
      const restored = useUIStore.getState();
      const restoredPresets = restored.customInstructionPresets;
      assert(restoredPresets.length === 2, 'Replace All restored exactly two presets');
      assert(
        restoredPresets[0].id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID &&
          restoredPresets[0].name === 'Default' &&
          restoredPresets[0].content === ROUND_TRIP_CONTENT &&
          restoredPresets[0].updatedAt === 1,
        'Replace All restored Default preset id/name/content/updatedAt',
      );
      assert(
        restoredPresets[1].id === 'p2' &&
          restoredPresets[1].name === 'Second' &&
          restoredPresets[1].content === OLD_CONTENT &&
          restoredPresets[1].updatedAt === 2,
        'Replace All restored Second preset id/name/content/updatedAt',
      );
      assert(restored.activeCustomInstructionPresetId === 'p2', 'Replace All restored active selection p2');
      assert(restored.preferences.customInstructions === OLD_CONTENT, 'Replace All restored active content OLD_CONTENT');
      assert(restored.preferences.customInstructionsEnabled === false, 'Replace All restored enabled=false');
      assert(
        (mounted.container.querySelector('select') as HTMLSelectElement).value === 'p2',
        'select control shows restored active p2',
      );
      assert(customInstructionsToggle(mounted.container).checked === false, 'enabled switch shows restored false');
      await waitFor(
        () =>
          !instructionsState.instructions.includes(OLD_CONTENT) &&
          !instructionsState.instructions.includes(ROUND_TRIP_CONTENT),
        3000,
        'disabled restored presets stay out of broadcast',
      );

      const stored = storedRecord();
      assert(stored.activePresetId === 'p2', 'authoritative activePresetId restored to p2');
      assert(stored.customInstructionsEnabled === false, 'authoritative enabled restored to false');
      assert(stored.presets.length === 2, 'authoritative storage restored two presets');
      assert(
        stored.presets[0].id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID &&
          stored.presets[0].name === 'Default' &&
          stored.presets[0].content === ROUND_TRIP_CONTENT &&
          stored.presets[0].updatedAt === 1,
        'authoritative storage restored Default preset',
      );
      assert(
        stored.presets[1].id === 'p2' &&
          stored.presets[1].name === 'Second' &&
          stored.presets[1].content === OLD_CONTENT &&
          stored.presets[1].updatedAt === 2,
        'authoritative storage restored Second preset',
      );
      assert(stored.revision > originalRecord.revision, 'authoritative revision advanced across local edits and imports');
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
