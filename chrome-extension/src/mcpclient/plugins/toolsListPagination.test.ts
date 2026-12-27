import test from 'node:test';
import assert from 'node:assert/strict';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { listAllTools, MAX_TOOLS_LIST_PAGES } from './listAllTools.js';
import { SSEPlugin } from './sse/SSEPlugin.js';
import { StreamableHttpPlugin } from './streamable-http/StreamableHttpPlugin.js';
import { WebSocketPlugin } from './websocket/WebSocketPlugin.js';

function makeMockClient(handler: (params?: { cursor?: string }) => Promise<any>): Client {
  return {
    getServerCapabilities: () => ({ tools: {} }),
    listTools: handler,
  } as unknown as Client;
}

function makeConnectedPlugin(ctor: new () => any) {
  const plugin = new ctor();
  (plugin as any).transport = {};
  return plugin;
}

const pluginFactories = [
  { name: 'SSEPlugin', create: () => makeConnectedPlugin(SSEPlugin), swallowsToolsError: false },
  { name: 'StreamableHttpPlugin', create: () => makeConnectedPlugin(StreamableHttpPlugin), swallowsToolsError: false },
  { name: 'WebSocketPlugin', create: () => makeConnectedPlugin(WebSocketPlugin), swallowsToolsError: false },
];

for (const { name, create, swallowsToolsError } of pluginFactories) {
  test(`${name}: collects all pages across nextCursor`, async () => {
    const calls: Array<{ cursor?: string } | undefined> = [];
    const client = makeMockClient(async params => {
      calls.push(params);
      if (!params?.cursor) {
        return { tools: [{ name: 'tool_a' }, { name: 'tool_b' }], nextCursor: 'c2' };
      }
      if (params.cursor === 'c2') {
        return { tools: [{ name: 'tool_c' }], nextCursor: 'c3' };
      }
      return { tools: [{ name: 'tool_d' }] };
    });

    const plugin = create();
    const primitives = await plugin.getPrimitives(client);
    assert.deepEqual(
      primitives.map((p: any) => p.value.name),
      ['tool_a', 'tool_b', 'tool_c', 'tool_d'],
    );
    assert.deepEqual(calls, [undefined, { cursor: 'c2' }, { cursor: 'c3' }]);
  });

  test(`${name}: single page without nextCursor returns normally`, async () => {
    const client = makeMockClient(async () => ({
      tools: [{ name: 'only_tool' }],
    }));
    const plugin = create();
    const primitives = await plugin.getPrimitives(client);
    assert.deepEqual(
      primitives.map((p: any) => p.value.name),
      ['only_tool'],
    );
  });

  test(`${name}: page 2 failure publishes zero tools`, async () => {
    const client = makeMockClient(async params => {
      if (!params?.cursor) {
        return { tools: [{ name: 'partial_tool' }], nextCursor: 'c2' };
      }
      throw new Error('page 2 boom');
    });
    const plugin = create();
    if (swallowsToolsError) {
      const primitives = await plugin.getPrimitives(client);
      assert.equal(primitives.length, 0);
    } else {
      await assert.rejects(() => plugin.getPrimitives(client), /page 2 boom/);
    }
  });

  test(`${name}: malformed page missing tools array publishes zero tools`, async () => {
    const client = makeMockClient(async params => {
      if (!params?.cursor) {
        return { tools: [{ name: 'partial_tool' }], nextCursor: 'c2' };
      }
      return { nextCursor: undefined };
    });
    const plugin = create();
    if (swallowsToolsError) {
      const primitives = await plugin.getPrimitives(client);
      assert.equal(primitives.length, 0);
    } else {
      await assert.rejects(() => plugin.getPrimitives(client), /missing tools array/);
    }
  });

  test(`${name}: invalid non-string nextCursor publishes zero tools`, async () => {
    const client = makeMockClient(async () => ({
      tools: [{ name: 'partial_tool' }],
      nextCursor: 12345,
    }));
    const plugin = create();
    if (swallowsToolsError) {
      const primitives = await plugin.getPrimitives(client);
      assert.equal(primitives.length, 0);
    } else {
      await assert.rejects(() => plugin.getPrimitives(client), /nextCursor must be a string/);
    }
  });

  test(`${name}: duplicate cursor throws and publishes zero tools`, async () => {
    const client = makeMockClient(async params => {
      if (!params?.cursor) {
        return { tools: [{ name: 't1' }], nextCursor: 'loop' };
      }
      return { tools: [{ name: 't2' }], nextCursor: 'loop' };
    });
    const plugin = create();
    if (swallowsToolsError) {
      const primitives = await plugin.getPrimitives(client);
      assert.equal(primitives.length, 0);
    } else {
      await assert.rejects(() => plugin.getPrimitives(client), /Duplicate tools\/list pagination cursor/);
    }
  });

  test(`${name}: exceeding MAX_TOOLS_LIST_PAGES throws and publishes zero tools`, async () => {
    let idx = 0;
    const client = makeMockClient(async () => {
      idx += 1;
      return { tools: [{ name: `t_${idx}` }], nextCursor: `c_${idx}` };
    });
    const plugin = create();
    if (swallowsToolsError) {
      const primitives = await plugin.getPrimitives(client);
      assert.equal(primitives.length, 0);
    } else {
      await assert.rejects(() => plugin.getPrimitives(client), /exceeded maximum page limit/);
    }
    assert.equal(idx, MAX_TOOLS_LIST_PAGES);
  });
}

test('listAllTools handles empty string nextCursor as terminal page', async () => {
  const client = makeMockClient(async () => ({
    tools: [{ name: 'end_tool' }],
    nextCursor: '',
  }));
  const tools = await listAllTools(client);
  assert.deepEqual(tools.map(t => t.name), ['end_tool']);
});
