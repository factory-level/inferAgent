// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import assert from 'node:assert/strict';
import test from 'node:test';
import { RpcStub, RpcTarget } from 'capnweb';
import { createInferosGatekeeper } from '../src/providers/inferos/gatekeeper.ts';

const config = {
  origin: 'http://localhost:37987',
  token: 'synthetic-session-token-'.repeat(3),
  userId: 'synthetic-owner',
  workspaceId: 'a'.repeat(64),
  gadgetId: 0,
};
function fixture() {
  const state = {
    userId: config.userId,
    calls: 0,
    opened: 0,
    denied: false,
    origins: [] as unknown[],
  };
  class Bridge extends RpcTarget {
    async listTools(connection: string) {
      assert.ok(['inferlab', 'infercrm'].includes(connection));
      return [{ name: 'read_record', inputSchema: { type: 'object' } }];
    }
    async callTool(
      connection: string,
      name: string,
      input: Record<string, unknown>,
      origin?: { runId: string; callId: string },
    ) {
      state.calls++;
      state.origins.push(origin);
      assert.equal(connection, 'infercrm');
      assert.equal(name, 'create_record');
      assert.deepEqual(input, { name: 'Synthetic' });
      if (state.denied) throw new Error('Source access refused');
      return { status: 'pending', actionId: 7 };
    }
    async getActionResult(connection: string, id: number) {
      assert.equal(connection, 'infercrm');
      assert.equal(id, 7);
      return { status: 'failed', message: 'Outcome unknown; do not retry.' };
    }
  }
  class Gadget extends RpcTarget {
    async connectToGadget() {
      return new RpcStub(new Bridge());
    }
  }
  class Workspace extends RpcTarget {
    async getGadget(id: number) {
      assert.equal(id, config.gadgetId);
      return new RpcStub(new Gadget());
    }
  }
  class User extends RpcTarget {
    async whoami() {
      return { id: state.userId };
    }
    async openWorkspace(id: string) {
      assert.equal(id, config.workspaceId);
      state.opened++;
      return new RpcStub(new Workspace());
    }
  }
  class Api extends RpcTarget {
    async connectGadget(): Promise<never> {
      throw new Error('A sign-in token never presents a connection key.');
    }
    async authenticate(token: string) {
      assert.equal(token, config.token);
      return new RpcStub(new User());
    }
  }
  const tools = createInferosGatekeeper(JSON.stringify(config), (endpoint) => {
    assert.equal(endpoint, 'ws://localhost:37987/api');
    return new RpcStub(new Api());
  })!;
  return { state, tools };
}

test('Gatekeeper bridge pins the owner, workspace and Gadget without exposing credentials', async () => {
  const { tools, state } = fixture();
  const servers = await tools.servers();
  assert.equal(servers.length, 2);
  assert.equal(JSON.stringify(servers).includes(config.token), false);
  state.userId = 'another-user';
  const before = state.opened;
  await assert.rejects(tools.servers(), /different user/);
  assert.equal(state.opened, before);
});

test('Gatekeeper bridge preserves pending and uncertain outcomes and never retries writes', async () => {
  const { tools, state } = fixture();
  const signal = new AbortController().signal;
  const pending = await tools.call(
    'inferos:infercrm',
    'create_record',
    { name: 'Synthetic' },
    signal,
  );
  assert.deepEqual((pending as { result: unknown }).result, { status: 'pending', actionId: 7 });
  const result = await tools.call(
    'inferos:infercrm',
    '__inferos_action_result',
    { actionId: 7 },
    signal,
  );
  assert.deepEqual((result as { result: unknown }).result, {
    status: 'failed',
    message: 'Outcome unknown; do not retry.',
  });
  state.denied = true;
  await assert.rejects(
    tools.call('inferos:infercrm', 'create_record', { name: 'Synthetic' }, signal),
    /Source access refused/,
  );
  assert.equal(state.calls, 2);
  assert.deepEqual(state.origins, [undefined, undefined]);
  await assert.rejects(tools.call('inferos:another', 'create_record', {}, signal));
  assert.equal(state.calls, 2);
});

test('a call relays the agent run and tool call it belongs to', async () => {
  const { tools, state } = fixture();
  const origin = { runId: 'agent-run-1', callId: 'call-1' };
  await tools.call('inferos:infercrm', 'create_record', { name: 'Synthetic' }, undefined, origin);
  assert.deepEqual(state.origins, [origin]);
});

test('stopped work cannot open a Gatekeeper session', async () => {
  const { tools, state } = fixture();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(tools.servers(controller.signal));
  assert.equal(state.opened, 0);
});

test('Gatekeeper management preserves the bound central Space and native workspace', () => {
  const spaceId = '00000000-0000-4000-8000-00000000c200';
  const tools = createInferosGatekeeper(JSON.stringify({ ...config, spaceId }));
  assert.equal(
    tools?.managementUrl,
    `${config.origin}/workspace/${config.workspaceId}?space=${spaceId}`,
  );
  assert.equal(tools?.managementUrl.includes(config.token), false);
  assert.equal(
    tools?.connectionsUrl,
    `${tools?.managementUrl}&w=${config.gadgetId}&showConnections=true`,
  );
  const direct = createInferosGatekeeper(JSON.stringify({ ...config, gadgetId: 42 }));
  assert.equal(
    direct?.connectionsUrl,
    `${config.origin}/workspace/${config.workspaceId}?w=42&showConnections=true`,
  );
  assert.throws(() => createInferosGatekeeper(JSON.stringify({ ...config, spaceId: 'foreign' })));
});

test('a connection key reaches the Gadget directly, without a sign-in session', async () => {
  const key = `${config.workspaceId}:${'b'.repeat(64)}`;
  const { token: _token, ...keyed } = config;
  const presented: string[] = [];
  let reaches = {
    workspaceId: config.workspaceId,
    gadgetId: config.gadgetId,
    connectedAs: { id: config.userId },
  };
  class Bridge extends RpcTarget {
    async listTools() {
      return [{ name: 'read_record', inputSchema: { type: 'object' } }];
    }
  }
  class Gadget extends RpcTarget {
    async getMetadata() {
      return reaches;
    }
    async connectToGadget() {
      return new RpcStub(new Bridge());
    }
  }
  class Api extends RpcTarget {
    async connectGadget(value: string) {
      presented.push(value);
      return new RpcStub(new Gadget());
    }
    async authenticate(): Promise<never> {
      throw new Error('A connection key never signs in.');
    }
  }
  const tools = createInferosGatekeeper(
    JSON.stringify({ ...keyed, connectionKey: key }),
    () => new RpcStub(new Api()),
  )!;
  assert.equal((await tools.servers()).length, 2);
  assert.deepEqual(presented, [key, key]);
  assert.equal(JSON.stringify(await tools.servers()).includes(key), false);
  assert.equal(tools.managementUrl.includes(key), false);
  assert.equal(tools.connectionsUrl?.includes(key), false);

  // A key that opens another Gadget or person lists nothing.
  reaches = { ...reaches, gadgetId: config.gadgetId + 1 };
  await assert.rejects(tools.servers(), /opens a different Gadget/);
  reaches = { ...reaches, gadgetId: config.gadgetId, connectedAs: { id: 'someone-else' } };
  await assert.rejects(tools.servers(), /different user/);
});

test('the configuration holds exactly one credential, and a key of its own workspace', () => {
  const key = `${config.workspaceId}:${'b'.repeat(64)}`;
  const { token: _token, ...keyed } = config;
  assert.throws(() => createInferosGatekeeper(JSON.stringify(keyed)));
  assert.throws(() => createInferosGatekeeper(JSON.stringify({ ...config, connectionKey: key })));
  assert.throws(() =>
    createInferosGatekeeper(
      JSON.stringify({ ...keyed, connectionKey: `${'c'.repeat(64)}:${'b'.repeat(64)}` }),
    ),
  );
  assert.ok(createInferosGatekeeper(JSON.stringify({ ...keyed, connectionKey: key })));
});
