// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AddressSession, AddressTask } from '../src/ports/personal-address.ts';
import { createGatekeeperExecution } from '../src/server/gatekeeper-execution.ts';
import { createPersonalAddressServer } from '../src/server/personal-address.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test(
  'a personal native server binds the task, joins child evidence and cancels an outstanding tool',
  { timeout: 45000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'personal-gatekeeper-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const binding = {
      bindingId: randomUUID(),
      bindingGeneration: 1,
      principalId: randomUUID(),
      companyId: randomUUID(),
      spaceId: randomUUID(),
      environment: 'local' as const,
      connectionId: randomUUID(),
      generation: 2,
    };
    const server = await createPersonalAddressServer({
      binding,
      directory,
      signal: AbortSignal.timeout(25000),
    });
    t.after(() => server.close());
    const task = (): AddressTask => ({
      ...binding,
      sessionId: randomUUID(),
      turnId: randomUUID(),
      runId: randomUUID(),
      taskId: randomUUID(),
      parentRunId: randomUUID(),
      parentCallId: randomUUID(),
      expiresAt: new Date(Date.now() + 30000).toISOString(),
      question: 'Who is the primary contact for this visit?',
      input: { query: 'scheduled site', contactId: 'untrusted' },
      reads: ['location.resolve', 'visit.read', 'crm.company.read', 'crm.contact.read'],
    });
    let allowed = true;
    let missingPrimary = false;
    let invalid: 'call' | 'location' | 'company' | 'revision' | 'route' | undefined;
    let reads = 0;
    const session: AddressSession = {
      signal: new AbortController().signal,
      async authorize() {
        if (!allowed) throw new Error('revoked');
      },
      async read({ input, ...call }) {
        reads++;
        const values = {
          'location.resolve': { site: { id: 'site', revision: 'site-rev', projectId: 'project' } },
          'visit.read': {
            id: 'visit',
            locationId: invalid === 'location' ? 'other' : 'site',
            revision: 1,
            locationRevision: invalid === 'revision' ? 'old-site-rev' : 'site-rev',
            projectId: 'project',
            plannedStart: '2026-12-30T12:30:00Z',
          },
          'roads.read': { networkId: 'roads', revision: 2 },
          'knowledge.read': { sectionId: 'procedure', revision: 1 },
          'route.compute': {
            networkId: 'roads',
            roadRevision: invalid === 'route' ? 1 : 2,
            locationId: 'site',
            visitId: 'visit',
            visitRevision: 1,
            appointment: '2026-12-30T12:30:00Z',
          },
          'crm.company.read': {
            instanceId: 'crm',
            crmCompanyId: 'company',
            revision: 1,
            relationshipRevision: 2,
            primaryContactId: missingPrimary ? null : 'primary',
          },
          'crm.contact.read': {
            instanceId: 'crm',
            crmCompanyId: invalid === 'company' ? 'other' : 'company',
            revision: 1,
            companyRevision: 1,
            relationshipRevision: 2,
            contactId: 'primary',
            displayName: 'Synthetic',
          },
        };
        if (call.operation === 'crm.company.read')
          assert.deepEqual(input, { locationId: 'site', visitId: 'visit' });
        if (call.operation === 'crm.contact.read')
          assert.deepEqual(input, {
            locationId: 'site',
            visitId: 'visit',
            relationshipRevision: 2,
          });
        return {
          ...call,
          callId: invalid === 'call' ? randomUUID() : call.callId,
          decisionId: randomUUID(),
          readAt: new Date().toISOString(),
          revision: 1,
          value: values[call.operation as keyof typeof values],
        };
      },
    };
    await assert.rejects(server.run({ ...task(), principalId: randomUUID() }, session));
    await assert.rejects(server.run({ ...task(), bindingGeneration: 2 }, session));
    await assert.rejects(server.run({ ...task(), reads: ['visit.reschedule' as never] }, session));
    await assert.rejects(server.run({ ...task(), expiresAt: new Date(0).toISOString() }, session));
    allowed = false;
    await assert.rejects(server.run(task(), session), /revoked/);
    assert.equal(reads, 0);
    allowed = true;
    for (invalid of ['call', 'location', 'company', 'revision'] as const) {
      await assert.rejects(server.run(task(), session), { code: 'invalid_result' });
    }
    const route: AddressTask = {
      ...task(),
      reads: ['location.resolve', 'visit.read', 'roads.read', 'route.compute'],
    };
    invalid = 'route';
    await assert.rejects(server.run(route, session), { code: 'invalid_result' });
    invalid = undefined;
    const trip = await server.run(
      { ...route, taskId: randomUUID(), turnId: randomUUID(), runId: randomUUID() },
      session,
    );
    assert.equal(trip.children.length, 4);
    const withOutage = (
      operation: string,
      overrides: Record<string, unknown> = {},
    ): AddressSession => ({
      ...session,
      async read(call) {
        if (call.operation !== operation) return session.read(call);
        return {
          operation,
          taskId: call.taskId,
          runId: call.runId,
          callId: call.callId,
          decisionId: randomUUID(),
          readAt: new Date().toISOString(),
          unavailable: true,
          reason: 'source_error',
          ...overrides,
        };
      },
    });
    for (const outage of [
      'roads.read',
      'route.compute',
      'crm.contact.read',
      'knowledge.read',
    ] as const) {
      const plan: AddressTask = {
        ...task(),
        reads: [...route.reads, 'knowledge.read', 'crm.company.read', 'crm.contact.read'],
      };
      const result = await server.run(plan, withOutage(outage));
      const child = result.children.find((item) => item.operation === outage);
      assert.ok(
        child && 'unavailable' in child && child.unavailable && child.reason === 'source_error',
      );
      assert.ok(!('denied' in child) && !('revision' in child));
      assert.equal(child.taskId, plan.taskId);
      assert.equal(child.runId, plan.runId);
      assert(!Object.hasOwn(result.values, outage));
      assert(Object.hasOwn(result.values, 'visit.read'));
      assert(Object.hasOwn(result.values, 'crm.company.read'));
      assert.equal(Object.hasOwn(result.values, 'crm.contact.read'), outage !== 'crm.contact.read');
      assert.equal(
        result.children.some((item) => item.operation === 'route.compute'),
        outage !== 'roads.read',
      );
    }
    for (const invalidSession of [
      withOutage('visit.read'),
      withOutage('crm.contact.read', { denied: true }),
      withOutage('crm.contact.read', { reason: 'authority_error' }),
      withOutage('crm.contact.read', { revision: 'forged', value: {} }),
      withOutage('crm.contact.read', { callId: randomUUID() }),
    ])
      await assert.rejects(server.run(task(), invalidSession), { code: 'invalid_result' });
    missingPrimary = true;
    const unresolved = await server.run(task(), session);
    assert.equal(unresolved.children.length, 3);
    assert(!Object.hasOwn(unresolved.values, 'crm.contact.read'));
    missingPrimary = false;
    const stopped = new AbortController();
    const started = deferred();
    const delayed = deferred();
    const pending = server.run(task(), {
      ...session,
      signal: stopped.signal,
      async read(call) {
        started.resolve();
        await delayed.promise;
        return session.read(call);
      },
    });
    await started.promise;
    stopped.abort();
    await assert.rejects(pending);
    delayed.resolve();
    await server.health();
    const selected = task();
    const result = await server.run(selected, session);
    assert.equal(result.taskId, selected.taskId);
    assert.deepEqual(
      result.children.map((c) => c.operation),
      selected.reads,
    );
    assert.equal(new Set(result.children.map((c) => c.callId)).size, 4);
    assert.ok(
      result.children.every((c) => c.runId === selected.runId && c.taskId === selected.taskId),
    );
    assert.equal((result.values['crm.contact.read'] as { contactId: string }).contactId, 'primary');
  },
);

test('native Gatekeeper approvals preserve exact inputs, recheck admission and expire across restart', async () => {
  let allowed = true;
  const calls: unknown[] = [];
  const tools = {
    managementUrl: 'http://localhost:37987',
    servers: async () => [],
    call: async (...args: unknown[]) => {
      calls.push(args);
      return { result: { status: 'pending', actionId: 2 } };
    },
  };
  const admit = async () => {
    if (!allowed) throw new Error('Central admission revoked');
  };
  const execution = createGatekeeperExecution(tools, admit);
  const request = execution.prepare({
    connectionId: 'inferos:infercrm',
    tool: 'crm_company_create',
    input: { name: 'Synthetic' },
  });
  await execution.validate(request);
  assert.deepEqual(await execution.execute(request), {
    result: { status: 'pending', actionId: 2 },
  });
  assert.deepEqual(calls[0], [
    'inferos:infercrm',
    'crm_company_create',
    { name: 'Synthetic' },
    undefined,
    undefined,
  ]);
  allowed = false;
  await assert.rejects(execution.execute(request), /revoked/);
  allowed = true;
  await assert.rejects(
    createGatekeeperExecution(tools, admit).execute(request),
    /fresh native approval/,
  );
  await assert.rejects(
    execution.execute({ ...request, connectionId: 'legacy-app' }),
    /fresh native approval/,
  );
  assert.equal(calls.length, 1);
});

test('a captured call relays its run and call to inferOS as a label, and still delegates', async () => {
  const calls: unknown[][] = [];
  const delegated: string[] = [];
  const tools = {
    managementUrl: 'http://localhost:37987',
    servers: async () => [],
    call: async (...args: unknown[]) => {
      calls.push(args);
      return { result: { status: 'ok' } };
    },
  };
  const run = {
    runId: 'agent-run-1',
    delegate: () => undefined,
    delegated: (callId: string, status: string) => delegated.push(`${callId}:${status}`),
  };
  const capture = { current: () => ({ run, callId: 'call-1' }) } as unknown as Parameters<
    typeof createGatekeeperExecution
  >[2];
  const execution = createGatekeeperExecution(tools, async () => {}, capture);
  const request = execution.prepare({
    connectionId: 'inferos:infercrm',
    tool: 'crm_read',
    input: {},
  });
  await execution.execute(request);
  assert.deepEqual(calls[0]!.at(-1), { runId: 'agent-run-1', callId: 'call-1' });
  assert.deepEqual(delegated, ['call-1:succeeded']);
});

test(
  'managed discovery persists widget previews and pending program actions in authenticated chat',
  {
    skip: !process.env.TEST_DATABASE_URL,
    timeout: 90_000,
  },
  async (t) => {
    const { randomUUID } = await import('node:crypto');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { setTimeout: delay } = await import('node:timers/promises');
    const { default: pg } = await import('pg');
    const { fakeComputer, fakeWorkspace } = await import('./runtime-fixtures.ts');
    const { createIntegrationFixture } = await import('../scripts/e2e-fixtures.ts');
    const connectedOrigin = process.env.INFERAGENT_DISCOVERY_CENTRAL_ORIGIN;
    const connectedQuery = process.env.INFERAGENT_DISCOVERY_CENTRAL_QUERY;
    if (connectedOrigin) assert.equal(new URL(connectedOrigin).hostname, '127.0.0.1');
    const realFetch = globalThis.fetch;
    const suffix = randomUUID().replaceAll('-', '').slice(0, 16);
    const schema = `test_discovery_chat_${suffix}`;
    const bossSchema = `test_discovery_boss_${suffix}`;
    const admin = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
    await admin.query(`CREATE SCHEMA ${schema}`);
    const root = await mkdtemp(join(tmpdir(), 'inferagent-discovery-chat-'));
    const database = new URL(process.env.TEST_DATABASE_URL!);
    database.searchParams.set('options', `-c search_path=${schema}`);
    const { createServer } = await import('node:net');
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const address = probe.address();
    assert.ok(address && typeof address !== 'string');
    const browserPort = address.port;
    await new Promise<void>((resolve, reject) =>
      probe.close((error) => (error ? reject(error) : resolve())),
    );
    const environment = {
      DATABASE_URL: database.href,
      PGBOSS_SCHEMA: bossSchema,
      NOD_DATA_ROOT: root,
      NODE_ENV: 'development',
      NOD_ENVIRONMENT: 'development',
      INFERLAB_AUTH_ORIGIN: 'http://localhost:3000',
      INFERLAB_SPACE_ID:
        process.env.INFERAGENT_DISCOVERY_SPACE_ID ?? '00000000-0000-4000-8000-000000000011',
      NOD_PUBLIC_URL: `http://127.0.0.1:${browserPort}`,
      PORT: String(browserPort),
    };
    const previous = Object.fromEntries(
      Object.keys(environment).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, environment);
    t.after(async () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await admin.query(
        `DROP SCHEMA IF EXISTS ${bossSchema} CASCADE; DROP SCHEMA ${schema} CASCADE`,
      );
      await admin.end();
      await rm(root, { recursive: true, force: true });
    });
    let admitted = true;
    const preview = {
      kind: 'image',
      mimeType: 'image/png',
      base64:
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=',
      label: 'Published template preview',
    };
    const nativeCalls: Array<{ name: string; input: Record<string, unknown> }> = [];
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = new URL(String(input));
      assert.equal(url.origin, environment.INFERLAB_AUTH_ORIGIN);
      if (url.pathname === '/auth/token')
        return Response.json({ token: 'synthetic-access', refreshToken: 'synthetic-refresh' });
      if (url.pathname === '/inferagent/admission')
        return Response.json({ admitted }, { status: admitted ? 200 : 403 });
      if (
        connectedOrigin &&
        url.searchParams.get('id') === 'project/board-summary' &&
        ['/knowledge/discovery-preview', '/knowledge/discovery-open'].includes(url.pathname)
      )
        return realFetch(connectedOrigin + url.pathname + url.search);
      if (url.pathname === '/knowledge/discovery-preview') {
        if (url.searchParams.get('id') === 'synthetic-report')
          return Response.json({ kind: 'unavailable', reason: 'not_supported' });
        assert.equal(url.searchParams.get('id'), 'inferos.blueprint:report-widget');
        assert.equal(url.searchParams.get('type'), 'widget_definition');
        return Response.json(preview);
      }
      if (url.pathname === '/knowledge/discovery-open') {
        const widget = url.searchParams.get('id') === 'inferos.blueprint:report-widget';
        return Response.json({
          kind: 'address',
          address: widget
            ? 'inferops://acme.field/inferos/blueprint/report-widget'
            : 'inferops://acme.field/inferos/gadget/report',
          destination: widget ? 'blueprint' : 'gadget',
          revision: 1,
        });
      }
      if (url.pathname === '/resources/resolve') {
        const widget = url.searchParams.get('destination') === 'blueprint';
        return Response.json({
          v: 1,
          descriptor: {},
          destination: widget ? 'blueprint' : 'gadget',
          href: widget
            ? 'http://localhost:9187/open/blueprint?ref=report-widget'
            : 'http://localhost:9187/open/gadget?ref=report',
        });
      }
      throw new Error(`Unexpected synthetic central path: ${url.pathname}`);
    });
    const { createApplication } = await import('../src/server/composition.ts');
    const { pool } = await import('../src/server/db.ts');
    const tools = ['search_discovery', 'run_report'].map((name) => ({
      name,
      description: name,
      inputSchema: { type: 'object', properties: {}, additionalProperties: true },
    }));
    const handled = new Set<string>();
    const application = await createApplication(
      {
        gatekeeper: {
          managementUrl: 'http://localhost:9187/workspace/synthetic',
          servers: async () => [
            {
              connectionId: 'inferos:inferlab',
              pathId: 'inferlab',
              service: 'inferlab',
              name: 'inferlab',
              accountName: 'Synthetic managed account',
              tools,
            },
          ],
          call: async (connectionId, name, input) => {
            assert.equal(connectionId, 'inferos:inferlab');
            nativeCalls.push({ name, input });
            if (name === 'search_discovery') {
              if (connectedOrigin && input.query === connectedQuery) {
                assert.equal(input.host, 'inferagent');
                const response = await realFetch(`${connectedOrigin}/__fixture/discovery-mcp`, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify(input),
                });
                assert.equal(response.status, 200);
                const body = await response.json();
                assert.ok(body.result && !body.error && !body.result.isError);
                return {
                  result: body.result.structuredContent ?? JSON.parse(body.result.content[0].text),
                };
              }
              assert.deepEqual(input, { query: 'export report', host: 'inferagent' });
              return {
                result: {
                  hits: [
                    {
                      title: 'Export report',
                      target: { type: 'discovery_entry', id: 'synthetic-report', revision: 1 },
                    },
                    {
                      title: 'Report widget',
                      target: {
                        type: 'widget_definition',
                        id: 'inferos.blueprint:report-widget',
                        revision: 1,
                      },
                    },
                  ],
                },
              };
            }
            if (name === 'run_report') {
              assert.deepEqual(input, { programId: 'synthetic-report', format: 'csv' });
              return { result: { status: 'pending', actionId: 7 } };
            }
            assert.equal(name, '__inferos_action_result');
            assert.deepEqual(input, { actionId: 7 });
            return { result: { status: 'pending', actionId: 7 } };
          },
        },
        agent: {
          async open(options) {
            return {
              resumed: false,
              abort() {},
              dispose() {},
              async prompt() {
                if (!handled.has(options.turnId)) {
                  handled.add(options.turnId);
                  const execute = async (suffix: string, input: Record<string, unknown>) => {
                    const tool = options.tools.find((tool) => tool.name.endsWith(suffix));
                    assert.ok(tool, `Missing managed tool ${suffix}`);
                    const result = await tool.execute(input);
                    const text = result.content.find((block) => block.type === 'text');
                    assert.ok(text && text.type === 'text');
                    assert.match(text.text, /^<untrusted_tool_result /);
                    assert.ok(text.text.endsWith('\n</untrusted_tool_result>'));
                    return JSON.parse(
                      text.text.slice(
                        text.text.indexOf('\n\n') + 2,
                        text.text.lastIndexOf('\n</untrusted_tool_result>'),
                      ),
                    );
                  };
                  const found = await execute('__search_discovery', {
                    query: 'export report',
                    host: 'inferagent',
                  });
                  const hit = found.result.hits[0];
                  const widget = found.result.hits[1];
                  const connected = connectedOrigin
                    ? await execute('__search_discovery', {
                        query: connectedQuery,
                        host: 'inferagent',
                      })
                    : null;
                  const connectedHit = connected?.result.hits.find(
                    (item: { target: { id: string } }) =>
                      item.target.id === 'project/board-summary',
                  );
                  if (connectedOrigin) assert.ok(connectedHit);
                  const send = options.tools.find((tool) => tool.name === 'send_message');
                  assert.ok(send);
                  await send.execute({
                    text: 'Found the report program.',
                    intent: 'update',
                    presentation: {
                      version: 1,
                      type: 'items',
                      title: 'Available program',
                      sources: [],
                      items: [
                        {
                          title: hit.title,
                          resource: {
                            kind: 'program',
                            source: 'InferOS',
                            reference: { type: hit.target.type, id: hit.target.id },
                          },
                        },
                        {
                          title: widget.title,
                          resource: {
                            kind: 'widget',
                            source: 'InferOS',
                            reference: { type: widget.target.type, id: widget.target.id },
                          },
                        },
                        ...(connectedHit
                          ? [
                              {
                                title: connectedHit.title,
                                sub: connectedHit.excerpt,
                                resource: {
                                  kind: 'widget',
                                  source: 'InferOps',
                                  reference: {
                                    type: connectedHit.target.type,
                                    id: connectedHit.target.id,
                                  },
                                },
                              },
                            ]
                          : []),
                      ],
                    },
                  });
                  const pending = await execute('__run_report', {
                    programId: hit.target.id,
                    format: 'csv',
                  });
                  assert.equal(pending.result.status, 'pending');
                  await send.execute({
                    text: 'The native action needs review.',
                    intent: 'final',
                    presentation: {
                      version: 1,
                      type: 'items',
                      title: 'Review program action',
                      sources: [],
                      items: [
                        {
                          title: hit.title,
                          resource: {
                            kind: 'program',
                            source: 'InferOS',
                            approval: {
                              connectionId: 'inferos:inferlab',
                              actionId: pending.result.actionId,
                            },
                          },
                        },
                      ],
                    },
                  });
                }
                options.onEvent({ type: 'final', text: 'Native review is available.' });
              },
            };
          },
          dispose() {},
        },
        trustModel: 'llm',
        trustCurator: {
          id: 'fixture',
          configured: true,
          curate: async () => ({ run: true, source: 'message:0', terms: [] }),
        },
        memoryCurator: { id: 'fixture', configured: false, curate: async () => ({}) },
        computer: fakeComputer(),
        workspace: fakeWorkspace(),
        integrations: createIntegrationFixture(environment.NOD_PUBLIC_URL).provider,
        speech: {
          id: 'fixture',
          configured: false,
          synthesize: async () => ({
            bytes: Buffer.alloc(0),
            mimeType: 'audio/mpeg',
            fileName: 'unused.mp3',
          }),
        },
        keyStore: { id: 'fixture', configured: true, getKey: async () => Buffer.alloc(32, 7) },
        model: { provider: 'fixture', name: 'fixture', configured: true },
        analytics: { capture() {}, shutdown: async () => {} },
      },
      { channels: false, heartbeat: false, rateLimit: false },
    );
    if (process.env.INFERAGENT_CHAT_BROWSER_SCRIPT && process.env.INFERAGENT_CHAT_BROWSER_DIST) {
      await application.app.register((await import('@fastify/static')).default, {
        root: process.env.INFERAGENT_CHAT_BROWSER_DIST,
        index: 'index.html',
        wildcard: false,
      });
      await application.app.listen({ host: '127.0.0.1', port: browserPort });
    }
    try {
      const headers = {
        host: new URL(environment.NOD_PUBLIC_URL).host,
        origin: environment.NOD_PUBLIC_URL,
        cookie: '',
      };
      const signIn = async () => {
        const login = await application.app.inject({ url: '/auth/inferlab', headers });
        assert.equal(login.statusCode, 302, login.body);
        const state = new URL(String(login.headers.location)).searchParams.get('state');
        const callback = await application.app.inject({
          url: `/auth/callback?code=synthetic-code&state=${state}`,
          headers: { ...headers, cookie: String(login.headers['set-cookie']).split(';')[0]! },
        });
        assert.equal(callback.statusCode, 200, callback.body);
        const cookies = callback.headers['set-cookie'];
        const cookie = (Array.isArray(cookies) ? cookies : [String(cookies)]).find((value) =>
          value.startsWith(`inferlab-nod-${browserPort}=`),
        );
        assert.ok(cookie);
        return cookie.split(';')[0]!;
      };
      headers.cookie = await signIn();
      const request = (url: string) => application.app.inject({ url, headers });
      const sent = await application.app.inject({
        method: 'POST',
        url: '/api/messages',
        headers,
        payload: { text: 'Find the report program and prepare its CSV run for native review.' },
      });
      assert.equal(sent.statusCode, 200, sent.body);
      let completed = false;
      for (let attempt = 0; attempt < 300; attempt++) {
        const row = (
          await pool.query('SELECT status,error FROM turns WHERE id=$1', [sent.json().turnId])
        ).rows[0];
        assert.notEqual(row?.status, 'failed', row?.error);
        if (row?.status === 'succeeded') {
          completed = true;
          break;
        }
        await delay(30);
      }
      assert.equal(completed, true);
      const messages = (await request('/api/messages')).json().messages;
      const cards = messages.filter(
        (message: { presentation?: { type: string } }) => message.presentation?.type === 'items',
      );
      assert.equal(cards.length, 2);
      const { createElement } = await import('react');
      const { renderToStaticMarkup } = await import('react-dom/server');
      const { Items } = await import('../src/web/components/presentation-cards.tsx');
      const { presentationSchema, presentationChoices, presentationPick } =
        await import('../src/shared/presentation.ts');
      const rendered = cards.map((card: { presentation: unknown }) => {
        const visual = presentationSchema.parse(card.presentation);
        assert.equal(visual.type, 'items');
        if (visual.type !== 'items') throw new Error('Expected a persisted resource card.');
        assert.deepEqual(presentationChoices(visual), []);
        assert.equal(
          presentationPick({ ...visual, pick: { question: 'Choose a resource' } }),
          undefined,
        );
        const mixed = {
          ...visual,
          items: [...visual.items, { title: 'Related note', sub: 'Report context' }],
        };
        assert.deepEqual(presentationChoices(mixed), []);
        const mixedMarkup = renderToStaticMarkup(createElement(Items, { visual: mixed }));
        assert.match(mixedMarkup, /Related note/);
        assert.match(
          mixedMarkup,
          visual.items[0].resource?.approval
            ? /Review in InferOS Export report/
            : /Open Export report/,
        );
        if (visual.items.length === 2)
          assert.equal(
            presentationChoices({
              ...visual,
              items: visual.items.map(({ resource: _resource, ...item }) => item),
            }).length,
            2,
          );
        return renderToStaticMarkup(createElement(Items, { visual }));
      });
      assert.match(rendered[0], /Open Export report/);
      assert.match(rendered[0], /Open template Report widget/);
      assert.match(rendered[1], /Review in InferOS Export report/);
      assert.match(rendered[1], /Headless program/);

      const resource = cards[0].presentation.items[0].resource;
      assert.deepEqual(resource.reference, { type: 'discovery_entry', id: 'synthetic-report' });
      assert.equal(
        (await request('/api/discovery/open?' + new URLSearchParams(resource.reference)))
          .statusCode,
        200,
      );
      const widget = cards[0].presentation.items[1].resource;
      assert.deepEqual(widget.reference, {
        type: 'widget_definition',
        id: 'inferos.blueprint:report-widget',
      });
      const widgetQuery = new URLSearchParams(widget.reference);
      const widgetOpening = await request('/api/discovery/open?' + widgetQuery);
      assert.equal(widgetOpening.statusCode, 200, widgetOpening.body);
      assert.deepEqual(widgetOpening.json(), {
        kind: 'link',
        href: 'http://localhost:9187/open/blueprint?ref=report-widget',
      });
      const widgetPreview = await request('/api/discovery/preview?' + widgetQuery);
      assert.equal(widgetPreview.statusCode, 200, widgetPreview.body);
      assert.deepEqual(widgetPreview.json(), preview);
      assert.equal(widgetPreview.headers['cache-control'], 'no-store');
      const approval = cards[1].presentation.items[0].resource.approval;
      assert.deepEqual(approval, { connectionId: 'inferos:inferlab', actionId: 7 });
      const review = `/api/gatekeeper/review?connectionId=${encodeURIComponent(approval.connectionId)}&actionId=${approval.actionId}`;
      assert.equal((await request(review)).statusCode, 200);
      assert.equal(nativeCalls.filter((call) => call.name === 'run_report').length, 1);
      assert.ok(!JSON.stringify(cards).includes('synthetic-access'));
      if (process.env.INFERAGENT_CHAT_BROWSER_SCRIPT) {
        await pool.query(
          'INSERT INTO account_settings (owner_id,onboarding_completed) SELECT DISTINCT owner_id,true FROM messages ON CONFLICT (owner_id) DO UPDATE SET onboarding_completed=true',
        );
        const { spawn } = await import('node:child_process');
        const browser = spawn(process.execPath, [process.env.INFERAGENT_CHAT_BROWSER_SCRIPT], {
          stdio: ['pipe', 'inherit', 'inherit'],
        });
        browser.stdin.end(
          JSON.stringify({
            cookie: headers.cookie,
            reviewCookie: await signIn(),
            origin: environment.NOD_PUBLIC_URL,
            connectedOrigin,
            connectedCookie: connectedOrigin ? await signIn() : undefined,
            spaceId: environment.INFERLAB_SPACE_ID,
          }),
        );
        const code = await new Promise((resolve, reject) => {
          browser.once('error', reject);
          browser.once('exit', resolve);
        });
        assert.equal(code, 0);
        assert.equal(nativeCalls.filter((call) => call.name === 'run_report').length, 1);
      }
      const beforeRevocation = nativeCalls.length;
      admitted = false;
      assert.equal((await request(review)).statusCode, 401);
      assert.equal((await request('/api/discovery/open?' + widgetQuery)).statusCode, 401);
      assert.equal((await request('/api/discovery/preview?' + widgetQuery)).statusCode, 401);
      assert.equal(nativeCalls.length, beforeRevocation);
      assert.equal(nativeCalls.filter((call) => call.name === 'run_report').length, 1);
    } finally {
      await application.app.close();
      await pool.end();
    }
  },
);
