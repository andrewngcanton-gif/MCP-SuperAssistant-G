import { notifyGeminiSubmission } from '../../pages/content/src/render_prescript/src/provenance/geminiTurnGate';
import { beginUserSubmission } from '../../pages/content/src/render_prescript/src/provenance/aistudioTurnGate';
import { GeminiAdapter } from '@src/plugins/adapters/gemini.adapter';
import { AIStudioAdapter } from '@src/plugins/adapters/aistudio.adapter';
import { automationService } from '@src/services/automation.service';
import { resultAttachmentAuthority } from '@src/services/resultAttachmentAuthority';
import { hasNativeAttachmentInsideHost } from '@src/render_prescript/src/renderer/functionResult';
import { displayResult } from '@src/render_prescript/src/renderer/components';
import { useUIStore } from '@src/stores/ui.store';
import { useAdapterStore } from '@src/stores/adapter.store';
import { DEFAULT_MAX_BATCH_IMAGES, MAX_BATCH_IMAGE_BYTES } from '@extension/shared';

declare global {
  interface Window {
    __setMockHost: (h: string) => void;
    __setMockPath: (p: string) => void;
    __testResults?: Array<{ name: string; pass: boolean; error?: string }>;
    __testsDone?: boolean;
  }
}

const results: Array<{ name: string; pass: boolean; error?: string }> = [];
const assert = (cond: unknown, msg: string): void => {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
};
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms: number, msg: string): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error(msg);
    await sleep(30);
  }
};

async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    results.push({ name, pass: true });
  } catch (err: any) {
    results.push({ name, pass: false, error: err?.stack || String(err) });
  }
}

function attachMockContext<T>(adapter: T): T {
  const noop = () => {};
  (adapter as any).context = {
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    eventBus: { emit: noop, on: noop, off: noop },
    stores: { ui: useUIStore.getState() },
  };
  return adapter;
}

function makePngFile(name: string, sizeBytes = 64): File {
  const bytes = new Uint8Array(sizeBytes);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new File([bytes], name, { type: 'image/png' });
}

function mountGeminiComposer(variant: 'legacy' | 'capsule', opts?: { withHiddenInput?: boolean }) {
  document.body.innerHTML = '';
  const root = document.createElement('div');
  root.className = variant === 'capsule' ? 'prompt-input-container' : 'input-area-container';
  const inner = document.createElement('div');
  inner.className = variant === 'capsule' ? 'prompt-input-inner' : 'input-area';

  const editor = document.createElement('div');
  editor.setAttribute('contenteditable', 'true');
  if (variant === 'capsule') {
    editor.setAttribute('data-test-id', 'prompt-input');
    editor.setAttribute('data-lexical-editor', 'true');
    editor.setAttribute('role', 'textbox');
  } else {
    editor.className = 'ql-editor textarea new-input-ui';
  }
  Object.assign(editor.style, { width: '320px', height: '48px', display: 'block' });

  const previews = document.createElement('div');
  previews.className = 'attachment-previews';

  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = 'send-button';
  sendBtn.setAttribute('aria-label', 'Send message');
  sendBtn.disabled = false;
  Object.assign(sendBtn.style, { width: '36px', height: '36px', display: 'inline-block' });

  let fileInput: HTMLInputElement | null = null;
  if (opts?.withHiddenInput !== false) {
    fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = 'image/*';
    fileInput.style.display = 'none';
    fileInput.addEventListener('change', () => {
      const files = Array.from(fileInput?.files ?? []);
      for (const f of files) {
        const chip = document.createElement('div');
        chip.className = 'file-preview';
        chip.setAttribute('data-testid', 'attachment-preview');
        chip.textContent = f.name;
        previews.appendChild(chip);
      }
    });
    inner.appendChild(fileInput);
  }

  inner.append(previews, editor, sendBtn);
  root.appendChild(inner);
  document.body.appendChild(root);

  const addLoadingSpinner = () => {
    const sp = document.createElement('div');
    sp.setAttribute('role', 'progressbar');
    sp.className = 'upload-spinner';
    previews.appendChild(sp);
    return sp;
  };

  const addPreexistingPreview = (label: string) => {
    const chip = document.createElement('div');
    chip.className = 'file-preview';
    chip.setAttribute('data-testid', 'attachment-preview');
    chip.textContent = label;
    previews.appendChild(chip);
    return chip;
  };

  return { root, editor, previews, sendBtn, fileInput, addLoadingSpinner, addPreexistingPreview };
}

function mountAistudioPlayground() {
  document.body.innerHTML = '';
  const promptBox = document.createElement('ms-prompt-box');
  const box = document.createElement('div');
  box.className = 'prompt-box-container';
  const previews = document.createElement('div');
  previews.className = 'uploaded-files';

  const ta = document.createElement('textarea');
  ta.className = 'cdk-textarea-autosize textarea';
  ta.setAttribute('aria-label', 'Enter a prompt');
  Object.assign(ta.style, { width: '320px', height: '48px', display: 'block' });

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/*';
  fileInput.style.display = 'none';
  fileInput.addEventListener('change', () => {
    for (const f of Array.from(fileInput.files ?? [])) {
      const chip = document.createElement('ms-prompt-media');
      chip.textContent = f.name;
      previews.appendChild(chip);
    }
  });

  const msRun = document.createElement('ms-run-button');
  const runBtn = document.createElement('button');
  runBtn.type = 'submit';
  runBtn.textContent = 'Run  Ctrl  keyboard_return';
  Object.assign(runBtn.style, { width: '80px', height: '36px', display: 'inline-block' });
  msRun.appendChild(runBtn);

  box.append(previews, ta, fileInput, msRun);
  promptBox.appendChild(box);
  document.body.appendChild(promptBox);

  return { promptBox, box, previews, ta, fileInput, runBtn };
}

function mountAistudioApps() {
  document.body.innerHTML = '';
  const form = document.createElement('ms-applet-generator-form');
  const container = document.createElement('div');
  container.className = 'input-container';
  const previews = document.createElement('div');
  previews.className = 'apps-previews';

  const editor = document.createElement('div');
  editor.className = 'textarea prompt-textarea';
  editor.setAttribute('role', 'textbox');
  editor.setAttribute('contenteditable', 'plaintext-only');
  Object.assign(editor.style, { width: '320px', height: '48px', display: 'block' });

  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/*';
  fileInput.style.display = 'none';
  fileInput.addEventListener('change', () => {
    for (const f of Array.from(fileInput.files ?? [])) {
      const chip = document.createElement('ms-uploaded-file');
      chip.textContent = f.name;
      previews.appendChild(chip);
    }
  });

  const buttonsRow = document.createElement('div');
  buttonsRow.className = 'buttons-row';
  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.setAttribute('aria-label', 'Send');
  sendBtn.textContent = 'Send';
  Object.assign(sendBtn.style, { width: '60px', height: '36px', display: 'inline-block' });
  buttonsRow.appendChild(sendBtn);

  container.append(previews, editor, fileInput, buttonsRow);
  form.appendChild(container);
  document.body.appendChild(form);

  return { form, container, previews, editor, fileInput, sendBtn };
}

async function main(): Promise<void> {
  await runTest('Gemini legacy Quill attaches via hidden input and respects baseline+delta & loading spinner', async () => {
    window.__setMockHost('gemini.google.com');
    window.__setMockPath('/app/legacy-img');
    const page = mountGeminiComposer('legacy');
    page.addPreexistingPreview('user-existing.png');
    const spinner = page.addLoadingSpinner();

    const origClipboardWrite = navigator.clipboard?.write;
    let clipboardWrites = 0;
    if (navigator.clipboard) {
      (navigator.clipboard as any).write = () => {
        clipboardWrites++;
        return Promise.resolve();
      };
    }
    try {
      const adapter = attachMockContext(new GeminiAdapter());
      const baseline = adapter.getAttachmentCount();
      assert(baseline === 1, `expected baseline 1, got ${baseline}`);

      const res = await adapter.attachFiles([makePngFile('mcp-legacy.png')], { baselineCount: baseline });
      assert(res.success && res.attachedCount === 1, `attachFiles failed: ${JSON.stringify(res)}`);
      assert(adapter.getAttachmentCount() === 2, 'expected 2 total previews after attach');
      assert(clipboardWrites === 0, 'must never call navigator.clipboard.write()');

      let readyResolved = false;
      const readyPromise = adapter
        .waitForAttachmentsReady({ baselineCount: 1, expectedAddedCount: 1, timeoutMs: 2500 })
        .then(v => {
          readyResolved = true;
          return v;
        });
      await sleep(180);
      assert(!readyResolved, 'waitForAttachmentsReady must wait while spinner is visible');
      spinner.remove();
      assert((await readyPromise) === true, 'waitForAttachmentsReady must resolve true after spinner disappears');
    } finally {
      if (navigator.clipboard && origClipboardWrite) {
        (navigator.clipboard as any).write = origClipboardWrite;
      }
    }
  });

  await runTest('Gemini capsule Lexical falls back to main-world MCP_DROP_FILE + ACK when hidden input absent', async () => {
    window.__setMockHost('gemini.google.com');
    window.__setMockPath('/app/capsule-img');
    const page = mountGeminiComposer('capsule', { withHiddenInput: false });
    const dropMessages: any[] = [];

    const origPostMessage = window.postMessage.bind(window);
    let capturedTargetOrigin: string | undefined;
    let capturedTransfer: any[] | undefined;
    (window as any).postMessage = (data: any, targetOrigin: string, transfer?: any[]) => {
      if (data?.type === 'MCP_DROP_FILE') {
        dropMessages.push(data);
        capturedTargetOrigin = targetOrigin;
        capturedTransfer = transfer;
        const chip = document.createElement('div');
        chip.className = 'file-preview';
        chip.textContent = data.fileName || 'dropped.png';
        page.previews.appendChild(chip);
        setTimeout(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              data: { type: 'MCP_DROP_FILE_ACK', requestId: data.requestId, status: 'accepted' },
              origin: window.location.origin,
              source: window,
            }),
          );
        }, 10);
        return;
      }
      return origPostMessage(data, targetOrigin, transfer);
    };
    try {
      const adapter = attachMockContext(new GeminiAdapter());
      (adapter as any).injectFileDropListener = async () => true;
      const res = await adapter.attachFiles([makePngFile('mcp-capsule.png')], { baselineCount: 0 });
      assert(res.success && res.attachedCount === 1, `capsule drop attach failed: ${JSON.stringify(res)}`);
      assert(dropMessages.length === 1, `expected 1 MCP_DROP_FILE message, got ${dropMessages.length}`);
      assert(capturedTargetOrigin === window.location.origin && capturedTargetOrigin !== '*', `targetOrigin must match origin, got ${capturedTargetOrigin}`);
      assert(dropMessages[0].fileBuffer instanceof ArrayBuffer, 'MCP_DROP_FILE must transfer ArrayBuffer');
      assert(Array.isArray(capturedTransfer) && capturedTransfer.length === 1 && capturedTransfer[0] === dropMessages[0].fileBuffer, 'fileBuffer must be in transfer list');
      const ready = await adapter.waitForAttachmentsReady({ baselineCount: 0, expectedAddedCount: 1, timeoutMs: 2000 });
      assert(ready === true, 'capsule waitForAttachmentsReady must resolve true');
    } finally {
      window.postMessage = origPostMessage;
    }
  });

  await runTest('Gemini attachFiles stops immediately when AbortSignal is aborted', async () => {
    window.__setMockHost('gemini.google.com');
    window.__setMockPath('/app/abort-test');
    mountGeminiComposer('legacy');
    const adapter = attachMockContext(new GeminiAdapter());
    const ac = new AbortController();
    ac.abort();
    const res = await adapter.attachFiles([makePngFile('never.png')], { baselineCount: 0, signal: ac.signal });
    assert(!res.success && res.attachedCount === 0 && res.error === 'aborted', `expected aborted result, got ${JSON.stringify(res)}`);
  });

  await runTest('AI Studio Playground attaches via hidden input and respects upload readiness', async () => {
    window.__setMockHost('aistudio.google.com');
    window.__setMockPath('/prompts/new_chat');
    const page = mountAistudioPlayground();
    const adapter = attachMockContext(new AIStudioAdapter());
    const res = await adapter.attachFiles([makePngFile('aistudio-pg.png')], { baselineCount: 0 });
    assert(res.success && res.attachedCount === 1, `AI Studio Playground attach failed: ${JSON.stringify(res)}`);
    assert(page.previews.querySelectorAll('ms-prompt-media').length === 1, 'expected 1 ms-prompt-media preview');
    const ready = await adapter.waitForAttachmentsReady({ baselineCount: 0, expectedAddedCount: 1, timeoutMs: 2000 });
    assert(ready === true, 'AI Studio Playground waitForAttachmentsReady must succeed');
  });

  await runTest('AI Studio Apps (/app/apps) attaches via hidden input without clipboard API', async () => {
    window.__setMockHost('aistudio.google.com');
    window.__setMockPath('/app/apps');
    const page = mountAistudioApps();
    const adapter = attachMockContext(new AIStudioAdapter());
    const res = await adapter.attachFiles([makePngFile('aistudio-apps.png')], { baselineCount: 0 });
    assert(res.success && res.attachedCount === 1, `AI Studio Apps attach failed: ${JSON.stringify(res)}`);
    assert(page.previews.querySelectorAll('ms-uploaded-file').length === 1, 'expected 1 ms-uploaded-file preview');
    const ready = await adapter.waitForAttachmentsReady({ baselineCount: 0, expectedAddedCount: 1, timeoutMs: 2000 });
    assert(ready === true, 'AI Studio Apps waitForAttachmentsReady must succeed');
  });

  await runTest('hasNativeAttachmentInsideHost protects remote https:, blob:, data:image/ in real DOM and skips extension/avatar images', async () => {
    const makeDiv = (html: string) => {
      const d = document.createElement('div');
      d.innerHTML = html;
      return d;
    };
    assert(hasNativeAttachmentInsideHost(makeDiv('<img src="https://lh3.googleusercontent.com/reloaded-img" />')) === true, 'remote https img must be protected');
    assert(hasNativeAttachmentInsideHost(makeDiv('<img src="blob:https://gemini.google.com/abc" />')) === true, 'blob img must be protected');
    assert(hasNativeAttachmentInsideHost(makeDiv('<img src="data:image/png;base64,AAAA" />')) === true, 'data:image img must be protected');
    assert(hasNativeAttachmentInsideHost(makeDiv('<img data-mcp-extension-image="1" src="blob:https://gemini.google.com/ext" />')) === false, 'extension img must be ignored');
    assert(hasNativeAttachmentInsideHost(makeDiv('<img class="user-avatar" src="https://lh3.googleusercontent.com/avatar" />')) === false, 'user-avatar must be ignored');
    assert(hasNativeAttachmentInsideHost(makeDiv('<button><img width="16" height="16" src="https://example.com/icon.png" /></button>')) === false, 'small button icon must be ignored');
  });

  await runTest('AutomationService coalesces parallel image results, dedupes duplicates, blocks on sanitization/limit errors, and supports retry', async () => {
    window.__setMockHost('test-auto.local');
    window.__setMockPath('/app/auto-batch');
    document.body.innerHTML = '';

    const attachedCalls: string[][] = [];
    const insertedTexts: string[] = [];
    let submitCount = 0;
    let waitCalls = 0;
    let shouldFailNextAttach = false;
    const statusEvents: any[] = [];

    const onStatus = (ev: Event) => statusEvents.push((ev as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);

    const mockPlugin: any = {
      name: 'MockGemini',
      hostnames: ['gemini.google.com'],
      getAttachmentCount: () => attachedCalls.reduce((n, g) => n + g.length, 0),
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        if (shouldFailNextAttach) {
          shouldFailNextAttach = false;
          return { success: false, baselineCount: options?.baselineCount ?? 0, attachedCount: 0, error: 'drop_timeout' };
        }
        attachedCalls.push(files.map(f => f.name));
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => {
        waitCalls++;
        return true;
      },
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      insertText: async (text: string) => {
        insertedTexts.push(text);
        return true;
      },
      submitForm: async () => {
        submitCount++;
        return true;
      },
      insertTextIntoInput: async (text: string) => {
        insertedTexts.push(text);
        return true;
      },
      triggerSubmission: async () => {
        submitCount++;
        return true;
      },
    };

    useAdapterStore.setState(state => ({ ...state, activeAdapterName: 'MockGemini', lastAdapterError: null, getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }) }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.05, autoSubmitDelay: 0.1 },
    }));
    await automationService.initialize();

    try {
      // 1) Mixed text + image, followed by duplicate event
      const d1: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '1',
        invocationId: 'inv-1',
        result: '<function_result call_id="1">image ok</function_result>',
        originHref: window.location.href,
        isFileAttachment: false,
      };
      resultAttachmentAuthority.bind(d1, [makePngFile('shot-1.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));

      await waitFor(() => submitCount >= 1, 3000, 'Expected 1 coalesced submit for mixed text+image');
      await sleep(200);
      assert(attachedCalls.length === 1 && attachedCalls[0][0] === 'shot-1.png', `expected 1 attach call, got ${JSON.stringify(attachedCalls)}`);
      assert(insertedTexts.some(t => !t.includes('data:image/')), 'inserted text must not contain Base64');
      assert(waitCalls >= 1, 'waitForAttachmentsReady fence must be invoked before submit');
      assert(submitCount === 1, `duplicate event must not double-submit, got ${submitCount}`);

      // 2) Sanitization error blocks auto-submit
      const dErr: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '2',
        invocationId: 'inv-2',
        result: '<function_result call_id="2">bad img</function_result>',
        originHref: window.location.href,
        imageSanitizationErrors: [{ index: 0, reason: 'mime_not_allowed' }],
      };
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: dErr }));
      await sleep(300);
      assert(statusEvents.some(e => e.callId === '2' && e.status === 'blocked'), 'sanitization error must emit blocked status');
      assert(submitCount === 1, 'sanitization error must block auto-submit');

      // 3) Batch limit > 8 images blocks auto-submit
      const dLimit: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '3',
        invocationId: 'inv-3',
        result: '<function_result call_id="3">too many</function_result>',
        originHref: window.location.href,
      };
      const nineFiles = Array.from({ length: DEFAULT_MAX_BATCH_IMAGES + 1 }, (_, i) => makePngFile(`bulk-${i}.png`));
      resultAttachmentAuthority.bind(dLimit, nineFiles);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: dLimit }));
      await sleep(300);
      assert(statusEvents.some(e => e.callId === '3' && e.status === 'blocked'), 'batch > 8 images must emit blocked status');
      assert(submitCount === 1, 'batch > 8 images must block auto-submit');

      // 4) Batch bytes > 12 MiB blocks auto-submit
      const dBytes: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '4',
        invocationId: 'inv-4',
        result: '<function_result call_id="4">too big</function_result>',
        originHref: window.location.href,
      };
      resultAttachmentAuthority.bind(dBytes, [makePngFile('huge.png', MAX_BATCH_IMAGE_BYTES + 1024)]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: dBytes }));
      await sleep(300);
      assert(statusEvents.some(e => e.callId === '4' && e.status === 'blocked'), 'batch > 12 MiB must emit blocked status');

      // 5) Retryable failure in a fresh batch -> manual mcp:retry-attachments succeeds without re-running MCP tool
      automationService.cleanup();
      await automationService.initialize();
      shouldFailNextAttach = true;
      const dFail: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '5',
        invocationId: 'inv-5',
        result: '<function_result call_id="5">retry me</function_result>',
        originHref: window.location.href,
      };
      const retryFile = makePngFile('retry-1.png');
      resultAttachmentAuthority.bind(dFail, [retryFile]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: dFail }));
      await sleep(300);
      assert(statusEvents.some(e => e.callId === '5' && e.status === 'failed' && e.retryable === true), 'failure must emit retryable failed status');

      const retryDetail: any = {
        callId: '5',
        invocationId: 'inv-5',
        originHref: window.location.href,
      };
      resultAttachmentAuthority.bind(retryDetail, [retryFile]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: retryDetail }));
      await waitFor(() => statusEvents.some(e => e.callId === '5' && e.status === 'attached'), 2000, 'manual retry must emit attached status');
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  await runTest('P0-5: unresponsive or out-of-composer hidden file input falls back to drop/ACK, and multiple=true batches in one change', async () => {
    window.__setMockHost('gemini.google.com');
    window.__setMockPath('/app/p0-5-fallback');
    const page = mountGeminiComposer('capsule', { withHiddenInput: false });

    // Out-of-composer hidden input must be ignored
    const strayInput = document.createElement('input');
    strayInput.type = 'file';
    let strayChanged = 0;
    strayInput.addEventListener('change', () => { strayChanged++; });
    document.body.appendChild(strayInput);

    // Unresponsive hidden input inside composer (ignores change event -> must fall back to drop)
    const deadInput = document.createElement('input');
    deadInput.type = 'file';
    deadInput.style.display = 'none';
    page.root.appendChild(deadInput);

    let dropCount = 0;
    const origPostMessage = window.postMessage.bind(window);
    (window as any).postMessage = (data: any, targetOrigin: string, transfer?: any[]) => {
      if (data?.type === 'MCP_DROP_FILE') {
        dropCount++;
        const chip = document.createElement('div');
        chip.className = 'file-preview';
        chip.textContent = data.fileName;
        page.previews.appendChild(chip);
        setTimeout(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              data: { type: 'MCP_DROP_FILE_ACK', requestId: data.requestId, status: 'accepted' },
              origin: window.location.origin,
              source: window,
            }),
          );
        }, 10);
        return;
      }
      return origPostMessage(data, targetOrigin, transfer);
    };
    try {
      const adapter = attachMockContext(new GeminiAdapter());
      (adapter as any).injectFileDropListener = async () => true;
      const res = await adapter.attachFiles([makePngFile('fallback.png')], { baselineCount: 0 });
      assert(res.success && res.attachedCount === 1, `expected drop fallback success, got ${JSON.stringify(res)}`);
      assert(dropCount === 1, `expected 1 drop fallback when hidden input is unresponsive, got ${dropCount}`);
      assert(strayChanged === 0, 'out-of-composer file input must never be touched');

      // Now test multiple=true single-change batching
      deadInput.remove();
      const multiInput = document.createElement('input');
      multiInput.type = 'file';
      multiInput.multiple = true;
      multiInput.style.display = 'none';
      let multiChangeEvents = 0;
      multiInput.addEventListener('change', () => {
        multiChangeEvents++;
        for (const f of Array.from(multiInput.files ?? [])) {
          const chip = document.createElement('div');
          chip.className = 'file-preview';
          chip.textContent = f.name;
          page.previews.appendChild(chip);
        }
      });
      page.root.appendChild(multiInput);
      const multiRes = await adapter.attachFiles([makePngFile('m1.png'), makePngFile('m2.png')], { baselineCount: 1 });
      assert(multiRes.success && multiRes.attachedCount === 2, `expected 2 attached via multiple input, got ${JSON.stringify(multiRes)}`);
      assert(multiChangeEvents === 1, `expected single change event for multiple=true batch, got ${multiChangeEvents}`);
    } finally {
      window.postMessage = origPostMessage;
    }
  });

  await runTest('P0-1/P0-2/P0-3/P0-4: cross-call_id disambiguation, cardId dedupe, partial error preservation, timeout broadcast & automation-off guard', async () => {
    window.__setMockHost('test-auto.local');
    window.__setMockPath('/app/p0-batch');
    document.body.innerHTML = '';

    const attachedNames: string[] = [];
    let submitCount = 0;
    let waitResult = true;
    const statusEvents: any[] = [];
    const onStatus = (ev: Event) => statusEvents.push((ev as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);

    const mockPlugin: any = {
      name: 'MockP0',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => (waitResult ? attachedNames.length : 0),
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        for (const f of files) attachedNames.push(f.name);
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => waitResult,
      insertText: async () => true,
      submitForm: async () => {
        submitCount++;
        return true;
      },
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'MockP0',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.02, autoSubmitDelay: 0.15 },
    }));
    await automationService.initialize();

    try {
      // P0-1 & P0-2: two parallel call_ids with identical filename 'loss.png' and NO invocationId (using cardId)
      // Plus duplicate event for card-1 must be deduped
      const c1: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '11',
        cardId: 'card-11',
        result: '<function_result call_id="11">exp1</function_result>',
        originHref: window.location.href,
      };
      const c1Dup: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '11',
        cardId: 'card-11',
        result: '<function_result call_id="11">exp1</function_result>',
        originHref: window.location.href,
      };
      const c2: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '12',
        cardId: 'card-12',
        result: '<function_result call_id="12">exp2</function_result>',
        originHref: window.location.href,
      };
      resultAttachmentAuthority.bind(c1, [makePngFile('loss.png')]);
      resultAttachmentAuthority.bind(c1Dup, [makePngFile('loss.png')]);
      resultAttachmentAuthority.bind(c2, [makePngFile('loss.png')]);

      // Simulate timeout on waitForAttachmentsReady (P0-4)
      waitResult = false;
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: c1 }));
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: c1Dup }));
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: c2 }));

      await waitFor(
        () =>
          statusEvents.some(e => e.cardId === 'card-11' && e.error === 'attachment_upload_timeout') &&
          statusEvents.some(e => e.cardId === 'card-12' && e.error === 'attachment_upload_timeout'),
        3000,
        `Expected timeout broadcast to BOTH card-11 and card-12, got ${JSON.stringify(statusEvents)}`,
      );
      assert(
        attachedNames.length === 2 && attachedNames[0] === 'loss.png' && attachedNames[1] === 'loss-2.png',
        `Expected cross-call_id disambiguation [loss.png, loss-2.png] and cardId dedupe, got ${JSON.stringify(attachedNames)}`,
      );
      assert(submitCount === 0, 'Timed out batch must not auto-submit');

      // Retry card-11 only -> must NOT auto-submit yet because card-12 is still unresolved
      waitResult = true;
      const r1: any = { callId: '11', cardId: 'card-11', originHref: window.location.href };
      resultAttachmentAuthority.bind(r1, [makePngFile('loss.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: r1 }));
      await waitFor(() => statusEvents.some(e => e.cardId === 'card-11' && e.status === 'attached'), 2000, 'card-11 retry should attach');
      await sleep(300);
      assert(submitCount === 0, 'Retrying only 1 of 2 failed cards must NOT prematurely auto-submit');

      // Retry card-12 -> clears last failed item and resumes auto-submit!
      const r2: any = { callId: '12', cardId: 'card-12', originHref: window.location.href };
      resultAttachmentAuthority.bind(r2, [makePngFile('loss-2.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: r2 }));
      await waitFor(() => submitCount === 1, 3000, 'Retrying final failed card must resume auto-submit');

      // P0-3: Partial error in same result preserves valid image, blocks auto-submit, and blocks subsequent call_id
      const countBeforeP03 = attachedNames.length;
      const pPartial: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '13',
        cardId: 'card-13',
        result: '<function_result call_id="13">partial</function_result>',
        originHref: window.location.href,
        imageSanitizationErrors: [{ index: 1, reason: 'image_too_large' }],
      };
      resultAttachmentAuthority.bind(pPartial, [makePngFile('valid-keep.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: pPartial }));
      await waitFor(() => attachedNames.length === countBeforeP03 + 1, 2000, 'Valid image in partial-error result must still be attached');

      const pAfter: any = {
        functionName: 'webcodex.call_runtime_tool',
        callId: '14',
        cardId: 'card-14',
        result: '<function_result call_id="14">after-fail</function_result>',
        originHref: window.location.href,
      };
      resultAttachmentAuthority.bind(pAfter, [makePngFile('should-skip.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: pAfter }));
      await sleep(300);
      assert(!attachedNames.includes('should-skip.png'), 'Subsequent call_id in failed batch must skip attachFiles');
      assert(submitCount === 1, 'Partial-error batch must block auto-submit');

      // P0-4: Retry when automation autoInsert is turned off must be rejected
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsert: false },
      }));
      const rOff: any = { callId: '15', cardId: 'card-15', originHref: window.location.href };
      resultAttachmentAuthority.bind(rOff, [makePngFile('off.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: rOff }));
      await waitFor(
        () => statusEvents.some(e => e.cardId === 'card-15' && e.status === 'failed' && e.retryable === false),
        2000,
        'Retry with automation disabled must emit non-retryable failed status',
      );
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  await runTest('Round-2 P0-2 & P1-1/P1-3: real displayResult() cards disambiguate loss.png -> loss-2.png, serialize attachFiles, and real retry button clicks succeed', async () => {
    window.__setMockHost('test-auto.local');
    window.__setMockPath('/app/real-cards');
    document.body.innerHTML = '';

    const attachedNames: string[] = [];
    let hostCount = 0;
    let inFlightAttach = 0;
    let maxConcurrentAttach = 0;
    let waitResult = false;
    let lastWaitExpected = 0;
    let submitCount = 0;

    const mockPlugin: any = {
      name: 'MockRealCard',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => hostCount,
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        inFlightAttach++;
        if (inFlightAttach > maxConcurrentAttach) maxConcurrentAttach = inFlightAttach;
        await sleep(40);
        for (const f of files) {
          attachedNames.push(f.name);
          if (waitResult) hostCount++;
        }
        inFlightAttach--;
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async (opts: { expectedAddedCount: number }) => {
        lastWaitExpected = opts.expectedAddedCount;
        return waitResult;
      },
      insertText: async () => true,
      submitForm: async () => {
        submitCount++;
        return true;
      },
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'MockRealCard',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.02, autoSubmitDelay: 0.12 },
    }));
    await automationService.initialize();

    try {
      const mountCard = (blockId: string, callId: string) => {
        const block = document.createElement('div');
        block.className = 'function-block';
        block.setAttribute('data-block-id', blockId);
        const panel = document.createElement('div');
        panel.setAttribute('data-call-id', callId);
        panel.setAttribute('data-function-name', 'webcodex.call_runtime_tool');
        const loading = document.createElement('div');
        panel.appendChild(loading);
        block.appendChild(panel);
        document.body.appendChild(block);
        return { block, panel, loading };
      };

      const c1 = mountCard('blk-real-1', '101');
      const c2 = mountCard('blk-real-2', '102');
      const mcpImageResult = {
        content: [
          { type: 'text', text: 'path: loss.png' },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
        ],
      };

      // Dispatch both real displayResult() calls concurrently with NO invocationId (Gemini style)
      displayResult(c1.panel, c1.loading, true, mcpImageResult, 10, { originHref: window.location.href });
      displayResult(c2.panel, c2.loading, true, mcpImageResult, 10, { originHref: window.location.href });

      await waitFor(
        () =>
          c1.panel.querySelector('.mcp-image-attachment-retry-btn') !== null &&
          c2.panel.querySelector('.mcp-image-attachment-retry-btn') !== null,
        4000,
        'Expected real retry buttons to render on both cards after timeout',
      );

      assert(maxConcurrentAttach === 1, `attachFiles must be serialized across parallel call_ids, got maxConcurrent=${maxConcurrentAttach}`);
      assert(
        attachedNames.length === 2 && attachedNames[0] === 'loss.png' && attachedNames[1] === 'loss-2.png',
        `Expected disambiguated initial attach [loss.png, loss-2.png], got ${JSON.stringify(attachedNames)}`,
      );
      assert(submitCount === 0, 'Timed out batch must not auto-submit');

      // Click the REAL rendered retry button on card 2 (which was renamed to loss-2.png!)
      waitResult = true;
      const btn2 = c2.panel.querySelector<HTMLButtonElement>('.mcp-image-attachment-retry-btn')!;
      btn2.click();
      await waitFor(() => attachedNames.length === 3, 2500, 'Clicking real retry button on renamed card-2 must re-attach');
      assert(attachedNames[2] === 'loss-2.png', `Card-2 retry must preserve disambiguated name loss-2.png, got ${attachedNames[2]}`);
      assert(submitCount === 0, 'Retrying only card-2 must wait for card-1 before auto-submitting');

      // Click the REAL rendered retry button on card 1 -> completes batch and resumes auto-submit with cumulative count 2
      const btn1 = c1.panel.querySelector<HTMLButtonElement>('.mcp-image-attachment-retry-btn')!;
      btn1.click();
      await waitFor(() => submitCount === 1, 3000, 'Clicking final real retry button must resume auto-submit');
      assert(attachedNames[3] === 'loss.png', `Card-1 retry must use loss.png, got ${attachedNames[3]} (all=${JSON.stringify(attachedNames)}, hostCount=${hostCount})`);
      assert(lastWaitExpected === 2, `Cumulative expectedAddedCount after retrying 2 cards must be 2, got ${lastWaitExpected}`);
    } finally {
      automationService.cleanup();
    }
  });

  await runTest('Round-2 P0-1: long-text + MCP image path dispatches skipAutoInsertCheck:false and mounts image + confirmation text', async () => {
    window.__setMockHost('test-auto.local');
    window.__setMockPath('/app/long-text-img');
    document.body.innerHTML = '';

    const attachedFiles: string[] = [];
    const insertedTexts: string[] = [];
    let submitCount = 0;

    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => attachedFiles.length,
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFile: async (file: File) => {
        attachedFiles.push(file.name);
        return true;
      },
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        for (const f of files) attachedFiles.push(f.name);
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => true,
      insertText: async (t: string) => {
        insertedTexts.push(t);
        return true;
      },
      submitForm: async () => {
        submitCount++;
        return true;
      },
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'gemini',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.02, autoSubmitDelay: 0.1 },
    }));
    await automationService.initialize();

    try {
      const block = document.createElement('div');
      block.className = 'function-block';
      block.setAttribute('data-block-id', 'blk-long-1');
      const panel = document.createElement('div');
      panel.setAttribute('data-call-id', '201');
      panel.setAttribute('data-function-name', 'webcodex.call_runtime_tool');
      const loading = document.createElement('div');
      panel.appendChild(loading);
      block.appendChild(panel);
      document.body.appendChild(block);

      const longText = 'path: big-chart.png\n' + 'x'.repeat(45000);
      const longImgResult = {
        content: [
          { type: 'text', text: longText },
          { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
        ],
      };

      displayResult(panel, loading, true, longImgResult, 20, { originHref: window.location.href });
      await waitFor(() => submitCount === 1, 3500, 'Long-text + image result must NOT be dropped by skipAutoInsertCheck and must submit');
      assert(attachedFiles.includes('big-chart.png'), `MCP image big-chart.png must be mounted alongside long text file, got ${JSON.stringify(attachedFiles)}`);
      assert(insertedTexts.length === 1, `Confirmation text must be inserted EXACTLY ONCE (no duplicate from attachResultAsFile), got ${insertedTexts.length}: ${JSON.stringify(insertedTexts)}`);
    } finally {
      automationService.cleanup();
    }
  });


  // ==========================================================================
  // 12. Round-3 P1-3: Hidden input delayed >550ms (750ms) succeeds with 0 fallback duplicates
  // ==========================================================================
  await runTest('Round-3 P1-3: hidden input delayed 750ms succeeds without drop/paste fallback and input clear acts as ACK', async () => {
    window.__setMockHost('gemini.google.com'); window.__setMockPath('/app/r3'); document.body.innerHTML = '';
    const form = document.createElement('div');
    form.className = 'input-area-container';
    const editor = document.createElement('div');
    editor.className = 'ql-editor';
    editor.setAttribute('contenteditable', 'true');
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.style.display = 'none';
    form.appendChild(editor);
    form.appendChild(fileInput);
    document.body.appendChild(form);

    let hiddenTriggered = 0;
    let dropMessages = 0;
    fileInput.addEventListener('change', () => {
      hiddenTriggered++;
      // Simulate slow host taking 750ms (> old 550ms window) to render preview
      setTimeout(() => {
        const preview = document.createElement('div');
        preview.setAttribute('data-test-id', 'file-preview');
        form.appendChild(preview);
      }, 750);
    });

    const origPostMessage = window.postMessage.bind(window);
    (window as any).postMessage = (data: any, targetOrigin: string, transfer?: Transferable[]) => {
      if (data?.type === 'MCP_DROP_FILE') {
        dropMessages++;
        setTimeout(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window,
              origin: window.location.origin,
              data: { type: 'MCP_DROP_FILE_ACK', requestId: data.requestId, status: 'accepted' },
            }),
          );
        }, 10);
        return;
      }
      return origPostMessage(data, targetOrigin, transfer as any);
    };

    try {
      const adapter = attachMockContext(new GeminiAdapter()) as any;
      adapter.injectFileDropListener = async () => true;
      const res = await adapter.attachFiles([makePngFile('slow-host.png')]);
      assert(res.success, `slow hidden input should succeed, got ${res.error}`);
      assert(hiddenTriggered === 1, `expected 1 hidden input change, got ${hiddenTriggered}`);
      assert(dropMessages === 0, `slow hidden input must NOT fall back to MCP_DROP_FILE (got ${dropMessages} drops)`);
      assert(adapter.getAttachmentCount() === 1, `expected exactly 1 attachment preview, got ${adapter.getAttachmentCount()}`);
    } finally {
      (window as any).postMessage = origPostMessage;
    }
  });

  // ==========================================================================
  // 13. Round-3 P1-2: Readiness timeout partial confirmation + late host arrival retry skips duplicate attachFiles
  // ==========================================================================
  await runTest('Round-3 P1-2: readiness timeout only retries unconfirmed items and late host arrival skips duplicate attachFiles', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r3'); document.body.innerHTML = '';
    automationService.cleanup();
    const statusEvents: any[] = [];
    const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);

    let hostCount = 0;
    let readyCalls = 0;
    const attachLog: string[][] = [];
    let submitCount = 0;

    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => hostCount,
      getAttachedFileNames: () => (hostCount === 1 ? ['ok.png'] : hostCount >= 2 ? ['ok.png', 'slow.png'] : []),
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        attachLog.push(files.map(f => f.name));
        // Only first card actually increments hostCount initially; second card is slow/delayed
        if (files[0]?.name === 'ok.png') hostCount = 1;
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => {
        readyCalls++;
        // 1st readiness check times out with hostCount=1 (only ok.png landed, slow.png missing)
        return readyCalls > 1;
      },
      insertText: async () => true,
      submitForm: async () => {
        submitCount++;
        return true;
      },
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'gemini',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 },
    }));
    await automationService.initialize();

    try {
      const d1: any = { result: 'r1', callId: '301', cardId: 'card-301', originHref: window.location.href };
      const d2: any = { result: 'r2', callId: '302', cardId: 'card-302', originHref: window.location.href };
      resultAttachmentAuthority.bind(d1, [makePngFile('ok.png')]);
      resultAttachmentAuthority.bind(d2, [makePngFile('slow.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d2 }));

      await waitFor(() => statusEvents.some(e => e.error === 'attachment_upload_timeout'), 3500, 'timeout status expected');
      const timeoutEvents = statusEvents.filter(e => e.error === 'attachment_upload_timeout');
      assert(timeoutEvents.length === 1, `only unconfirmed card should get timeout event, got ${timeoutEvents.length}`);
      assert(timeoutEvents[0].callId === '302', `only card 302 (slow.png) should be marked failed, got callId=${timeoutEvents[0].callId}`);
      assert(submitCount === 0, 'auto-submit must stay blocked on timeout');

      // Simulate host finishing slow.png late BEFORE user clicks Retry
      hostCount = 2;
      const attachCallsBeforeRetry = attachLog.length;
      const retryDetail: any = { callId: '302', cardId: 'card-302', originHref: window.location.href };
      resultAttachmentAuthority.bind(retryDetail, [makePngFile('slow.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: retryDetail }));

      await waitFor(() => submitCount === 1, 3500, 'late arrival retry should resume submit once');
      assert(attachLog.length === attachCallsBeforeRetry, `late arrival retry must NOT call attachFiles again (got ${attachLog.length - attachCallsBeforeRetry} extra calls)`);
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 14. Round-3 P1-4: Turning off autoInsert during slow attachFiles aborts signal and blocks text insertion
  // ==========================================================================
  await runTest('Round-3 P1-4: turning off autoInsert during slow attachFiles aborts signal and never inserts stale text', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r3'); document.body.innerHTML = '';
    automationService.cleanup();

    let signalAborted = false;
    let insertedCount = 0;
    let resolveAttach!: () => void;
    const attachStarted = new Promise<void>(r => {
      (window as any).__markAttachStarted = r;
    });

    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => 0,
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (_files: File[], options?: { baselineCount?: number; signal?: AbortSignal }) => {
        options?.signal?.addEventListener('abort', () => {
          signalAborted = true;
        });
        (window as any).__markAttachStarted();
        await new Promise<void>(r => { resolveAttach = r; });
        return { success: !options?.signal?.aborted, baselineCount: 0, attachedCount: options?.signal?.aborted ? 0 : 1, error: options?.signal?.aborted ? 'aborted' : undefined };
      },
      waitForAttachmentsReady: async () => true,
      insertText: async () => {
        insertedCount++;
        return true;
      },
      submitForm: async () => true,
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'gemini',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 },
    }));
    await automationService.initialize();

    try {
      const d1: any = { result: 'stale text that must not land', callId: '401', cardId: 'card-401', originHref: window.location.href };
      resultAttachmentAuthority.bind(d1, [makePngFile('slow-cancel.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));

      await attachStarted;
      // User turns off autoInsert mid-upload
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoInsert: false },
      }));
      await new Promise(r => setTimeout(r, 30));
      assert(signalAborted, 'cancelActiveEffects(insert) must abort active attachFiles AbortSignal');
      resolveAttach();
      await new Promise(r => setTimeout(r, 120));
      assert(insertedCount === 0, `stale text must NOT be inserted after autoInsert turned off, got ${insertedCount}`);
    } finally {
      delete (window as any).__markAttachStarted;
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 15. Round-3 P2-1 & P2-3: Invalid failedItems mapping disables retry + Gemini cardId+callId dedupes text & image
  // ==========================================================================
  await runTest('Round-3 P2-1 & P2-3: invalid failedItems disables retry without whole-card fallback, and duplicate Gemini cardId+callId dedupes text', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r3'); document.body.innerHTML = '';
    automationService.cleanup();

    const insertedTexts: string[] = [];
    const attachedFiles: string[] = [];
    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => attachedFiles.length,
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        for (const f of files) attachedFiles.push(f.name);
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => true,
      insertText: async (t: string) => {
        insertedTexts.push(t);
        return true;
      },
      submitForm: async () => true,
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'gemini',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: false, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 },
    }));
    await automationService.initialize();

    try {
      // Part A (P2-1): Render real card with 2 images, emit invalid failedItems -> retry button must be disabled
      const block = document.createElement('div');
      block.className = 'function-block';
      block.setAttribute('data-block-id', 'blk-p2-1');
      const panel = document.createElement('div');
      panel.setAttribute('data-call-id', '501');
      panel.setAttribute('data-function-name', 'webcodex.call_runtime_tool');
      const loading = document.createElement('div');
      panel.appendChild(loading); block.appendChild(panel); document.body.appendChild(block);
      const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      displayResult(panel, loading, true, {
        content: [
          { type: 'image', mimeType: 'image/png', data: b64 },
          { type: 'image', mimeType: 'image/png', data: b64 },
        ],
      }, 10, { skipAutoDelivery: true });

      let retryDispatched = 0;
      const onRetry = () => { retryDispatched++; };
      document.addEventListener('mcp:retry-attachments', onRetry);
      try {
        document.dispatchEvent(new CustomEvent('mcp:attachment-status', {
          detail: {
            cardId: 'blk-p2-1',
            callId: '501',
            status: 'failed',
            error: 'partial_fail',
            retryable: true,
            failedItems: [{ index: 99, originalName: 'ghost.png', targetName: 'ghost.png' }],
          },
        }));
        const retryBtn = panel.querySelector<HTMLButtonElement>('.mcp-image-attachment-retry-btn');
        assert(retryBtn !== null, 'retry button should be rendered');
        assert(retryBtn!.disabled === true, 'unresolvable failedItems must disable retry button instead of retrying whole card');
        assert(retryBtn!.getAttribute('data-mapping-error') === '1', 'retry button must flag data-mapping-error=1');
        retryBtn!.click();
        assert(retryDispatched === 0, 'disabled mapping-error retry button must not dispatch retry');
      } finally {
        document.removeEventListener('mcp:retry-attachments', onRetry);
      }

      // Part B (P2-3): Duplicate Gemini completion without invocationId (same cardId + callId) dedupes BOTH text and image
      const dup1: any = { result: 'unique gemini output', callId: '502', cardId: 'blk-p2-dup', originHref: window.location.href };
      const dup2: any = { result: 'unique gemini output', callId: '502', cardId: 'blk-p2-dup', originHref: window.location.href };
      resultAttachmentAuthority.bind(dup1, [makePngFile('dup.png')]);
      resultAttachmentAuthority.bind(dup2, [makePngFile('dup.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: dup1 }));
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: dup2 }));
      await waitFor(() => insertedTexts.length >= 1, 2000, 'first completion should insert text');
      await new Promise(r => setTimeout(r, 120));
      assert(insertedTexts.length === 1, `duplicate cardId+callId must insert text only once, got ${insertedTexts.length}`);
      assert(attachedFiles.length === 1, `duplicate cardId+callId must attach image only once, got ${attachedFiles.length}`);
    } finally {
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 16. Round-3 P2-2: Gemini multi-composer drop uses unique scoped token selector and cleans up attribute
  // ==========================================================================
  await runTest('Round-3 P2-2: Gemini multi-composer drop assigns unique data-mcp-drop-target selector and cleans it up', async () => {
    window.__setMockHost('gemini.google.com'); window.__setMockPath('/app/r3'); document.body.innerHTML = '';
    // Stale/history editor appears FIRST in DOM
    const historyBox = document.createElement('div');
    historyBox.className = 'history-edit-box';
    const historyEditor = document.createElement('div');
    historyEditor.className = 'ql-editor';
    historyEditor.setAttribute('data-lexical-editor', 'true');
    historyBox.appendChild(historyEditor);
    document.body.appendChild(historyBox);

    // Active composer appears SECOND in DOM
    const form = document.createElement('form');
    form.className = 'prompt-input-container';
    const activeEditor = document.createElement('div');
    activeEditor.setAttribute('data-test-id', 'prompt-input');
    activeEditor.setAttribute('data-lexical-editor', 'true');
    activeEditor.setAttribute('contenteditable', 'true');
    form.appendChild(activeEditor);
    document.body.appendChild(form);

    let observedSelector = '';
    let matchedElement: Element | null = null;
    const origPostMessage = window.postMessage.bind(window);
    (window as any).postMessage = (data: any, targetOrigin: string, transfer?: Transferable[]) => {
      if (data?.type === 'MCP_DROP_FILE') {
        observedSelector = String(data.dropSelector || '');
        matchedElement = observedSelector ? document.querySelector(observedSelector) : null;
        setTimeout(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window,
              origin: window.location.origin,
              data: { type: 'MCP_DROP_FILE_ACK', requestId: data.requestId, status: 'accepted' },
            }),
          );
        }, 10);
        return;
      }
      return origPostMessage(data, targetOrigin, transfer as any);
    };

    try {
      const adapter = attachMockContext(new GeminiAdapter()) as any;
      adapter.injectFileDropListener = async () => true;
      const res = await adapter.attachFiles([makePngFile('scoped.png')]);
      assert(res.success, `scoped drop should succeed, got ${res.error}`);
      assert(observedSelector.startsWith('[data-mcp-drop-target="mcp-dz-'), `expected unique data-mcp-drop-target selector, got ${observedSelector}`);
      assert(matchedElement === activeEditor, 'drop selector must resolve strictly to activeEditor, never historyEditor');
      assert(!activeEditor.hasAttribute('data-mcp-drop-target'), 'temporary data-mcp-drop-target attribute must be cleaned up after ACK');
    } finally {
      (window as any).postMessage = origPostMessage;
    }
  });


  // ==========================================================================
  // 17. Round-3 Nit #5: Hidden input clear (files.length === 0) acts as immediate ACK without preview node
  // ==========================================================================
  await runTest('Round-3 Nit #5: host clearing fileInput.files acts as deterministic ACK without drop fallback', async () => {
    window.__setMockHost('gemini.google.com'); window.__setMockPath('/app/r3-clear-ack'); document.body.innerHTML = '';
    const form = document.createElement('div');
    form.className = 'input-area-container';
    const editor = document.createElement('div');
    editor.className = 'ql-editor';
    editor.setAttribute('contenteditable', 'true');
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.style.display = 'none';
    form.appendChild(editor);
    form.appendChild(fileInput);
    document.body.appendChild(form);

    let dropMessages = 0;
    fileInput.addEventListener('change', () => {
      // Host consumes file and resets input without immediately rendering preview DOM
      fileInput.files = new DataTransfer().files;
    });

    const origPostMessage = window.postMessage.bind(window);
    (window as any).postMessage = (data: any, targetOrigin: string, transfer?: Transferable[]) => {
      if (data?.type === 'MCP_DROP_FILE') { dropMessages++; return; }
      return origPostMessage(data, targetOrigin, transfer as any);
    };

    try {
      const adapter = attachMockContext(new GeminiAdapter()) as any;
      adapter.injectFileDropListener = async () => true;
      const t0 = Date.now();
      const res = await adapter.attachFiles([makePngFile('clear-ack.png')]);
      const elapsed = Date.now() - t0;
      assert(res.success, `input-clear ACK should succeed, got ${res.error}`);
      assert(dropMessages === 0, `input-clear ACK must not trigger drop fallback, got ${dropMessages}`);
      assert(elapsed < 800, `input-clear ACK should resolve quickly (<800ms), took ${elapsed}ms`);
    } finally {
      (window as any).postMessage = origPostMessage;
    }
  });

  // ==========================================================================
  // 18. Round-3 Issue #1: Second readiness timeout after retry stays retryable and recovers on 2nd retry
  // ==========================================================================
  await runTest('Round-3 Issue #1: second readiness timeout after retry stays retryable and succeeds on second retry', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r3-second-timeout'); document.body.innerHTML = '';
    automationService.cleanup();
    const statusEvents: any[] = [];
    const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);

    let readyCalls = 0;
    let hostCount = 0;
    let submitCount = 0;
    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => hostCount,
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        // Only land in host on the 3rd overall attach attempt (2nd retry)
        if (readyCalls >= 2) hostCount += files.length;
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => {
        readyCalls++;
        // Fail readiness on attempt 1 AND attempt 2 (after 1st retry), succeed on attempt 3
        return readyCalls >= 3;
      },
      insertText: async () => true,
      submitForm: async () => { submitCount++; return true; },
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'gemini',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 },
    }));
    await automationService.initialize();

    try {
      const d1: any = { result: 'r1', callId: '601', cardId: 'card-601', originHref: window.location.href };
      resultAttachmentAuthority.bind(d1, [makePngFile('flaky.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));

      await waitFor(() => statusEvents.filter(e => e.error === 'attachment_upload_timeout').length === 1, 3500, '1st timeout expected');
      assert(statusEvents.filter(e => e.error === 'attachment_upload_timeout')[0].retryable === true, '1st timeout must be retryable');

      // 1st retry -> waitForAttachmentsReady times out a SECOND time
      const r1: any = { callId: '601', cardId: 'card-601', originHref: window.location.href };
      resultAttachmentAuthority.bind(r1, [makePngFile('flaky.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: r1 }));

      await waitFor(() => statusEvents.filter(e => e.error === 'attachment_upload_timeout').length === 2, 3500, '2nd timeout expected');
      const secondTimeout = statusEvents.filter(e => e.error === 'attachment_upload_timeout')[1];
      assert(secondTimeout.retryable === true, '2nd readiness timeout must STILL be retryable (not stuck at attached)');
      assert(submitCount === 0, 'must not submit after 2nd timeout');

      // 2nd retry -> succeeds and submits once
      const r2: any = { callId: '601', cardId: 'card-601', originHref: window.location.href };
      resultAttachmentAuthority.bind(r2, [makePngFile('flaky.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: r2 }));
      await waitFor(() => submitCount === 1, 3500, '2nd retry should succeed and submit once');
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 19. Round-3 Issue #3: Turning off autoSubmit (keeping autoInsert ON) does not abort in-flight image/text insert
  // ==========================================================================
  await runTest('Round-3 Issue #3: turning off autoSubmit during slow attachFiles keeps image attach and text insert alive', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r3-submit-off'); document.body.innerHTML = '';
    automationService.cleanup();
    let signalAborted = false;
    let insertedCount = 0;
    let submitCount = 0;
    let resolveAttach!: () => void;
    const attachStarted = new Promise<void>(r => { (window as any).__r3Started = r; });

    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => 0,
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (_files: File[], options?: { signal?: AbortSignal }) => {
        options?.signal?.addEventListener('abort', () => { signalAborted = true; });
        (window as any).__r3Started();
        await new Promise<void>(r => { resolveAttach = r; });
        return { success: !options?.signal?.aborted, baselineCount: 0, attachedCount: 1 };
      },
      waitForAttachmentsReady: async () => true,
      insertText: async () => { insertedCount++; return true; },
      submitForm: async () => { submitCount++; return true; },
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'gemini',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 },
    }));
    await automationService.initialize();

    try {
      const d1: any = { result: 'keep this text', callId: '701', cardId: 'card-701', originHref: window.location.href };
      resultAttachmentAuthority.bind(d1, [makePngFile('keep.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));

      await attachStarted;
      // Turn off ONLY autoSubmit (autoInsert stays true)
      useUIStore.setState(state => ({
        ...state,
        preferences: { ...state.preferences, autoSubmit: false },
      }));
      await sleep(30);
      assert(!signalAborted, 'turning off autoSubmit must NOT abort active autoInsert attachFiles signal');
      resolveAttach();
      await waitFor(() => insertedCount === 1, 2000, 'result text must still be inserted when only autoSubmit is turned off');
      await sleep(200);
      assert(submitCount === 0, 'autoSubmit off must prevent submission');
    } finally {
      delete (window as any).__r3Started;
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 20. Round-3 Issue #4: Pre-existing loading spinner does not cause 2nd image to be falsely skipped
  // ==========================================================================
  await runTest('Round-3 Issue #4: pre-existing loading spinner does not skip 2nd image in multiple=false or fallback path', async () => {
    window.__setMockHost('gemini.google.com'); window.__setMockPath('/app/r3-spinner'); document.body.innerHTML = '';
    const form = document.createElement('div');
    form.className = 'input-area-container';
    const editor = document.createElement('div');
    editor.className = 'ql-editor';
    editor.setAttribute('contenteditable', 'true');
    const spinner = document.createElement('div');
    spinner.className = 'loading-spinner';
    spinner.setAttribute('role', 'progressbar');
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.multiple = false;
    fileInput.style.display = 'none';
    form.appendChild(editor);
    form.appendChild(spinner);
    form.appendChild(fileInput);
    document.body.appendChild(form);

    // Hidden input accepts ONLY the 1st file (adds preview), ignores the 2nd file
    let changeCalls = 0;
    fileInput.addEventListener('change', () => {
      changeCalls++;
      if (changeCalls === 1) {
        const preview = document.createElement('div');
        preview.setAttribute('data-test-id', 'file-preview');
        form.appendChild(preview);
      }
    });

    const droppedNames: string[] = [];
    const origPostMessage = window.postMessage.bind(window);
    (window as any).postMessage = (data: any, targetOrigin: string, transfer?: Transferable[]) => {
      if (data?.type === 'MCP_DROP_FILE') {
        droppedNames.push(data.fileName);
        setTimeout(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window,
              origin: window.location.origin,
              data: { type: 'MCP_DROP_FILE_ACK', requestId: data.requestId, status: 'accepted' },
            }),
          );
        }, 10);
        return;
      }
      return origPostMessage(data, targetOrigin, transfer as any);
    };

    try {
      const adapter = attachMockContext(new GeminiAdapter()) as any;
      adapter.injectFileDropListener = async () => true;
      const res = await adapter.attachFiles([makePngFile('img1.png'), makePngFile('img2.png')]);
      assert(res.success, `multi-file attach with pre-existing spinner should succeed, got ${res.error}`);
      assert(droppedNames.length === 1 && droppedNames[0] === 'img2.png', `2nd file must NOT be skipped by pre-existing spinner; expected drop fallback for img2.png, got ${JSON.stringify(droppedNames)}`);
    } finally {
      (window as any).postMessage = origPostMessage;
    }
  });


  // ==========================================================================
  // 21. Round-4 P1-2: Attachments mounted but composer/Send unready retries readiness without permanent failure
  // ==========================================================================
  await runTest('Round-4 P1-2: attachments mounted but Send/spinner unready retries readiness check and submits once', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r4-send-retry'); document.body.innerHTML = '';
    automationService.cleanup();
    const statusEvents: any[] = [];
    const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);

    let hostCount = 0;
    let readyCalls = 0;
    let submitCount = 0;
    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => hostCount,
      getAttachedFileNames: () => (hostCount > 0 ? ['mounted.png'] : []),
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        hostCount += files.length;
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => {
        readyCalls++;
        // 1st call times out even though hostCount === 1 (spinner/Send still settling); 2nd call succeeds
        return readyCalls >= 2;
      },
      insertText: async () => true,
      submitForm: async () => { submitCount++; return true; },
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'gemini',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 },
    }));
    await automationService.initialize();

    try {
      const d1: any = { result: 'mounted ok', callId: '801', cardId: 'card-801', originHref: window.location.href };
      resultAttachmentAuthority.bind(d1, [makePngFile('mounted.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));

      await waitFor(() => submitCount === 1, 4500, 'bounded readiness retry should auto-submit once Send settles');
      assert(readyCalls === 2, `expected 2 waitForAttachmentsReady calls, got ${readyCalls}`);
      assert(!statusEvents.some(e => e.status === 'failed' && e.retryable === false), 'must NOT emit permanent non-retryable failure when attachments are already mounted');
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 22. Round-4 P1-3: Out-of-order completion confirms exact file by host preview name (no Map-order guessing)
  // ==========================================================================
  await runTest('Round-4 P1-3: out-of-order completion confirms b.png by name and keeps a.png retryable without Map-order guessing', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r4-out-of-order'); document.body.innerHTML = '';
    automationService.cleanup();
    const statusEvents: any[] = [];
    const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);

    let hostNames: string[] = [];
    let submitCount = 0;
    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => hostNames.length,
      getAttachedFileNames: () => [...hostNames],
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        // Out-of-order: b.png lands in host DOM first; a.png has NOT landed yet
        if (files[0]?.name === 'b.png') hostNames.push('b.png');
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => false,
      insertText: async () => true,
      submitForm: async () => { submitCount++; return true; },
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'gemini',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 },
    }));
    await automationService.initialize();

    try {
      const da: any = { result: 'ra', callId: '901', cardId: 'card-901', originHref: window.location.href };
      const db: any = { result: 'rb', callId: '902', cardId: 'card-902', originHref: window.location.href };
      resultAttachmentAuthority.bind(da, [makePngFile('a.png')]);
      resultAttachmentAuthority.bind(db, [makePngFile('b.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: da }));
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: db }));

      await waitFor(() => statusEvents.some(e => e.error === 'attachment_upload_timeout'), 3500, 'timeout status expected');
      const timeouts = statusEvents.filter(e => e.error === 'attachment_upload_timeout');
      assert(timeouts.length === 1, `only a.png should be marked unconfirmed, got ${timeouts.length}: ${JSON.stringify(timeouts)}`);
      assert(timeouts[0].callId === '901', `expected card 901 (a.png) to be retryable while 902 (b.png) is confirmed, got callId=${timeouts[0].callId}`);
      assert(timeouts[0].failedNames?.includes('a.png'), `expected failedNames to include a.png, got ${JSON.stringify(timeouts[0].failedNames)}`);
      assert(submitCount === 0, 'must not auto-submit missing-image batch');
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 23. Round-5 P1-2: Pre-existing / substring names must NOT skip mount; only post-call newly added name suppresses duplicate drop
  // ==========================================================================
  await runTest('Round-5 P1-2: pre-existing or substring preview names still mount, while post-call newly added preview suppresses duplicate drop', async () => {
    window.__setMockHost('gemini.google.com'); window.__setMockPath('/app/r5-name-baseline'); document.body.innerHTML = '';
    const form = document.createElement('div');
    form.className = 'input-area-container';
    const editor = document.createElement('div');
    editor.className = 'ql-editor';
    editor.setAttribute('contenteditable', 'true');
    // Pre-existing preview with nested blob img (tests DOM dedupe) + substring-colliding extra.png
    const pre1 = document.createElement('div');
    pre1.className = 'file-preview';
    pre1.setAttribute('title', 'already-there.png');
    const nestedImg = document.createElement('img');
    nestedImg.src = 'blob:https://gemini.google.com/pre-1';
    nestedImg.alt = 'already-there.png';
    pre1.appendChild(nestedImg);
    const pre2 = document.createElement('div');
    pre2.className = 'file-preview';
    pre2.setAttribute('title', 'extra.png');
    form.appendChild(editor);
    form.appendChild(pre1);
    form.appendChild(pre2);
    document.body.appendChild(form);

    const droppedNames: string[] = [];
    const origPostMessage = window.postMessage.bind(window);
    (window as any).postMessage = (data: any, targetOrigin: string, transfer?: Transferable[]) => {
      if (data?.type === 'MCP_DROP_FILE') {
        droppedNames.push(data.fileName);
        setTimeout(() => {
          window.dispatchEvent(
            new MessageEvent('message', {
              source: window,
              origin: window.location.origin,
              data: { type: 'MCP_DROP_FILE_ACK', requestId: data.requestId, status: 'accepted' },
            }),
          );
        }, 10);
        return;
      }
      return origPostMessage(data, targetOrigin, transfer as any);
    };

    try {
      const adapter = attachMockContext(new GeminiAdapter()) as any;
      adapter.injectFileDropListener = async () => true;

      // DOM dedupe check: pre1 (with nested blob img) + pre2 must yield exactly 2 names, not 3
      const namesBefore = adapter.getAttachedFileNames();
      assert(namesBefore.length === 2, `nested img inside .file-preview must be deduped to 2 names, got ${JSON.stringify(namesBefore)}`);

      // (a) Pre-existing already-there.png and substring-colliding extra.png (for a.png) MUST NOT skip drop mounting
      const res1 = await adapter.attachFiles([makePngFile('already-there.png'), makePngFile('a.png')]);
      assert(res1.success, `attachFiles with pre-existing/substring names should succeed, got ${res1.error}`);
      assert(
        droppedNames.length === 2 && droppedNames[0] === 'already-there.png' && droppedNames[1] === 'a.png',
        `pre-existing/substring names must NOT skip mounting; expected [already-there.png, a.png], got ${JSON.stringify(droppedNames)}`,
      );

      // (b) Post-call newly added preview (simulating late hidden-input landing right before fallback) MUST suppress duplicate drop
      droppedNames.length = 0;
      const origTryHidden = adapter.tryAttachViaHiddenFileInput.bind(adapter);
      adapter.tryAttachViaHiddenFileInput = async () => {
        // Simulate hidden input finishing late and adding a NEW preview for already-there.png
        const latePreview = document.createElement('div');
        latePreview.className = 'file-preview';
        latePreview.setAttribute('title', 'already-there.png');
        form.appendChild(latePreview);
        return 0;
      };
      try {
        const res2 = await adapter.attachFiles([makePngFile('already-there.png')]);
        assert(res2.success, `late post-call preview dedupe should succeed, got ${res2.error}`);
        assert(droppedNames.length === 0, `post-call newly added preview must suppress duplicate MCP_DROP_FILE, got ${JSON.stringify(droppedNames)}`);
      } finally {
        adapter.tryAttachViaHiddenFileInput = origTryHidden;
      }
    } finally {
      (window as any).postMessage = origPostMessage;
    }
  });

  // ==========================================================================
  // 24. Round-5 P1-1: canInferSingleUnambiguous subtracts attachedTotal so unlanded 2nd item stays retryable
  // ==========================================================================
  await runTest('Round-5 P1-1: when 1 item is already attached and hostCount=1 with empty names, remaining pending item stays retryable', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r5-attached-total'); document.body.innerHTML = '';
    automationService.cleanup();
    const statusEvents: any[] = [];
    const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);

    let hostCount = 0;
    let exposeNames = true;
    let submitCount = 0;
    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => hostCount,
      getAttachedFileNames: () => (exposeNames && hostCount >= 1 ? ['a.png'] : []),
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        // Only a.png actually lands (hostCount=1); b.png never lands
        if (files[0]?.name === 'a.png') hostCount = 1;
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => false,
      insertText: async () => true,
      submitForm: async () => { submitCount++; return true; },
    };

    useAdapterStore.setState(state => ({
      ...state,
      activeAdapterName: 'gemini',
      lastAdapterError: null,
      getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }),
    }) as any);
    useUIStore.setState(state => ({
      ...state,
      preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 },
    }));
    await automationService.initialize();

    try {
      const da: any = { result: 'ra', callId: '951', cardId: 'card-951', originHref: window.location.href };
      const db: any = { result: 'rb', callId: '952', cardId: 'card-952', originHref: window.location.href };
      resultAttachmentAuthority.bind(da, [makePngFile('a.png')]);
      resultAttachmentAuthority.bind(db, [makePngFile('b.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: da }));
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: db }));

      // 1st timeout: a.png confirmed by name -> status='attached'; b.png -> status='failed' (retryable)
      await waitFor(() => statusEvents.filter(e => e.error === 'attachment_upload_timeout').length === 1, 3500, '1st timeout for b.png expected');
      assert(statusEvents.filter(e => e.error === 'attachment_upload_timeout')[0].callId === '952', '1st timeout must target b.png (952)');

      // Now hide host names (anonymous thumbnails) and retry b.png, which still does NOT land (hostCount stays 1 = baseline 0 + attachedTotal 1)
      exposeNames = false;
      const rb: any = { callId: '952', cardId: 'card-952', originHref: window.location.href };
      resultAttachmentAuthority.bind(rb, [makePngFile('b.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: rb }));

      // 2nd timeout: pendingTotal === 1, attachedTotal === 1, hostCount === 1 -> 1 > 0 + 1 is FALSE -> b.png MUST remain failed & retryable
      await waitFor(() => statusEvents.filter(e => e.error === 'attachment_upload_timeout').length === 2, 3500, '2nd timeout must still mark b.png retryable');
      const secondTimeout = statusEvents.filter(e => e.error === 'attachment_upload_timeout')[1];
      assert(secondTimeout.callId === '952' && secondTimeout.retryable === true, `b.png must stay failed & retryable on 2nd timeout, got ${JSON.stringify(secondTimeout)}`);
      assert(submitCount === 0, 'must not auto-submit when b.png is still missing');
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  // 25. Round-6 Case A: Manual user submission boundary clears old batch across Gemini & AI Studio
  for (const hostCfg of [
    { name: 'gemini', host: 'gemini.google.com', path: '/app/r6-case-a-gem', boundaryHost: 'gemini' as const },
    { name: 'aistudio', host: 'test-auto.local', path: '/prompts/new_chat', boundaryHost: 'aistudio' as const },
  ]) {
    await runTest(`Round-6 Case A (${hostCfg.name}): manual user submission boundary isolates next batch from old failure/retry/rename state`, async () => {
      window.__setMockHost(hostCfg.host); window.__setMockPath(hostCfg.path); document.body.innerHTML = '';
      automationService.cleanup();
      const statusEvents: any[] = [];
      const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
      document.addEventListener('mcp:attachment-status', onStatus);
      const seenNames: string[] = [];
      let shouldSucceed = false;
      let submitCount = 0;
      const mockPlugin: any = {
        name: hostCfg.name === 'gemini' ? 'gemini' : 'aistudio',
        hostnames: [hostCfg.host],
        capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
        getAttachmentCount: () => 0,
        getAttachedFileNames: () => [],
        getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
        attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
          seenNames.push(...files.map(f => f.name));
          return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
        },
        waitForAttachmentsReady: async () => shouldSucceed,
        insertText: async () => true,
        submitForm: async () => { submitCount++; return true; },
      };
      useAdapterStore.setState(state => ({ ...state, activeAdapterName: mockPlugin.name, lastAdapterError: null, getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }) }) as any);
      useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 } }));
      await automationService.initialize();
      try {
        const d1: any = { result: 'r1', callId: '1001', cardId: 'card-1001', originHref: window.location.href };
        resultAttachmentAuthority.bind(d1, [makePngFile('loss.png')]);
        document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));
        await waitFor(() => statusEvents.filter(e => e.error === 'attachment_upload_timeout').length === 1, 3500, 'old batch timeout');
        const boundaryEvents: any[] = [];
        const onBoundary = (e: Event) => boundaryEvents.push((e as CustomEvent).detail);
        document.addEventListener('mcp:user-submission-boundary', onBoundary);
        try {
          if (hostCfg.name === 'gemini') {
            notifyGeminiSubmission(null, 'user');
          } else {
            window.__setMockHost('aistudio.google.com');
            const footer = document.createElement('footer');
            const promptBox = document.createElement('ms-prompt-box');
            const ta = document.createElement('textarea');
            ta.className = 'cdk-textarea-autosize textarea';
            ta.setAttribute('aria-label', 'Enter a prompt');
            ta.value = 'tool-result-payload';
            const msRun = document.createElement('ms-run-button');
            msRun.className = 'composer-send-button';
            const runBtn = document.createElement('button');
            runBtn.type = 'submit';
            runBtn.className = 'mat-mdc-tooltip-trigger ctrl-enter-submits ms-button-primary';
            runBtn.setAttribute('aria-label', 'Run');
            runBtn.textContent = 'Run';
            msRun.appendChild(runBtn);
            promptBox.append(ta, msRun);
            footer.appendChild(promptBox);
            document.body.appendChild(footer);
            const aiAdapter = attachMockContext(new AIStudioAdapter());
            const toolOk = await aiAdapter.submitForm({ submissionKind: 'tool-result' });
            assert(toolOk, 'AIStudioAdapter.submitForm(tool-result) should succeed');
            assert(boundaryEvents.length === 0, `tool-result submitForm must NOT emit user boundary, got ${JSON.stringify(boundaryEvents)}`);
            ta.value = 'manual user follow-up';
            const userOk = await aiAdapter.submitForm({ submissionKind: 'user' });
            assert(userOk, 'AIStudioAdapter.submitForm(user) should succeed');
            footer.remove();
            window.__setMockHost('test-auto.local');
          }
        } finally {
          document.removeEventListener('mcp:user-submission-boundary', onBoundary);
        }
        assert(boundaryEvents.some(e => e.host === hostCfg.boundaryHost && e.kind === 'user'), `expected real turn-gate user boundary event for ${hostCfg.name}, got ${JSON.stringify(boundaryEvents)}`);
        shouldSucceed = true;
        const d2: any = { result: 'r2', callId: '1002', cardId: 'card-1002', originHref: window.location.href };
        resultAttachmentAuthority.bind(d2, [makePngFile('loss.png')]);
        document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d2 }));
        await waitFor(() => submitCount === 1, 3500, 'new batch should auto-submit cleanly');
        assert(seenNames[0] === 'loss.png' && seenNames[1] === 'loss.png', `expected fresh loss.png after manual boundary, got ${JSON.stringify(seenNames)}`);
      } finally {
        document.removeEventListener('mcp:attachment-status', onStatus);
        automationService.cleanup();
      }
    });
  }

  // 26. Round-6 Case B: autoSubmit off keeps in-flight attach alive; manual boundary aborts stale callback
  await runTest('Round-6 Case B: manual boundary closes batch so stale async attach cannot pollute next batch', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r6-case-b'); document.body.innerHTML = '';
    automationService.cleanup();
    let staleAborted = false;
    let resolveFirst!: () => void;
    let attachCall = 0;
    let submitCount = 0;
    const mockPlugin: any = {
      name: 'gemini', hostnames: ['test-auto.local'], capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => 0, getAttachedFileNames: () => [], getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number; signal?: AbortSignal }) => {
        attachCall++;
        if (attachCall === 1) {
          options?.signal?.addEventListener('abort', () => { staleAborted = true; });
          await new Promise<void>(r => { resolveFirst = r; });
          return { success: false, baselineCount: 0, attachedCount: 0, error: 'stale_fail' };
        }
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => true, insertText: async () => true, submitForm: async () => { submitCount++; return true; },
    };
    useAdapterStore.setState(state => ({ ...state, activeAdapterName: 'gemini', lastAdapterError: null, getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }) }) as any);
    useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 } }));
    await automationService.initialize();
    const statusEvents: any[] = [];
    const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);
    try {
      const d1: any = { result: 'r1', callId: '1011', cardId: 'card-1011', originHref: window.location.href };
      resultAttachmentAuthority.bind(d1, [makePngFile('slow.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));
      await waitFor(() => attachCall === 1, 2000, 'first attach started');
      useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoSubmit: false } }));
      await new Promise(r => setTimeout(r, 40));
      assert(!staleAborted, 'autoSubmit off must NOT abort in-flight image attach');
      document.dispatchEvent(new CustomEvent('mcp:user-submission-boundary', { detail: { host: 'gemini', kind: 'user', sessionId: 1, href: window.location.href } }));
      assert(staleAborted, 'manual submission boundary must abort old in-flight attach');
      resolveFirst();
      await new Promise(r => setTimeout(r, 50));
      assert(!statusEvents.some(e => e.error === 'stale_fail'), 'stale callback must not emit failure onto closed batch');
      useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoSubmit: true } }));
      const d2: any = { result: 'r2', callId: '1012', cardId: 'card-1012', originHref: window.location.href };
      resultAttachmentAuthority.bind(d2, [makePngFile('fresh.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d2 }));
      await waitFor(() => submitCount === 1, 3500, 'fresh batch submits once');
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 27. Round-6 Case C: Partial success + repeated retry keeps expectedAddedCount & single submit
  // ==========================================================================
  await runTest('Round-6 Case C: partial attach success + repeated retry preserves expectedAddedCount and submits once', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r6-case-c'); document.body.innerHTML = '';
    automationService.cleanup();
    const statusEvents: any[] = [];
    const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);
    const observedExpected: number[] = [];
    let retryCount = 0;
    let submitCount = 0;
    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => (retryCount >= 2 ? 2 : 1),
      getAttachedFileNames: () => [],
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        if (files.length === 2) {
          return { success: false, baselineCount: options?.baselineCount ?? 0, attachedCount: 1, error: 'second_failed' };
        }
        retryCount++;
        if (retryCount === 1) {
          return { success: false, baselineCount: 1, attachedCount: 0, error: 'retry1_failed' };
        }
        return { success: true, baselineCount: 1, attachedCount: 1 };
      },
      waitForAttachmentsReady: async (opts: { expectedAddedCount: number }) => {
        observedExpected.push(opts.expectedAddedCount);
        return true;
      },
      insertText: async () => true,
      submitForm: async () => { submitCount++; return true; },
    };
    useAdapterStore.setState(state => ({ ...state, activeAdapterName: 'gemini', lastAdapterError: null, getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }) }) as any);
    useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 } }));
    await automationService.initialize();
    try {
      const d1: any = { result: 'r1', callId: '1021', cardId: 'card-1021', originHref: window.location.href };
      resultAttachmentAuthority.bind(d1, [makePngFile('p1.png'), makePngFile('p2.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));
      await waitFor(() => statusEvents.some(e => e.error === 'second_failed'), 3500, 'initial partial failure');

      const r1: any = { callId: '1021', cardId: 'card-1021', originHref: window.location.href };
      resultAttachmentAuthority.bind(r1, [makePngFile('p2.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: r1 }));
      await waitFor(() => statusEvents.some(e => e.error === 'retry1_failed'), 3500, 'first retry failure');

      const r2: any = { callId: '1021', cardId: 'card-1021', originHref: window.location.href };
      resultAttachmentAuthority.bind(r2, [makePngFile('p2.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: r2 }));
      await waitFor(() => submitCount === 1, 3500, 'second retry succeeds and submits once');
      assert(observedExpected.length === 1 && observedExpected[0] === 2, `expectedAddedCount must be 2 (no inflation on retry), got ${JSON.stringify(observedExpected)}`);
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 28. Round-6 Case D: Named manual image & anonymous host reconciliation boundaries
  // ==========================================================================
  await runTest('Round-6 Case D: unrelated manual named image never auto-submits or skips retry; anonymous retry never skips; anonymous pending timeout only retries readiness', async () => {
    window.__setMockHost('test-auto.local'); window.__setMockPath('/app/r6-case-d'); document.body.innerHTML = '';
    automationService.cleanup();
    const statusEvents: any[] = [];
    const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);
    let hostCount = 1;
    let hostNames: string[] = ['manual.jpg'];
    let readyCalls = 0;
    let attachCalls = 0;
    let submitCount = 0;
    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['test-auto.local'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => hostCount,
      getAttachedFileNames: () => hostNames,
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        attachCalls++;
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => {
        readyCalls++;
        return false;
      },
      insertText: async () => true,
      submitForm: async () => { submitCount++; return true; },
    };
    useAdapterStore.setState(state => ({ ...state, activeAdapterName: 'gemini', lastAdapterError: null, getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }) }) as any);
    useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 } }));
    await automationService.initialize();
    try {
      // 1) Named host has manual.jpg, target.png missing -> must fail & NOT skip retry
      const d1: any = { result: 'r1', callId: '1031', cardId: 'card-1031', originHref: window.location.href };
      resultAttachmentAuthority.bind(d1, [makePngFile('target.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));
      await waitFor(() => statusEvents.filter(e => e.error === 'attachment_upload_timeout').length === 1, 3500, 'named mismatch timeout');
      assert(submitCount === 0, 'unrelated manual.jpg must not trigger auto-submit');

      // 2) Anonymous retry with hostCount >= expected MUST still invoke attachFiles
      hostNames = [];
      hostCount = 2;
      const beforeRetryAttach = attachCalls;
      const r1: any = { callId: '1031', cardId: 'card-1031', originHref: window.location.href };
      resultAttachmentAuthority.bind(r1, [makePngFile('target.png')]);
      document.dispatchEvent(new CustomEvent('mcp:retry-attachments', { detail: r1 }));
      await waitFor(() => attachCalls === beforeRetryAttach + 1, 3500, 'anonymous retry must call attachFiles instead of skipping by count');
      assert(submitCount === 0, 'still must not submit while readiness returns false');

      // 3) Fresh anonymous pending batch with hostCount matching expected: readiness timeout retries bounded times (no direct submit)
      document.dispatchEvent(new CustomEvent('mcp:user-submission-boundary', { detail: { host: 'gemini', kind: 'user', sessionId: 1, href: window.location.href } }));
      readyCalls = 0;
      hostNames = [];
      hostCount = 0;
      const origAttach = mockPlugin.attachFiles;
      mockPlugin.attachFiles = async (files: File[], options?: { baselineCount?: number }) => {
        hostCount += files.length;
        return origAttach(files, options);
      };
      const d2: any = { result: 'r2', callId: '1032', cardId: 'card-1032', originHref: window.location.href };
      resultAttachmentAuthority.bind(d2, [makePngFile('anon.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d2 }));
      await waitFor(() => readyCalls >= 3, 8000, 'anonymous pending should perform bounded waitForAttachmentsReady retries');
      assert(submitCount === 0, 'anonymous pending count must never bypass waitForAttachmentsReady to submit');
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 29. Round-7: autoSubmit=false cross-conversation navigation closes imageBatch independently
  // ==========================================================================
  await runTest('Round-7: autoSubmit=false cross-conversation navigation closes imageBatch independently without polluting next conversation', async () => {
    window.__setMockHost('gemini.google.com');
    window.__setMockPath('/app/r7-conv-a');
    document.body.innerHTML = '';
    automationService.cleanup();
    const statusEvents: any[] = [];
    const onStatus = (e: Event) => statusEvents.push((e as CustomEvent).detail);
    document.addEventListener('mcp:attachment-status', onStatus);
    const seenNames: string[] = [];
    let failAttach = true;
    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['gemini.google.com'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => 0,
      getAttachedFileNames: () => [],
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        seenNames.push(...files.map(f => f.name));
        if (failAttach) {
          return { success: false, baselineCount: options?.baselineCount ?? 0, attachedCount: 0, error: 'conv_a_fail' };
        }
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => true,
      insertText: async () => true,
      submitForm: async () => true,
    };
    useAdapterStore.setState(state => ({ ...state, activeAdapterName: 'gemini', lastAdapterError: null, getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }) }) as any);
    useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoInsert: true, autoSubmit: false, autoInsertDelay: 0.01, autoSubmitDelay: 0.05 } }));
    await automationService.initialize();
    try {
      // Conversation A: autoSubmit=false, image fails -> imageBatch binds conv A scope and marks failed
      const dA: any = { result: 'rA', callId: '1101', cardId: 'card-1101', originHref: window.location.href };
      resultAttachmentAuthority.bind(dA, [makePngFile('loss.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: dA }));
      await waitFor(() => statusEvents.some(e => e.cardId === 'card-1101' && e.status === 'failed'), 3500, 'conv A failure event');

      // Navigate to Conversation B without ever enabling autoSubmit
      failAttach = false;
      window.__setMockPath('/app/r7-conv-b');
      const dB: any = { result: 'rB', callId: '1102', cardId: 'card-1102', originHref: window.location.href };
      resultAttachmentAuthority.bind(dB, [makePngFile('loss.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: dB }));
      await waitFor(() => seenNames.length === 2, 3500, 'conv B should attach without prior-failure block');
      assert(seenNames[0] === 'loss.png' && seenNames[1] === 'loss.png', `expected fresh loss.png in conv B, got ${JSON.stringify(seenNames)}`);
      assert(!statusEvents.some(e => e.cardId === 'card-1102' && e.error === 'prior_batch_attachment_failed'), `conv B must not be blocked by conv A failure: ${JSON.stringify(statusEvents)}`);
    } finally {
      document.removeEventListener('mcp:attachment-status', onStatus);
      automationService.cleanup();
    }
  });

  // ==========================================================================
  // 31. Round-8: User submission boundary clears pending coalesced submit timer and composer snapshot
  // ==========================================================================
  await runTest('Round-8: user submission boundary cancels pending coalesced submit timer and clears stale composer snapshot on same URL/session', async () => {
    window.__setMockHost('gemini.google.com');
    window.__setMockPath('/app/r8-boundary-timer');
    document.body.innerHTML = '';
    automationService.cleanup();
    const composerEl = document.createElement('div');
    document.body.appendChild(composerEl);
    let composerText = '';
    const insertedTexts: string[] = [];
    const seenNames: string[] = [];
    let submitCount = 0;
    const mockPlugin: any = {
      name: 'gemini',
      hostnames: ['gemini.google.com'],
      capabilities: ['text-insertion', 'form-submission', 'file-attachment'],
      getAttachmentCount: () => 0,
      getAttachedFileNames: () => [],
      getMaxBatchImages: () => DEFAULT_MAX_BATCH_IMAGES,
      captureComposerSnapshot: () => ({ input: composerEl, draft: composerText, href: window.location.href }),
      getComposerChange: (snap: { input: HTMLElement; draft: string; href: string }) =>
        composerEl === snap.input && composerText === snap.draft && window.location.href === snap.href ? null : 'text changed',
      attachFiles: async (files: File[], options?: { baselineCount?: number }) => {
        seenNames.push(...files.map(f => f.name));
        return { success: true, baselineCount: options?.baselineCount ?? 0, attachedCount: files.length };
      },
      waitForAttachmentsReady: async () => true,
      insertText: async (text: string) => {
        composerText = composerText ? `${composerText}
${text}` : text;
        insertedTexts.push(text);
        return true;
      },
      submitForm: async () => {
        submitCount++;
        composerText = '';
        return true;
      },
    };
    useAdapterStore.setState(state => ({ ...state, activeAdapterName: 'gemini', lastAdapterError: null, getActiveAdapter: () => ({ plugin: mockPlugin, instance: mockPlugin, status: 'active' }) }) as any);
    useUIStore.setState(state => ({ ...state, preferences: { ...state.preferences, autoInsert: true, autoSubmit: true, autoInsertDelay: 0.01, autoSubmitDelay: 0.3 } }));
    await automationService.initialize();
    try {
      // 1) First tool result inserts text + image and schedules 300ms pendingSubmitTimer with snapshot
      const d1: any = { result: 'r1-old', callId: '1201', cardId: 'card-1201', originHref: window.location.href };
      resultAttachmentAuthority.bind(d1, [makePngFile('loss.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d1 }));
      await waitFor(() => insertedTexts.length === 1, 2000, 'first tool result should insert text');
      assert(submitCount === 0, 'first batch should still be waiting on autoSubmitDelay timer');

      // 2) Before timer fires, user manually submits (composer clears + real Gemini turn gate boundary)
      composerText = '';
      notifyGeminiSubmission(null, 'user');

      // 3) Wait past original 300ms autoSubmitDelay: old timer must NOT fire submitForm
      await sleep(450);
      assert(submitCount === 0, `old pendingSubmitTimer must not fire after user submission boundary, got submitCount=${submitCount}`);

      // 4) Second tool result on same URL & session must not inherit old composer snapshot or batch details
      const d2: any = { result: 'r2-fresh', callId: '1202', cardId: 'card-1202', originHref: window.location.href };
      resultAttachmentAuthority.bind(d2, [makePngFile('loss.png')]);
      document.dispatchEvent(new CustomEvent('mcp:tool-execution-complete', { detail: d2 }));
      await waitFor(() => submitCount === 1, 3500, 'second tool result should auto-submit once cleanly');
      await sleep(150);
      assert(submitCount === 1, `expected strictly 1 submit for fresh batch, got ${submitCount}`);
      assert(seenNames[0] === 'loss.png' && seenNames[1] === 'loss.png', `expected fresh loss.png in second batch, got ${JSON.stringify(seenNames)}`);
    } finally {
      composerEl.remove();
      automationService.cleanup();
    }
  });

  window.__testResults = results;
  window.__testsDone = true;
}

void main();
