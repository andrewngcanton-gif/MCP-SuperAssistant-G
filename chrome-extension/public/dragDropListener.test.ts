import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const scriptPath = path.resolve(process.cwd(), 'chrome-extension/public/dragDropListener.js');
const scriptSource = fs.readFileSync(scriptPath, 'utf-8');

function createMockHarness(origin = 'https://gemini.google.com') {
  const messageListeners = new Set<(event: any) => void>();
  const postedMessages: Array<{ data: any; targetOrigin: string }> = [];
  const dispatchedEvents: Array<{ type: string; files: File[] }> = [];

  class MockDataTransfer {
    private _files: File[] = [];
    items = {
      add: (file: File) => {
        this._files.push(file);
      },
    };
    get files() {
      return this._files;
    }
  }

  const dropZone = {
    dispatchEvent(evt: any) {
      dispatchedEvents.push({ type: evt.type, files: [...(evt.dataTransfer?.files || [])] });
      return true;
    },
  };

  const win: any = {
    location: { origin },
    addEventListener(type: string, fn: (event: any) => void) {
      if (type === 'message') messageListeners.add(fn);
    },
    removeEventListener(type: string, fn: (event: any) => void) {
      if (type === 'message') messageListeners.delete(fn);
    },
    postMessage(data: any, targetOrigin: string) {
      postedMessages.push({ data, targetOrigin });
    },
  };

  const dropZone2 = {
    dispatchEvent(evt: any) {
      dispatchedEvents.push({ type: `zone2:${evt.type}`, files: [...(evt.dataTransfer?.files || [])] });
      return true;
    },
  };

  const doc = {
    querySelector(selector: string) {
      if (selector.includes('prompt-input') || selector.includes('xapfileselectordropzone') || selector.includes('unique-token')) {
        return dropZone;
      }
      return null;
    },
    querySelectorAll(selector: string) {
      if (selector.startsWith('[invalid')) {
        throw new SyntaxError('invalid selector');
      }
      if (selector.includes('ambiguous-class')) {
        return [dropZone, dropZone2];
      }
      if (selector.includes('unique-token')) {
        return [dropZone];
      }
      return [];
    },
  };

  const sandbox = {
    window: win,
    document: doc,
    File,
    Event,
    DataTransfer: MockDataTransfer,
    ArrayBuffer,
  };
  vm.runInNewContext(scriptSource, sandbox);

  return { win, messageListeners, postedMessages, dispatchedEvents };
}

test('dragDropListener accepts same-origin Transferable ArrayBuffer and dispatches dragenter/dragover/drop + ACK', () => {
  assert.ok(!scriptSource.includes('fetch('), 'dragDropListener must not use fetch(dataUrl)');
  assert.ok(!scriptSource.includes("'*'"), 'dragDropListener must not use wildcard targetOrigin');

  const { win, messageListeners, postedMessages, dispatchedEvents } = createMockHarness();
  assert.equal(messageListeners.size, 1);

  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const [handler] = Array.from(messageListeners);
  handler({
    source: win,
    origin: 'https://gemini.google.com',
    data: {
      type: 'MCP_DROP_FILE',
      requestId: 'req-1',
      fileName: 'plot.png',
      fileType: 'image/png',
      lastModified: 1700000000000,
      fileBuffer: bytes.buffer,
      dropSelector: '[data-mcp-drop-target="unique-token"]',
    },
  });

  assert.deepEqual(
    dispatchedEvents.map(e => e.type),
    ['dragenter', 'dragover', 'drop'],
  );
  assert.equal(dispatchedEvents[2].files.length, 1);
  assert.equal(dispatchedEvents[2].files[0].name, 'plot.png');
  assert.equal(dispatchedEvents[2].files[0].type, 'image/png');
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].targetOrigin, 'https://gemini.google.com');
  assert.deepEqual({ ...postedMessages[0].data }, {
    type: 'MCP_DROP_FILE_ACK',
    requestId: 'req-1',
    status: 'accepted',
  });
});

test('dragDropListener rejects cross-origin messages and invalid payloads', () => {
  const { win, messageListeners, postedMessages, dispatchedEvents } = createMockHarness();
  const [handler] = Array.from(messageListeners);

  // Cross-origin message must be silently ignored
  handler({
    source: win,
    origin: 'https://evil.example',
    data: {
      type: 'MCP_DROP_FILE',
      requestId: 'req-cross',
      fileName: 'plot.png',
      fileType: 'image/png',
      fileBuffer: new Uint8Array([1, 2, 3]).buffer,
    },
  });
  assert.equal(dispatchedEvents.length, 0);
  assert.equal(postedMessages.length, 0);

  // Same-origin invalid payload (missing ArrayBuffer) must ACK rejected
  handler({
    source: win,
    origin: 'https://gemini.google.com',
    data: {
      type: 'MCP_DROP_FILE',
      requestId: 'req-bad',
      fileName: 'plot.png',
      fileType: 'image/png',
      fileData: 'data:image/png;base64,AAAA',
    },
  });
  assert.equal(dispatchedEvents.length, 0);
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].data.status, 'rejected');
  assert.equal(postedMessages[0].data.reason, 'invalid_payload');
});

test('dragDropListener enforces strict querySelectorAll scoping (unique, missing, ambiguous, invalid)', () => {
  const { win, messageListeners, postedMessages, dispatchedEvents } = createMockHarness();
  const [handler] = Array.from(messageListeners);
  const makeBuf = () => new Uint8Array([1, 2, 3, 4]).buffer;

  // 1. Missing target (length === 0) -> rejected, no global fallback
  handler({
    source: win,
    origin: 'https://gemini.google.com',
    data: {
      type: 'MCP_DROP_FILE',
      requestId: 'req-missing',
      fileName: 'plot.png',
      fileType: 'image/png',
      fileBuffer: makeBuf(),
      dropSelector: '[data-mcp-drop-target="nonexistent-token"]',
    },
  });
  assert.equal(dispatchedEvents.length, 0);
  assert.equal(postedMessages[0].data.status, 'rejected');
  assert.equal(postedMessages[0].data.reason, 'drop_zone_not_found');

  // 2. Ambiguous target (length > 1) -> rejected
  handler({
    source: win,
    origin: 'https://gemini.google.com',
    data: {
      type: 'MCP_DROP_FILE',
      requestId: 'req-ambiguous',
      fileName: 'plot.png',
      fileType: 'image/png',
      fileBuffer: makeBuf(),
      dropSelector: '.ambiguous-class',
    },
  });
  assert.equal(dispatchedEvents.length, 0);
  assert.equal(postedMessages[1].data.status, 'rejected');
  assert.equal(postedMessages[1].data.reason, 'drop_zone_ambiguous');

  // 3. Invalid selector -> rejected
  handler({
    source: win,
    origin: 'https://gemini.google.com',
    data: {
      type: 'MCP_DROP_FILE',
      requestId: 'req-invalid',
      fileName: 'plot.png',
      fileType: 'image/png',
      fileBuffer: makeBuf(),
      dropSelector: '[invalid',
    },
  });
  assert.equal(dispatchedEvents.length, 0);
  assert.equal(postedMessages[2].data.status, 'rejected');
  assert.equal(postedMessages[2].data.reason, 'invalid_drop_selector');

  // 4. Unique target (length === 1) -> accepted
  handler({
    source: win,
    origin: 'https://gemini.google.com',
    data: {
      type: 'MCP_DROP_FILE',
      requestId: 'req-unique',
      fileName: 'plot.png',
      fileType: 'image/png',
      fileBuffer: makeBuf(),
      dropSelector: '[data-mcp-drop-target="unique-token"]',
    },
  });
  assert.deepEqual(dispatchedEvents.map(e => e.type), ['dragenter', 'dragover', 'drop']);
  assert.equal(postedMessages[3].data.status, 'accepted');
});

test('dragDropListener rejects missing dropSelector instead of falling back to global first match', () => {
  const { win, messageListeners, postedMessages, dispatchedEvents } = createMockHarness();
  const [handler] = Array.from(messageListeners);
  handler({
    source: win,
    origin: 'https://gemini.google.com',
    data: {
      type: 'MCP_DROP_FILE',
      requestId: 'req-no-selector',
      fileName: 'plot.png',
      fileType: 'image/png',
      fileBuffer: new Uint8Array([1, 2, 3]).buffer,
    },
  });
  assert.equal(dispatchedEvents.length, 0);
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].data.status, 'rejected');
  assert.equal(postedMessages[0].data.reason, 'drop_selector_required');
});
