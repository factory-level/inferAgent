import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import {
  assertInferlabWorkAccess,
  assertInferlabTurnAccess,
  captureInferlabTurn,
  sameInferlabTurnAccess,
  withInferlabTurn,
} from '../src/server/inferlab-auth.ts';
import { registerGatekeeperReview } from '../src/server/gatekeeper-review.ts';
import { registerLocalAccess } from '../src/server/access.ts';

const nativeOrigin = 'http://127.0.0.1:4310';
const centralOrigin = 'http://localhost:3000';
const key = 'x'.repeat(43);
const access = 'synthetic-central-access';
const refresh = 'synthetic-central-refresh';
const spaceId = '00000000-0000-4000-8000-000000000011';

function fixture(t: TestContext) {
  const state = {
    allowed: true,
    revokedTokens: new Set<string>(),
    outage: false,
    expired: false,
    exchanges: 0,
    refreshes: 0,
    admissionChecks: 0,
    challenge: '',
    discoveryCalls: [] as string[],
    nativeReads: [] as unknown[],
    nativeOutcome: { result: { status: 'pending', actionId: 7 } } as unknown,
    afterNativeRead: undefined as (() => void) | undefined,
    opened: {
      kind: 'address',
      address: 'inferops://acme.field/inferos/gadget/demo',
      destination: 'gadget',
      revision: 1,
    } as unknown,
    resolved: {
      v: 1,
      descriptor: {},
      destination: 'gadget',
      href: 'http://127.0.0.1:9187/open/gadget?ref=demo',
    } as unknown,
    preview: {
      kind: 'image',
      mimeType: 'image/png',
      base64: 'aGVsbG8=',
      label: 'Published template preview',
    } as unknown,
    discoveryStatus: 200,
    afterOpen: undefined as (() => void) | undefined,
    releaseRefresh: undefined as (() => void) | undefined,
    refreshStarted: undefined as (() => void) | undefined,
  };
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(init?.redirect, 'error');
    assert.ok(init?.signal);
    const url = new URL(String(input));
    assert.equal(url.origin, centralOrigin);
    if (state.outage) throw new Error('synthetic-central-outage');
    if (url.pathname === '/auth/token') {
      state.exchanges++;
      const body = JSON.parse(String(init?.body));
      assert.equal(body.clientId, 'inferagent');
      assert.equal(body.redirectUri, `${nativeOrigin}/auth/callback`);
      assert.equal(body.code, 'synthetic-code');
      assert.equal(
        createHash('sha256').update(body.codeVerifier).digest('base64url'),
        state.challenge,
      );
      return Response.json({
        token: state.exchanges === 1 ? access : `${access}-session-${state.exchanges}`,
        refreshToken: refresh,
      });
    }
    if (url.pathname === '/auth/refresh') {
      state.refreshes++;
      assert.deepEqual(JSON.parse(String(init?.body)), {
        refreshToken: refresh,
        transport: 'bearer',
      });
      const waiting = new Promise<void>((resolve) => {
        state.releaseRefresh = resolve;
      });
      state.refreshStarted?.();
      await waiting;
      return Response.json({ token: `${access}-rotated`, refreshToken: `${refresh}-rotated` });
    }
    if (
      url.pathname === '/knowledge/discovery-open' ||
      url.pathname === '/knowledge/discovery-preview' ||
      url.pathname === '/resources/resolve'
    ) {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('x-workspace-id'), spaceId);
      assert.ok(headers.get('authorization')?.startsWith(`Bearer ${access}`));
      assert.equal(init?.method, undefined);
      state.discoveryCalls.push(url.pathname + url.search);
      if (url.pathname === '/knowledge/discovery-preview') {
        state.afterOpen?.();
        return Response.json(state.preview);
      }
      if (url.pathname === '/knowledge/discovery-open') {
        state.afterOpen?.();
        return Response.json(state.opened, { status: state.discoveryStatus });
      }
      return Response.json(state.resolved);
    }
    assert.equal(url.pathname, '/inferagent/admission');
    state.admissionChecks++;
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('x-workspace-id'), spaceId);
    const token = headers.get('authorization');
    assert.ok(token?.startsWith(`Bearer ${access}`));
    return Response.json(
      { admitted: state.allowed },
      {
        status:
          !state.allowed || state.revokedTokens.has(token!)
            ? 403
            : state.expired && token === `Bearer ${access}`
              ? 401
              : 200,
      },
    );
  });
  const app = Fastify();
  registerLocalAccess(app, 4310, {
    key,
    origin: nativeOrigin,
    bearer: true,
    inferlab: { origin: centralOrigin, spaceId },
  });
  registerGatekeeperReview(app, {
    managementUrl: 'http://127.0.0.1:9187/workspace/synthetic',
    servers: async () => [],
    call: async (...args) => {
      state.nativeReads.push(args);
      state.afterNativeRead?.();
      return state.nativeOutcome;
    },
  });
  app.get('/api/state', () => ({ synthetic: true }));
  app.get<{ Params: { id: string } }>('/api/bind/:id', async (request) => {
    await assertInferlabWorkAccess(app);
    captureInferlabTurn(request.params.id);
    return { bound: true };
  });
  app.post('/api/action', () => ({ performed: true }));
  app.get('/api/privacy', () => ({ synthetic: true }));
  app.post('/api/webhooks/composio', () => ({ performed: true }));
  app.get('/api/apps/callback', () => ({ performed: true }));
  t.after(() => app.close());
  const request = (url: string, headers: Record<string, string> = {}) =>
    app.inject({ url, headers: { host: '127.0.0.1:4310', ...headers } });
  async function begin() {
    const response = await request('/auth/inferlab');
    assert.equal(response.statusCode, 302);
    const url = new URL(String(response.headers.location));
    assert.equal(url.origin, centralOrigin);
    assert.equal(url.pathname, '/authorize');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('prompt'), 'none');
    state.challenge = url.searchParams.get('code_challenge')!;
    return {
      path: `/auth/callback?code=synthetic-code&state=${url.searchParams.get('state')}`,
      cookie: String(response.headers['set-cookie']).split(';')[0],
    };
  }
  async function login() {
    const flow = await begin();
    const response = await request(flow.path, { cookie: flow.cookie });
    assert.equal(response.statusCode, 200);
    const raw = response.headers['set-cookie'];
    const cookies = Array.isArray(raw) ? raw : [String(raw)];
    const cookie = cookies.find((value) => value.startsWith('inferlab-nod-4310='))!;
    assert.ok(cookie.includes('HttpOnly'));
    assert.ok(cookie.includes('SameSite=Strict'));
    assert.match(
      response.headers['content-security-policy'] as string,
      /default-src 'none'; script-src 'nonce-/,
    );
    assert.match(response.body, /location.replace\('\/'\)/);
    for (const secret of [key, access, refresh]) {
      assert.equal(response.body.includes(secret), false);
      assert.equal(
        cookies.some((value) => value.includes(secret)),
        false,
      );
    }
    return { flow, cookie: cookie.split(';')[0] };
  }
  return { state, app, request, begin, login };
}

test('shared sign-in binds PKCE to the native callback and does not disclose central credentials', async (t) => {
  const f = fixture(t);
  assert.equal((await f.request('/api/state')).statusCode, 401);
  const { flow, cookie } = await f.login();
  assert.equal((await f.request('/api/state', { cookie })).statusCode, 200);
  assert.equal((await f.request(flow.path, { cookie: flow.cookie })).statusCode, 403);
  assert.equal(f.state.exchanges, 1);
});

test('a callback with a different browser cookie is refused before exchange and consumed', async (t) => {
  const f = fixture(t);
  const flow = await f.begin();
  assert.equal(
    (await f.request(flow.path, { cookie: 'inferlab-nod-4310-flow=wrong' })).statusCode,
    403,
  );
  assert.equal((await f.request(flow.path, { cookie: flow.cookie })).statusCode, 403);
  assert.equal(f.state.exchanges, 0);
});

test('an expired sign-in flow cannot be exchanged', async (t) => {
  const f = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const flow = await f.begin();
  now += 300001;
  assert.equal((await f.request(flow.path, { cookie: flow.cookie })).statusCode, 403);
  assert.equal(f.state.exchanges, 0);
});

test('central denial ends native reads and writes with no cached permission fallback', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  assert.equal((await f.request('/api/state', { cookie })).statusCode, 200);
  f.state.allowed = false;
  assert.equal((await f.request('/api/state', { cookie })).statusCode, 401);
  f.state.allowed = true;
  assert.equal(
    (
      await f.app.inject({
        method: 'POST',
        url: '/api/action',
        headers: { host: '127.0.0.1:4310', cookie },
      })
    ).statusCode,
    401,
  );
});

test('a central outage fails closed after a successful native sign-in', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  f.state.outage = true;
  assert.equal((await f.request('/api/state', { cookie })).statusCode, 401);
});

test('native owner cookies and previously open API exceptions cannot bypass shared admission', async (t) => {
  const f = fixture(t);
  assert.equal(
    (await f.request('/api/state', { cookie: `nod-access-4310=${key}` })).statusCode,
    401,
  );
  assert.equal(
    (
      await f.app.inject({
        method: 'POST',
        url: '/api/access',
        headers: { host: '127.0.0.1:4310' },
        payload: { key },
      })
    ).statusCode,
    403,
  );
  assert.equal((await f.request('/api/privacy')).statusCode, 401);
  assert.equal((await f.request(`/api/apps/callback?state=${'s'.repeat(43)}`)).statusCode, 401);
  assert.equal(
    (
      await f.app.inject({
        method: 'POST',
        url: '/api/webhooks/composio',
        headers: { host: '127.0.0.1:4310' },
        payload: {},
      })
    ).statusCode,
    401,
  );
});

test('wrong hosts and cross-site requests remain refused with a valid native session', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  assert.equal((await f.request('/auth/inferlab', { host: 'evil.example' })).statusCode, 403);
  assert.equal(
    (await f.request('/api/state', { cookie, origin: 'http://evil.example' })).statusCode,
    403,
  );
  assert.equal(
    (await f.request('/api/state', { cookie, 'sec-fetch-site': 'cross-site' })).statusCode,
    403,
  );
});

test('concurrent expired-token requests share one refresh and use the rotated access token', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  f.state.expired = true;
  const started = new Promise<void>((resolve) => {
    f.state.refreshStarted = resolve;
  });
  const first = f.request('/api/state', { cookie });
  const second = f.request('/api/state', { cookie });
  const responses = Promise.all([first, second]);
  await started;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.state.refreshes, 1);
  f.state.releaseRefresh!();
  assert.deepEqual(
    (await responses).map((response) => response.statusCode),
    [200, 200],
  );
  assert.equal((await f.request('/api/state', { cookie })).statusCode, 200);
  assert.equal(f.state.refreshes, 1);
});

test('Gatekeeper work remains bound to its initiating session across another sign-in', async (t) => {
  const f = fixture(t);
  await assert.rejects(assertInferlabWorkAccess(f.app), /expired|revoked/);
  const first = await f.login();
  assert.equal((await f.request('/api/bind/first', { cookie: first.cookie })).statusCode, 200);
  await withInferlabTurn(f.app, 'first', () => assertInferlabWorkAccess(f.app));
  const second = await f.login();
  assert.equal((await f.request('/api/bind/second', { cookie: second.cookie })).statusCode, 200);
  assert.equal(sameInferlabTurnAccess('first', 'second'), false);
  f.state.revokedTokens.add(`Bearer ${access}`);
  await assert.rejects(
    withInferlabTurn(f.app, 'first', () => assertInferlabWorkAccess(f.app)),
    /expired|revoked/,
  );
  await withInferlabTurn(f.app, 'second', () => assertInferlabWorkAccess(f.app));
  await assert.rejects(
    withInferlabTurn(f.app, 'unknown-restored-turn', () => assertInferlabWorkAccess(f.app)),
    /expired|revoked/,
  );
  f.state.revokedTokens.clear();
  await assert.rejects(
    withInferlabTurn(f.app, 'first', () => assertInferlabWorkAccess(f.app)),
    /expired|revoked/,
  );
});

test('a child task inherits the current turn session and cannot borrow a newer one', async (t) => {
  const f = fixture(t);
  const first = await f.login();
  assert.equal((await f.request('/api/bind/parent', { cookie: first.cookie })).statusCode, 200);
  withInferlabTurn(f.app, 'parent', () => captureInferlabTurn('child'));
  assert.equal(sameInferlabTurnAccess('parent', 'child'), true);
  await f.login();
  f.state.revokedTokens.add(`Bearer ${access}`);
  await assert.rejects(
    withInferlabTurn(f.app, 'child', () => assertInferlabWorkAccess(f.app)),
    /expired|revoked/,
  );
});

test('a configured app cannot lose its work fence when it closes', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  await f.request('/api/bind/closing', { cookie });
  await f.app.close();
  await assert.rejects(
    withInferlabTurn(f.app, 'closing', () => assertInferlabTurnAccess(f.app)),
    /sign-in/,
  );
});

test('server handoff binds work to its exact session and requires the runtime credential', async (t) => {
  const { app, state, request, login } = fixture(t);
  const browser = await login();
  const headers = { authorization: `Bearer ${key}`, 'x-inferlab-work-token': `${access}-work` };
  assert.equal((await request('/api/bind/handoff', headers)).statusCode, 200);
  await withInferlabTurn(app, 'handoff', () => assertInferlabWorkAccess(app));
  assert.equal(
    (await request('/api/bind/forged', { 'x-inferlab-work-token': `${access}-work` })).statusCode,
    401,
  );
  state.revokedTokens.add(`Bearer ${access}-work`);
  await assert.rejects(withInferlabTurn(app, 'handoff', () => assertInferlabWorkAccess(app)));
  assert.equal((await request('/api/bind/revoked', headers)).statusCode, 401);
  assert.equal((await request('/api/state', { cookie: browser.cookie })).statusCode, 200);
});

test('expired work handoffs never refresh or borrow a browser session', async (t) => {
  const { state, request, login } = fixture(t);
  await login();
  state.expired = true;
  assert.equal(
    (
      await request('/api/bind/expired', {
        authorization: `Bearer ${key}`,
        'x-inferlab-work-token': access,
      })
    ).statusCode,
    401,
  );
  assert.equal(state.refreshes, 0);
});

test('discovery references use the current grant and only the fixed central read paths', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  const response = await f.request('/api/discovery/open?type=discovery_entry&id=demo', { cookie });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), {
    kind: 'link',
    href: 'http://127.0.0.1:9187/open/gadget?ref=demo',
  });
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(f.state.discoveryCalls.length, 2);
  assert.equal(f.state.discoveryCalls[0], '/knowledge/discovery-open?type=discovery_entry&id=demo');
  assert.match(f.state.discoveryCalls[1]!, /^\/resources\/resolve\?address=inferops/);
  for (const secret of [key, access, refresh]) assert.equal(response.body.includes(secret), false);
});

test('a runtime key alone and executable or URL arguments cannot open discovery references', async (t) => {
  const f = fixture(t);
  assert.equal(
    (
      await f.request('/api/discovery/open?type=discovery_entry&id=demo', {
        authorization: `Bearer ${key}`,
      })
    ).statusCode,
    401,
  );
  const { cookie } = await f.login();
  for (const extra of [
    'url=http://127.0.0.1/run',
    'approved=true',
    'action=execute',
    'spaceId=other',
  ]) {
    assert.equal(
      (await f.request(`/api/discovery/open?type=discovery_entry&id=demo&${extra}`, { cookie }))
        .statusCode,
      400,
    );
  }
  assert.deepEqual(f.state.discoveryCalls, []);
});

test('revocation between discovery and resolution prevents resolution and disclosure', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  f.state.afterOpen = () => {
    f.state.allowed = false;
  };
  const response = await f.request('/api/discovery/open?type=discovery_entry&id=demo', { cookie });
  assert.equal(response.statusCode, 401);
  assert.equal(f.state.discoveryCalls.length, 1);
  assert.equal(response.body.includes('9187'), false);
});

test('unavailable targets and invalid resolver links fail without fetching a destination', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  f.state.discoveryStatus = 404;
  const opened = f.state.opened;
  f.state.opened = { error: { code: 'NOT_FOUND', message: 'synthetic-private-detail' } };
  assert.equal(
    (await f.request('/api/discovery/open?type=discovery_entry&id=demo', { cookie })).statusCode,
    404,
  );
  assert.equal(f.state.discoveryCalls.length, 1);
  f.state.discoveryStatus = 200;
  f.state.opened = opened;
  for (const href of [
    'javascript:alert(1)',
    'file:///private',
    'https://user:secret@example.test/',
    '/local',
  ]) {
    f.state.resolved = { v: 1, descriptor: {}, destination: 'gadget', href };
    assert.equal(
      (await f.request('/api/discovery/open?type=discovery_entry&id=demo', { cookie })).statusCode,
      502,
    );
  }
  f.state.resolved = {
    v: 1,
    descriptor: { content: 'x'.repeat(65537) },
    destination: 'gadget',
    href: 'https://example.test/',
  };
  assert.equal(
    (await f.request('/api/discovery/open?type=discovery_entry&id=demo', { cookie })).statusCode,
    502,
  );
  assert.ok(
    f.state.discoveryCalls.every(
      (path) =>
        path.startsWith('/knowledge/discovery-open?') || path.startsWith('/resources/resolve?'),
    ),
  );
});

test('built-in widgets without a native destination do not fabricate a link', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  f.state.opened = { kind: 'widget', widget: 'project/board' };
  const response = await f.request('/api/discovery/open?type=widget&id=project%2Fboard', {
    cookie,
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { kind: 'widget' });
  assert.equal(f.state.discoveryCalls.length, 1);
});

test('template details require current admission and cannot carry executable fields', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  const template = {
    kind: 'template',
    source: 'builtin',
    widget: 'project/board',
    title: 'Project board',
    purpose: 'Review project progress.',
    version: null,
  };
  f.state.opened = template;
  const path = '/api/discovery/open?type=widget&id=project%2Fboard';
  const response = await f.request(path, { cookie });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), template);
  assert.equal(f.state.discoveryCalls.length, 1);
  f.state.opened = { ...template, action: 'execute' };
  assert.equal((await f.request(path, { cookie })).statusCode, 502);
  f.state.opened = template;
  f.state.afterOpen = () => {
    f.state.allowed = false;
  };
  assert.equal((await f.request(path, { cookie })).statusCode, 401);
});

test('discovery errors preserve source status and code without disclosing response details', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  f.state.discoveryStatus = 403;
  f.state.opened = { error: { code: 'DISCOVERY_DISABLED', message: 'synthetic-private-detail' } };
  const response = await f.request('/api/discovery/open?type=discovery_entry&id=demo', { cookie });
  assert.equal(response.statusCode, 403);
  assert.match(response.body, /DISCOVERY_DISABLED/);
  assert.equal(response.body.includes('synthetic-private-detail'), false);
});

test('preview reads require the current grant, validate raster data and discard revoked results', async (t) => {
  const f = fixture(t);
  const path = '/api/discovery/preview?type=widget_definition&id=demo';
  assert.equal((await f.request(path, { authorization: `Bearer ${key}` })).statusCode, 401);
  const { cookie } = await f.login();
  const response = await f.request(path, { cookie });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), f.state.preview);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.equal(
    f.state.discoveryCalls[0],
    '/knowledge/discovery-preview?type=widget_definition&id=demo',
  );
  assert.equal((await f.request(path + '&url=https://example.com', { cookie })).statusCode, 400);
  f.state.preview = {
    kind: 'unavailable',
    reason: 'not_published',
    summary: {
      purpose: 'Inspect a site',
      inputs: ['Location'],
      capabilities: ['Read a location'],
    },
  };
  assert.deepEqual((await f.request(path, { cookie })).json(), f.state.preview);
  f.state.preview = {
    kind: 'unavailable',
    reason: 'not_published',
    summary: {
      purpose: 'Inspect a site',
      inputs: ['Location'],
      capabilities: ['x'.repeat(121)],
    },
  };
  assert.equal((await f.request(path, { cookie })).statusCode, 502);

  f.state.preview = {
    kind: 'image',
    mimeType: 'image/svg+xml',
    base64: 'aGVsbG8=',
    label: 'Published template preview',
  };
  assert.equal((await f.request(path, { cookie })).statusCode, 502);
  f.state.preview = {
    kind: 'html',
    html: '<div inert>Published example</div>',
    label: 'Template preview · example data',
  };
  assert.deepEqual((await f.request(path, { cookie })).json(), f.state.preview);
  f.state.preview = {
    kind: 'html',
    html: 'x'.repeat(524289),
    label: 'Template preview · example data',
  };
  assert.equal((await f.request(path, { cookie })).statusCode, 502);
  f.state.preview = {
    kind: 'html',
    html: '<div>synthetic-private-example</div>',
    label: 'Template preview · example data',
  };
  f.state.afterOpen = () => {
    f.state.allowed = false;
  };
  const revoked = await f.request(path, { cookie });
  assert.equal(revoked.statusCode, 401);
  assert.equal(revoked.body.includes('synthetic-private-example'), false);
});

test('native review cards recheck shared admission and pending outcomes without executing or approving', async (t) => {
  const f = fixture(t);
  const path = '/api/gatekeeper/review?connectionId=inferos%3Ainferlab&actionId=7';
  assert.equal((await f.request(path, { authorization: `Bearer ${key}` })).statusCode, 401);
  assert.equal(f.state.nativeReads.length, 0);
  const { cookie } = await f.login();
  assert.equal((await f.request(path + '&approved=true', { cookie })).statusCode, 400);
  const response = await f.request(path, { cookie });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    kind: 'link',
    href: 'http://127.0.0.1:9187/workspace/synthetic',
  });
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(f.state.nativeReads, [
    ['inferos:inferlab', '__inferos_action_result', { actionId: 7 }],
  ]);
  for (const result of [
    { status: 'completed' },
    { status: 'failed' },
    { status: 'pending' },
    { status: 'pending', actionId: 8 },
  ]) {
    f.state.nativeOutcome = { result };
    assert.equal((await f.request(path, { cookie })).statusCode, 409);
  }
  f.state.nativeOutcome = { result: { status: 'pending', actionId: 7 } };
  f.state.afterNativeRead = () => {
    f.state.allowed = false;
  };
  const denied = await f.request(path, { cookie });
  assert.equal(denied.statusCode, 401);
  assert.equal(denied.body.includes('9187'), false);
  assert.ok(
    f.state.nativeReads.every(
      (value) => Array.isArray(value) && value[1] === '__inferos_action_result',
    ),
  );
});

test('published template pages retain admission checks and exact target binding', async (t) => {
  const f = fixture(t);
  const { cookie } = await f.login();
  const target = { type: 'widget_definition', id: 'inferwork.widget:work/site' };
  const page = `https://inferlab.example/mind/widgets/template?${new URLSearchParams({ ...target, spaceId: '00000000-0000-4000-8000-000000000001' })}`;
  const template = {
    kind: 'template',
    source: 'inferwork.widget',
    widget: 'work/site',
    title: 'Site',
    purpose: 'Inspect a site.',
    version: 1,
    page,
  };
  f.state.opened = template;
  const path = `/api/discovery/open?${new URLSearchParams(target)}`;
  const response = await f.request(path, { cookie });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { kind: 'link', href: page });
  assert.equal(f.state.discoveryCalls.length, 1);
  for (const invalid of [
    page.replace('/mind/widgets/template', '/settings'),
    page + '&id=other',
    page.replace('work%2Fsite', 'work%2Fother'),
  ]) {
    f.state.opened = { ...template, page: invalid };
    assert.equal((await f.request(path, { cookie })).statusCode, 502);
  }
  f.state.opened = template;
  f.state.afterOpen = () => {
    f.state.allowed = false;
  };
  assert.equal((await f.request(path, { cookie })).statusCode, 401);
});
