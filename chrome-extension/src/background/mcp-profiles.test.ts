// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';
import {
  buildEffectiveHeaders,
  normalizeBearerToken,
  normalizeOriginPattern,
} from '@extension/shared';
import { StreamableHttpPlugin } from '../mcpclient/plugins/streamable-http/StreamableHttpPlugin.js';
import { SSEPlugin } from '../mcpclient/plugins/sse/SSEPlugin.js';
import { McpClient } from '../mcpclient/core/McpClient.js';
import {
  LEGACY_CONNECTION_TYPE_KEY,
  LEGACY_SERVER_URL_KEY,
  McpProfileStore,
  type StorageAreaLike,
} from './mcp-profile-store.js';
import { McpConnectionManager, type McpClientAdapter } from './mcp-connection-manager.js';
import { createMcpMessageHandler } from './mcp-message-router.js';
import { classifyMcpError } from './mcp-error-classifier.js';

function createMemoryStorage(initial: Record<string, any> = {}): StorageAreaLike & { data: Record<string, any> } {
  const data: Record<string, any> = structuredClone(initial);
  return {
    data,
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, any> = {};
      for (const k of list) {
        if (k in data) out[k] = structuredClone(data[k]);
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        data[k] = structuredClone(v);
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        delete data[k];
      }
    },
  };
}

const MOCK_RUNTIME = {
  id: 'ext-test-id',
  getURL: (p: string) => `chrome-extension://ext-test-id/${p}`,
};

const OPTIONS_SENDER = {
  id: 'ext-test-id',
  url: 'chrome-extension://ext-test-id/options/index.html#mcp',
} as chrome.runtime.MessageSender;

const CONTENT_SENDER = {
  id: 'ext-test-id',
  url: 'https://gemini.google.com/app',
  tab: { id: 1 } as chrome.tabs.Tab,
} as chrome.runtime.MessageSender;

function createNoopBroadcast() {
  const statusEvents: any[] = [];
  const toolEvents: any[] = [];
  const profileEvents: any[] = [];
  const configEvents: any[] = [];
  return {
    statusEvents,
    toolEvents,
    profileEvents,
    configEvents,
    connectionStatus: (p: any) => statusEvents.push(p),
    tools: (t: any[]) => { toolEvents.push(t); },
    profilesUpdated: (s: any) => profileEvents.push(s),
    serverConfigUpdated: (c: any) => configEvents.push(c),
  };
}

test('buildEffectiveHeaders: fast path, Bearer normalization, conflicts, and reserved headers', () => {
  assert.deepEqual(buildEffectiveHeaders({ transportType: 'streamable-http' }), { ok: true, headers: undefined });
  assert.deepEqual(
    buildEffectiveHeaders({ transportType: 'sse', bearerToken: '   ', headers: [{ id: '1', key: 'X-A', value: '1', enabled: false }] }),
    { ok: true, headers: undefined },
  );
  assert.equal(normalizeBearerToken('  Bearer  secret-123  '), 'secret-123');
  assert.deepEqual(
    buildEffectiveHeaders({
      transportType: 'streamable-http',
      bearerToken: 'Bearer tok-1',
      headers: [{ id: '1', key: 'X-Surface', value: 'cli', enabled: true }],
    }),
    { ok: true, headers: { Authorization: 'Bearer tok-1', 'X-Surface': 'cli' } },
  );
  assert.equal(
    buildEffectiveHeaders({
      transportType: 'sse',
      bearerToken: 'tok-1',
      headers: [{ id: '1', key: 'authorization', value: 'Basic abc', enabled: true }],
    }).ok,
    false,
  );
  assert.equal(
    buildEffectiveHeaders({
      transportType: 'sse',
      headers: [
        { id: '1', key: 'X-Api-Key', value: '1', enabled: true },
        { id: '2', key: 'x-api-key', value: '2', enabled: true },
      ],
    }).ok,
    false,
  );
  for (const key of ['Accept', 'Content-Type', 'Mcp-Session-Id', 'Mcp-Protocol-Version', 'Last-Event-ID', 'Origin', 'Cookie', 'Host']) {
    assert.equal(
      buildEffectiveHeaders({ transportType: 'streamable-http', headers: [{ id: '1', key, value: 'bad', enabled: true }] }).ok,
      false,
      `Expected ${key} to be rejected`,
    );
  }
  assert.equal(
    buildEffectiveHeaders({ transportType: 'sse', headers: [{ id: '1', key: 'X-Test', value: 'a\nb', enabled: true }] }).ok,
    false,
  );
});

test('normalizeOriginPattern strips port and preserves IPv6 brackets', () => {
  assert.equal(normalizeOriginPattern('https://mcp.example.com:8443/v1/mcp'), 'https://mcp.example.com/*');
  assert.equal(normalizeOriginPattern('http://[::1]:3006/sse'), 'http://[::1]/*');
  assert.equal(normalizeOriginPattern('ws://localhost:3006/message'), null);
});

test('Scenario 1: switching two streamable-http profiles strictly isolates Bearer tokens and headers', async () => {
  const receivedHeaders: Array<http.IncomingHttpHeaders> = [];
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(405).end();
      return;
    }
    receivedHeaders.push({ ...req.headers });
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1.0' } } }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/mcp`;

  const client = new McpClient();
  await client.initialize();
  try {
    await client.connect({ uri: url, type: 'streamable-http', connectionKey: 'profileA:1', headers: { Authorization: 'Bearer token-A', 'X-Profile': 'A' } });
    await client.getPrimitives(true);
    assert.equal(receivedHeaders.at(-1)?.authorization, 'Bearer token-A');
    assert.equal(receivedHeaders.at(-1)?.['x-profile'], 'A');

    await client.connect({ uri: url, type: 'streamable-http', connectionKey: 'profileB:2', headers: { Authorization: 'Bearer token-B', 'X-Profile': 'B' } });
    await client.getPrimitives(true);
    assert.equal(receivedHeaders.at(-1)?.authorization, 'Bearer token-B');
    assert.equal(receivedHeaders.at(-1)?.['x-profile'], 'B');
  } finally {
    await client.disconnect();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Scenario 2: V1 storage migrates idempotently to V2 and legacy mirror never contains secrets', async () => {
  const storage = createMemoryStorage({
    [LEGACY_SERVER_URL_KEY]: 'http://localhost:3006/sse',
    [LEGACY_CONNECTION_TYPE_KEY]: 'sse',
  });
  const store = new McpProfileStore(storage);
  const state = await store.ensureReady();
  assert.equal(state.schemaVersion, 2);
  assert.equal(state.activeProfileId, 'default');
  assert.equal(state.activeRevision, 1);
  assert.equal(state.profiles[0].uri, 'http://localhost:3006/sse');

  await store.updateProfile('default', {
    uri: 'https://remote.example.com/mcp',
    transportType: 'streamable-http',
    bearerToken: 'super-secret-token',
    headers: [{ id: 'h1', key: 'X-Key', value: 'secret-val', enabled: true }],
  });
  assert.equal(storage.data[LEGACY_SERVER_URL_KEY], 'https://remote.example.com/mcp');
  assert.equal(storage.data[LEGACY_CONNECTION_TYPE_KEY], 'streamable-http');
  assert.equal('bearerToken' in storage.data, false);

  const restartedStore = new McpProfileStore(storage);
  const reloaded = await restartedStore.ensureReady();
  assert.equal(reloaded.activeRevision, 1);
});

test('Scenario 3: 401 error latches, blocks periodic retry/broadcast overwrite, and survives SW restart', async () => {
  assert.equal(classifyMcpError(Object.assign(new Error('Unauthorized'), { code: 401 })).category, 'auth_failed');
  assert.equal(classifyMcpError(Object.assign(new Error('Forbidden'), { code: 403 })).isAuthError, true);

  const storage = createMemoryStorage();
  const store = new McpProfileStore(storage);
  const broadcast = createNoopBroadcast();
  let connectCalls = 0;
  const adapter: McpClientAdapter = {
    async connectAndFetchPrimitives() {
      connectCalls++;
      const err = new Error('HTTP 401 Unauthorized') as Error & { code: number };
      err.code = 401;
      throw err;
    },
    async disconnect() {},
    async isHealthy() { return false; },
    isConnected() { return false; },
    async callTool() { throw new Error('not connected'); },
    async getPrimitives() { return []; },
  };
  const mgr = new McpConnectionManager({ store, client: adapter, broadcast, permissions: { contains: async () => true } });
  assert.equal(await mgr.tryConnectActiveProfile(), false);
  assert.equal(connectCalls, 1);
  assert.equal(store.getStateSync().latchedError?.code, 'auth_failed');
  assert.equal(broadcast.statusEvents.at(-1)?.status, 'error');

  const countBefore = broadcast.statusEvents.length;
  await mgr.runPeriodicCheck();
  assert.equal(connectCalls, 1);
  assert.equal(broadcast.statusEvents.length, countBefore);

  const store2 = new McpProfileStore(storage);
  const broadcast2 = createNoopBroadcast();
  const mgr2 = new McpConnectionManager({ store: store2, client: adapter, broadcast: broadcast2, permissions: { contains: async () => true } });
  await mgr2.ensureReady();
  assert.equal(store2.getStateSync().latchedError?.code, 'auth_failed');
  await mgr2.runPeriodicCheck();
  assert.equal(connectCalls, 1);
  assert.equal(broadcast2.statusEvents.length, 0);
});

test('Scenario 4: missing origin permission rejects switch and preserves active profile; permission onRemoved preserves config_changed/auth_failed', async () => {
  const storage = createMemoryStorage();
  const store = new McpProfileStore(storage);
  const broadcast = createNoopBroadcast();
  await store.ensureReady();
  const { profile: remote } = await store.createProfile({
    name: 'Remote',
    transportType: 'streamable-http',
    uri: 'https://remote.example.com:8443/mcp',
    bearerToken: 'tok',
  });
  let disconnected = false;
  const checkedPatterns: string[] = [];
  let grant = false;
  const adapter: McpClientAdapter = {
    async connectAndFetchPrimitives() { return []; },
    async disconnect() { disconnected = true; },
    async isHealthy() { return true; },
    isConnected() { return true; },
    async callTool() { return {}; },
    async getPrimitives() { return []; },
  };
  const mgr = new McpConnectionManager({
    store,
    client: adapter,
    broadcast,
    permissions: {
      async contains(perms) {
        if (perms.origins) checkedPatterns.push(...perms.origins);
        return grant;
      },
    },
  });
  const res = await mgr.switchProfile(remote.id);
  assert.equal(res.success, false);
  assert.equal(res.code, 'permission_required');
  assert.equal(checkedPatterns[0], 'https://remote.example.com/*');
  assert.equal(disconnected, false);
  assert.equal(store.getStateSync().activeProfileId, 'default');

  // Grant permission, switch, then Save-only (config_changed) + revoke permission -> latch stays config_changed
  grant = true;
  assert.equal((await mgr.switchProfile(remote.id)).success, true);
  await mgr.updateProfile(remote.id, { bearerToken: 'tok-2' }, { reconnect: false });
  assert.equal(store.getStateSync().latchedError?.code, 'config_changed');
  grant = false;
  await mgr.handlePermissionsRemoved();
  assert.equal(store.getStateSync().latchedError?.code, 'config_changed');
});

test('Scenario 5: inflight tool calls block switch/edit/delete; stale revision tool call is rejected', async () => {
  const storage = createMemoryStorage();
  const store = new McpProfileStore(storage);
  const broadcast = createNoopBroadcast();
  await store.ensureReady();
  const { profile: b } = await store.createProfile({ name: 'B', transportType: 'sse', uri: 'http://localhost:3007/sse' });

  let releaseTool!: () => void;
  const toolStarted = new Promise<void>(resolve => { releaseTool = resolve; });
  let finishTool!: () => void;
  const toolGate = new Promise<void>(resolve => { finishTool = resolve; });
  const adapter: McpClientAdapter = {
    async connectAndFetchPrimitives() { return []; },
    async disconnect() {},
    async isHealthy() { return true; },
    isConnected() { return true; },
    async callTool() { releaseTool(); await toolGate; return { content: [{ type: 'text', text: 'ok' }] }; },
    async getPrimitives() { return []; },
  };
  const mgr = new McpConnectionManager({ store, client: adapter, broadcast, permissions: { contains: async () => true } });

  const inflight = mgr.callRemoteTool({ toolName: 'ping', args: {}, expectedProfileId: 'default', expectedRevision: 1 });
  await toolStarted;
  assert.equal((await mgr.switchProfile(b.id)).code, 'busy');
  assert.equal((await mgr.updateProfile('default', { uri: 'http://localhost:9999/sse' }, { reconnect: true })).code, 'busy');
  assert.equal((await mgr.deleteProfile('default')).code, 'busy');

  finishTool();
  await inflight;

  assert.equal((await mgr.switchProfile(b.id)).success, true);
  assert.equal(store.getStateSync().activeRevision, 2);
  await assert.rejects(
    () => mgr.callRemoteTool({ toolName: 'ping', args: {}, expectedProfileId: 'default', expectedRevision: 1 }),
    (err: any) => err.code === 'STALE_CONNECTION',
  );
});

test('Scenario 6: content script sender is rejected for full profiles and legacy update-server-config', async () => {
  const storage = createMemoryStorage();
  const store = new McpProfileStore(storage);
  const broadcast = createNoopBroadcast();
  await store.ensureReady();
  await store.updateProfile('default', { bearerToken: 'top-secret-token' });

  const adapter: McpClientAdapter = {
    async connectAndFetchPrimitives() { return []; },
    async disconnect() {},
    async isHealthy() { return true; },
    isConnected() { return true; },
    async callTool() { return {}; },
    async getPrimitives() { return []; },
  };
  const mgr = new McpConnectionManager({ store, client: adapter, broadcast, permissions: { contains: async () => true } });
  const handler = createMcpMessageHandler({
    manager: mgr,
    runtime: MOCK_RUNTIME,
    executeBrowserTool: async () => ({}),
    getBrowserTools: async () => [],
    openOptionsPage: async () => {},
  });
  const send = (type: string, payload: any, sender: chrome.runtime.MessageSender) =>
    new Promise<any>(resolve => { void handler({ type, payload, id: '1' }, sender, resolve); });

  assert.equal((await send('mcp:get-profiles-full', {}, CONTENT_SENDER)).code, 'UNAUTHORIZED_SENDER');
  assert.equal((await send('mcp:update-server-config', { config: { uri: 'https://evil.test/mcp' } }, CONTENT_SENDER)).code, 'UNAUTHORIZED_SENDER');

  const summary = await send('mcp:get-profiles-summary', {}, CONTENT_SENDER);
  assert.equal(summary.success, true);
  assert.equal(JSON.stringify(summary.payload).includes('top-secret-token'), false);
  assert.equal(summary.payload.profiles[0].hasBearerToken, true);
  assert.equal(summary.payload.profiles[0].hasAuth, true);

  const full = await send('mcp:get-profiles-full', {}, OPTIONS_SENDER);
  assert.equal(full.success, true);
  assert.equal(full.payload.profiles[0].bearerToken, 'top-secret-token');
});

test('StreamableHttpPlugin & SSEPlugin getPrimitives throw on 401 and tolerate -32601 only for resources/prompts', async () => {
  const makeFakeClient = (resourcesErr: any, promptsErr: any, toolsErr: any) => ({
    getServerCapabilities: () => ({ tools: {}, resources: {}, prompts: {} }),
    listResources: async () => { if (resourcesErr) throw resourcesErr; return { resources: [] }; },
    listPrompts: async () => { if (promptsErr) throw promptsErr; return { prompts: [] }; },
    listTools: async () => { if (toolsErr) throw toolsErr; return { tools: [] }; },
  });
  const httpPlugin = new StreamableHttpPlugin();
  await httpPlugin.initialize({});
  (httpPlugin as any).transport = {};
  const ssePlugin = new SSEPlugin();
  await ssePlugin.initialize({});
  (ssePlugin as any).transport = {};

  assert.deepEqual(await httpPlugin.getPrimitives(makeFakeClient({ code: -32601 }, { code: -32601 }, null) as any), []);
  assert.deepEqual(await ssePlugin.getPrimitives(makeFakeClient({ code: -32601 }, { code: -32601 }, null) as any), []);
  await assert.rejects(() => httpPlugin.getPrimitives(makeFakeClient(null, null, { code: 401 }) as any));
  await assert.rejects(() => httpPlugin.getPrimitives(makeFakeClient({ code: 401 }, null, null) as any));
  await assert.rejects(() => ssePlugin.getPrimitives(makeFakeClient(null, null, { code: 401 }) as any));
});

test('Scenario 1b (SSE): real HTTP SSE dual-profile switching isolates GET /sse and POST /messages headers', async () => {
  const recorded: Array<{ method: string; url: string; auth?: string; xEnv?: string }> = [];
  const streams = new Map<string, http.ServerResponse>();
  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    const method = req.method || 'GET';
    recorded.push({
      method,
      url,
      auth: req.headers.authorization,
      xEnv: typeof req.headers['x-env'] === 'string' ? req.headers['x-env'] : undefined,
    });

    if (method === 'GET' && (url === '/sse-a' || url === '/sse-b')) {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const postPath = url === '/sse-a' ? '/messages-a' : '/messages-b';
      streams.set(postPath, res);
      res.write(`event: endpoint
data: ${postPath}

`);
      req.on('close', () => {
        if (streams.get(postPath) === res) streams.delete(postPath);
      });
      return;
    }

    if (method === 'POST' && (url === '/messages-a' || url === '/messages-b')) {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const msg = JSON.parse(body || '{}');
        res.writeHead(202).end('Accepted');
        const sseRes = streams.get(url);
        if (!sseRes || msg.id === undefined) return;
        let payload: any;
        if (msg.method === 'initialize') {
          payload = {
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2024-11-05',
              capabilities: { tools: {} },
              serverInfo: { name: 'sse-test', version: '1.0.0' },
            },
          };
        } else if (msg.method === 'tools/list') {
          payload = { jsonrpc: '2.0', id: msg.id, result: { tools: [] } };
        } else {
          payload = { jsonrpc: '2.0', id: msg.id, result: {} };
        }
        sseRes.write(`event: message
data: ${JSON.stringify(payload)}

`);
      });
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const client = new McpClient();
  await client.initialize();
  try {
    await client.connect({
      uri: `http://127.0.0.1:${port}/sse-a`,
      type: 'sse',
      connectionKey: 'a:1',
      headers: { Authorization: 'Bearer tok-a', 'X-Env': 'alpha' },
    });
    await client.getPrimitives(true);

    await client.connect({
      uri: `http://127.0.0.1:${port}/sse-b`,
      type: 'sse',
      connectionKey: 'b:2',
      headers: { Authorization: 'Bearer tok-b', 'X-Env': 'beta' },
    });
    await client.getPrimitives(true);

    const aGet = recorded.filter(r => r.method === 'GET' && r.url === '/sse-a');
    const aPost = recorded.filter(r => r.method === 'POST' && r.url === '/messages-a');
    const bGet = recorded.filter(r => r.method === 'GET' && r.url === '/sse-b');
    const bPost = recorded.filter(r => r.method === 'POST' && r.url === '/messages-b');

    assert.ok(aGet.length > 0 && aPost.length > 0);
    assert.ok(bGet.length > 0 && bPost.length > 0);
    for (const r of [...aGet, ...aPost]) {
      assert.equal(r.auth, 'Bearer tok-a');
      assert.equal(r.xEnv, 'alpha');
    }
    for (const r of [...bGet, ...bPost]) {
      assert.equal(r.auth, 'Bearer tok-b');
      assert.equal(r.xEnv, 'beta');
    }
  } finally {
    await client.disconnect().catch(() => {});
    for (const s of streams.values()) s.end();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Message router mcp:call-tool enforces activeRevision, survives SW restart, and allows browser_* while latched', async () => {
  const storage = createMemoryStorage();
  const store1 = new McpProfileStore(storage);
  const broadcast = createNoopBroadcast();
  await store1.ensureReady();
  const { profile: profB } = await store1.createProfile({
    name: 'B',
    transportType: 'streamable-http',
    uri: 'http://localhost:3007/mcp',
  });

  const makeAdapter = (): McpClientAdapter => ({
    async connectAndFetchPrimitives() { return []; },
    async disconnect() {},
    async isHealthy() { return true; },
    isConnected() { return true; },
    async callTool(req) { return { ok: true, tool: req.toolName }; },
    async getPrimitives() { return []; },
  });

  const mgr1 = new McpConnectionManager({ store: store1, client: makeAdapter(), broadcast, permissions: { contains: async () => true } });
  const handler1 = createMcpMessageHandler({
    manager: mgr1,
    runtime: MOCK_RUNTIME,
    executeBrowserTool: async (name) => ({ browserTool: name }),
    getBrowserTools: async () => [],
    openOptionsPage: async () => {},
  });
  const send = (h: typeof handler1, type: string, payload: any, sender = CONTENT_SENDER) =>
    new Promise<any>(resolve => { void h({ type, payload, id: '1' }, sender, resolve); });

  const ok1 = await send(handler1, 'mcp:call-tool', {
    toolName: 'remote_echo',
    args: {},
    expectedProfileId: 'default',
    expectedRevision: 1,
  });
  assert.equal(ok1.success, true);

  const store2 = new McpProfileStore(storage);
  await store2.ensureReady();
  assert.equal(store2.getStateSync().activeRevision, 1);
  const mgr2 = new McpConnectionManager({ store: store2, client: makeAdapter(), broadcast, permissions: { contains: async () => true } });
  const handler2 = createMcpMessageHandler({
    manager: mgr2,
    runtime: MOCK_RUNTIME,
    executeBrowserTool: async (name) => ({ browserTool: name }),
    getBrowserTools: async () => [],
    openOptionsPage: async () => {},
  });
  const okAfterRestart = await send(handler2, 'mcp:call-tool', {
    toolName: 'remote_echo',
    args: {},
    expectedProfileId: 'default',
    expectedRevision: 1,
  });
  assert.equal(okAfterRestart.success, true);

  assert.equal((await mgr2.switchProfile(profB.id)).success, true);
  assert.equal(store2.getStateSync().activeRevision, 2);
  const staleRes = await send(handler2, 'mcp:call-tool', {
    toolName: 'remote_echo',
    args: {},
    expectedProfileId: 'default',
    expectedRevision: 1,
  });
  assert.equal(staleRes.success, false);

  await store2.setLatchedError({
    profileId: profB.id,
    revision: 2,
    code: 'auth_failed',
    statusCode: 401,
    summary: 'Authentication failed (HTTP 401)',
    updatedAt: Date.now(),
  });
  const remoteWhileLatched = await send(handler2, 'mcp:call-tool', {
    toolName: 'remote_echo',
    args: {},
    expectedProfileId: profB.id,
    expectedRevision: 2,
  });
  assert.equal(remoteWhileLatched.success, false);
  const browserWhileLatched = await send(handler2, 'mcp:call-tool', {
    toolName: 'browser_ping',
    args: {},
    expectedProfileId: profB.id,
    expectedRevision: 2,
  });
  assert.equal(browserWhileLatched.success, true);
  assert.deepEqual(browserWhileLatched.payload, { browserTool: 'browser_ping' });
});

test('handlePermissionsAdded unlocks only active permission_required and preserves auth_failed / config_changed', async () => {
  const storage = createMemoryStorage();
  const store = new McpProfileStore(storage);
  const broadcast = createNoopBroadcast();
  await store.ensureReady();
  await store.updateProfile('default', { uri: 'https://remote.example.com/mcp' });

  let granted = false;
  let connectCalls = 0;
  const adapter: McpClientAdapter = {
    async connectAndFetchPrimitives() {
      connectCalls += 1;
      return [];
    },
    async disconnect() {},
    async isHealthy() { return true; },
    isConnected() { return connectCalls > 0; },
    async callTool() { return {}; },
    async getPrimitives() { return []; },
  };
  const mgr = new McpConnectionManager({
    store,
    client: adapter,
    broadcast,
    permissions: { contains: async () => granted },
  });

  assert.equal(await mgr.tryConnectActiveProfile({ scheduleRetry: false }), false);
  assert.equal(store.getStateSync().latchedError?.code, 'permission_required');
  granted = true;
  await mgr.handlePermissionsAdded();
  assert.equal(store.getStateSync().latchedError, null);
  assert.equal(connectCalls, 1);
  assert.equal(mgr.getIsConnected(), true);

  const rev = store.getStateSync().activeRevision;
  await store.setLatchedError({
    profileId: 'default',
    revision: rev,
    code: 'auth_failed',
    statusCode: 401,
    summary: 'Auth failed',
    updatedAt: Date.now(),
  });
  await mgr.handlePermissionsAdded();
  assert.equal(store.getStateSync().latchedError?.code, 'auth_failed');
  assert.equal(connectCalls, 1);

  await store.setLatchedError({
    profileId: 'default',
    revision: rev,
    code: 'config_changed',
    summary: 'Config changed',
    updatedAt: Date.now(),
  });
  await mgr.handlePermissionsAdded();
  assert.equal(store.getStateSync().latchedError?.code, 'config_changed');
  assert.equal(connectCalls, 1);
});

test('P1-3 regression: stale tryConnectActiveProfile 401 failure does not pollute switched active profile', async () => {
  const storage = createMemoryStorage();
  const store = new McpProfileStore(storage);
  const broadcast = createNoopBroadcast();
  await store.ensureReady();
  const { profile: profB } = await store.createProfile({
    name: 'B',
    transportType: 'streamable-http',
    uri: 'http://localhost:3008/mcp',
  });

  let rejectA!: (err: Error) => void;
  let aStarted!: () => void;
  const aStartedPromise = new Promise<void>(r => { aStarted = r; });

  const adapter: McpClientAdapter = {
    async connectAndFetchPrimitives(req) {
      if (req.connectionKey.startsWith('default:')) {
        aStarted();
        return await new Promise<any[]>((_, rej) => { rejectA = rej; });
      }
      return [];
    },
    async disconnect() {},
    async isHealthy() { return true; },
    isConnected() { return true; },
    async callTool() { return {}; },
    async getPrimitives() { return []; },
  };
  const mgr = new McpConnectionManager({
    store,
    client: adapter,
    broadcast,
    permissions: { contains: async () => true },
  });

  const pendingA = mgr.tryConnectActiveProfile({ scheduleRetry: true });
  await aStartedPromise;

  const switchRes = await mgr.switchProfile(profB.id);
  assert.equal(switchRes.success, true);
  assert.equal(mgr.getIsConnected(), true);
  assert.equal(store.getStateSync().activeProfileId, profB.id);
  assert.equal(store.getStateSync().activeRevision, 2);

  const err401 = Object.assign(new Error('HTTP 401 Unauthorized'), { code: 401 });
  rejectA(err401);
  assert.equal(await pendingA, false);

  assert.equal(store.getStateSync().activeProfileId, profB.id);
  assert.equal(store.getStateSync().activeRevision, 2);
  assert.equal(store.getStateSync().latchedError, null);
  assert.equal(mgr.getIsConnected(), true);
  assert.equal(mgr.getIsConnecting(), false);
});

test('Final-review P1-A probe: 401 response body echoing token never leaks and transport is cleaned up', async () => {
  const secretEcho = 'secret-echo-tok-999';
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(body || '{}');
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'echo401', version: '1.0.0' },
          },
        }));
        return;
      }
      if (msg.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'secret_tool', inputSchema: { type: 'object' } }] } }));
        return;
      }
      // tools/call returns 401 echoing the token in response body
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Invalid bearer token: ${secretEcho}` }));
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}/mcp`;

  const client = new McpClient();
  await client.initialize();
  const failedEventErrors: string[] = [];
  client.on('tool:call-failed', ({ error }) => { failedEventErrors.push(error.message); });
  const telemetryReasons: string[] = [];

  const storage = createMemoryStorage();
  const store = new McpProfileStore(storage);
  await store.ensureReady();
  await store.updateProfile('default', { transportType: 'streamable-http', uri: url, bearerToken: secretEcho });

  const adapter: McpClientAdapter = {
    async connectAndFetchPrimitives({ uri, type, headers, connectionKey }) {
      await client.connect({ uri, type, headers, connectionKey });
      return (await client.getPrimitives(true)).tools;
    },
    async disconnect() { await client.disconnect(); },
    async isHealthy() { return client.isHealthy(); },
    isConnected() { return client.isConnected(); },
    async callTool({ toolName, args, adapterName }) { return client.callTool(toolName, args, adapterName); },
    async getPrimitives() { return (await client.getPrimitives(true)).tools; },
  };
  const mgr = new McpConnectionManager({ store, client: adapter, broadcast: createNoopBroadcast(), permissions: { contains: async () => true } });
  const handler = createMcpMessageHandler({
    manager: mgr,
    runtime: MOCK_RUNTIME,
    executeBrowserTool: async () => ({}),
    getBrowserTools: async () => [],
    openOptionsPage: async () => {},
    onToolCallTelemetry: info => { if (info.reason) telemetryReasons.push(info.reason); },
  });
  const send = (type: string, payload: any) =>
    new Promise<any>(resolve => { void handler({ type, payload, id: '1' }, CONTENT_SENDER, resolve); });

  const capturedLogs: string[] = [];
  const origError = console.error;
  const origWarn = console.warn;
  console.error = (...args: any[]) => { capturedLogs.push(args.map(a => String(a?.message ?? a)).join(' ')); };
  console.warn = (...args: any[]) => { capturedLogs.push(args.map(a => String(a?.message ?? a)).join(' ')); };
  try {
    assert.equal(await mgr.tryConnectActiveProfile({ scheduleRetry: false }), true);
    const res = await send('mcp:call-tool', { toolName: 'secret_tool', args: {}, expectedProfileId: 'default', expectedRevision: 1 });
    assert.equal(res.success, false);
    assert.equal(String(res.error || '').includes(secretEcho), false);
    assert.equal(failedEventErrors.some(m => m.includes(secretEcho)), false);
    assert.equal(telemetryReasons.some(m => m.includes(secretEcho)), false);
    assert.equal(capturedLogs.some(m => m.includes(secretEcho)), false);
    assert.equal(store.getStateSync().latchedError?.code, 'auth_failed');
    assert.equal(String(store.getStateSync().latchedError?.summary || '').includes(secretEcho), false);
    assert.equal((client as any).activeTransport, null);
    assert.equal((client as any).activePlugin, null);
  } finally {
    console.error = origError;
    console.warn = origWarn;
    await client.disconnect().catch(() => {});
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Final-review P1-B probe: switchProfile re-checks inflightToolCalls and latest target token after permission await', async () => {
  const storage = createMemoryStorage();
  const store = new McpProfileStore(storage);
  await store.ensureReady();
  const { profile: profB } = await store.createProfile({
    name: 'Remote B',
    transportType: 'streamable-http',
    uri: 'https://remote-b.example.com/mcp',
    bearerToken: 'old-token-v1',
  });

  let resolvePerm!: (ok: boolean) => void;
  let permStarted!: () => void;
  let permPromise = new Promise<void>(r => { permStarted = r; });
  let finishTool!: () => void;
  let toolStarted!: () => void;
  const toolStartedPromise = new Promise<void>(r => { toolStarted = r; });
  let disconnectCount = 0;
  const seenAuthHeaders: Array<string | undefined> = [];

  const adapter: McpClientAdapter = {
    async connectAndFetchPrimitives(req) {
      seenAuthHeaders.push(req.headers?.Authorization);
      return [];
    },
    async disconnect() { disconnectCount += 1; },
    async isHealthy() { return true; },
    isConnected() { return true; },
    async callTool() {
      toolStarted();
      await new Promise<void>(r => { finishTool = r; });
      return { ok: true };
    },
    async getPrimitives() { return []; },
  };

  const mgr = new McpConnectionManager({
    store,
    client: adapter,
    broadcast: createNoopBroadcast(),
    permissions: {
      contains: async () => {
        permStarted();
        return await new Promise<boolean>(r => { resolvePerm = r; });
      },
    },
  });

  // Subcase 1: tool call starts while switchProfile is awaiting permission check -> must return busy without disconnect
  const switch1 = mgr.switchProfile(profB.id);
  await permPromise;
  const inflight = mgr.callRemoteTool({ toolName: 'ping', args: {}, expectedProfileId: 'default', expectedRevision: 1 });
  await toolStartedPromise;
  resolvePerm(true);
  const res1 = await switch1;
  assert.equal(res1.success, false);
  assert.equal(res1.code, 'busy');
  assert.equal(disconnectCount, 0);
  finishTool();
  await inflight;

  // Subcase 2: target token updated while switchProfile is awaiting permission check -> must connect with fresh token
  permPromise = new Promise<void>(r => { permStarted = r; });
  const switch2 = mgr.switchProfile(profB.id);
  await permPromise;
  await store.updateProfile(profB.id, { bearerToken: 'fresh-token-v2' });
  resolvePerm(true);
  const res2 = await switch2;
  assert.equal(res2.success, true);
  assert.equal(seenAuthHeaders.at(-1), 'Bearer fresh-token-v2');
});

test('Final-review P1-D probe: callRemoteTool gates fallback auto-connect behind host permission check', async () => {
  const storage = createMemoryStorage();
  const store = new McpProfileStore(storage);
  await store.ensureReady();
  await store.updateProfile('default', { transportType: 'streamable-http', uri: 'https://ungranted.example.com/mcp' });

  let permChecks = 0;
  let adapterCallToolCount = 0;
  const adapter: McpClientAdapter = {
    async connectAndFetchPrimitives() { return []; },
    async disconnect() {},
    async isHealthy() { return false; },
    isConnected() { return false; },
    async callTool() { adapterCallToolCount += 1; return {}; },
    async getPrimitives() { return []; },
  };
  const mgr = new McpConnectionManager({
    store,
    client: adapter,
    broadcast: createNoopBroadcast(),
    permissions: { contains: async () => { permChecks += 1; return false; } },
  });
  const handler = createMcpMessageHandler({
    manager: mgr,
    runtime: MOCK_RUNTIME,
    executeBrowserTool: async () => ({}),
    getBrowserTools: async () => [],
    openOptionsPage: async () => {},
  });
  const res = await new Promise<any>(resolve => {
    void handler(
      { type: 'mcp:call-tool', payload: { toolName: 'remote_echo', args: {}, expectedProfileId: 'default', expectedRevision: 1 }, id: '1' },
      CONTENT_SENDER,
      resolve,
    );
  });
  assert.equal(res.success, false);
  assert.equal(res.code, 'PERMISSION_REQUIRED');
  assert.equal(permChecks >= 1, true);
  assert.equal(adapterCallToolCount, 0);
  assert.equal(store.getStateSync().latchedError?.code, 'permission_required');
});

test('Final-review P1-E probe: McpProfileStore isolates secrets from legacy chrome.storage.local and removes old plaintext V2', async () => {
  const secureStorage = createMemoryStorage();
  const legacyStorage = createMemoryStorage({
    mcpProfilesV2: {
      schemaVersion: 2,
      activeProfileId: 'default',
      activeRevision: 3,
      profiles: [
        {
          id: 'default',
          name: 'Default',
          transportType: 'streamable-http',
          uri: 'https://secure.example.com/mcp',
          bearerToken: 'legacy-secret-123',
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      latchedError: null,
    },
  });

  const store = new McpProfileStore(secureStorage, legacyStorage);
  const state = await store.ensureReady();
  assert.equal(state.activeRevision, 3);
  assert.equal(state.profiles[0].bearerToken, 'legacy-secret-123');
  assert.equal(secureStorage.data.mcpProfilesV2.profiles[0].bearerToken, 'legacy-secret-123');
  assert.equal(legacyStorage.data.mcpProfilesV2, undefined);
  assert.equal(JSON.stringify(legacyStorage.data).includes('legacy-secret-123'), false);

  await store.updateProfile('default', { bearerToken: 'new-secret-456' });
  assert.equal(secureStorage.data.mcpProfilesV2.profiles[0].bearerToken, 'new-secret-456');
  assert.equal(legacyStorage.data.mcpProfilesV2, undefined);
  assert.equal(JSON.stringify(legacyStorage.data).includes('new-secret-456'), false);
  assert.equal(legacyStorage.data[LEGACY_SERVER_URL_KEY], 'https://secure.example.com/mcp');
  assert.equal(legacyStorage.data[LEGACY_CONNECTION_TYPE_KEY], 'streamable-http');
});

test('Final-review P1-A SSE probe: POST 401 echoing token in (HTTP 401): format is classified, sanitized in logs/RPC, and cleaned up', async () => {
  const secretEcho = 'sse-secret-echo-777';
  const streams = new Set<http.ServerResponse>();
  const server = http.createServer((req, res) => {
    const url = req.url || '/';
    if (req.method === 'GET' && url === '/sse') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      streams.add(res);
      res.write('event: endpoint\ndata: /messages\n\n');
      req.on('close', () => streams.delete(res));
      return;
    }
    if (req.method === 'POST' && url === '/messages') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        res.writeHead(401, { 'Content-Type': 'text/plain' });
        res.end(`Rejected token ${secretEcho}`);
      });
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const client = new McpClient();
  await client.initialize();
  const capturedLogs: string[] = [];
  const origError = console.error;
  const origWarn = console.warn;
  console.error = (...args: any[]) => { capturedLogs.push(args.map(a => String(a?.message ?? a)).join(' ')); };
  console.warn = (...args: any[]) => { capturedLogs.push(args.map(a => String(a?.message ?? a)).join(' ')); };

  try {
    await assert.rejects(
      () => client.connect({ uri: `http://127.0.0.1:${port}/sse`, type: 'sse', connectionKey: 'sse401:1', headers: { Authorization: `Bearer ${secretEcho}` } }),
      (err: any) => {
        assert.equal(String(err?.message || '').includes(secretEcho), false);
        assert.equal(err?.code, 401);
        return true;
      },
    );
    assert.equal(capturedLogs.some(m => m.includes(secretEcho)), false);
    assert.equal((client as any).activeTransport, null);
    assert.equal((client as any).activePlugin, null);
    assert.equal(classifyMcpError(new Error(`Error POSTing to endpoint (HTTP 401): ${secretEcho}`)).isAuthError, true);
  } finally {
    console.error = origError;
    console.warn = origWarn;
    await client.disconnect().catch(() => {});
    for (const s of streams) s.end();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
