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
