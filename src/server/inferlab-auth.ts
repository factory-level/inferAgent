// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { discoveryReferenceSchema } from '../shared/discovery.ts';
import { resolveDiscoveryReference, readDiscoveryPreview } from './discovery-references.ts';

export interface InferlabAuth {
  origin: string;
  spaceId: string;
}

type WorkContext = { app: FastifyInstance; id: string };
const workContext = new AsyncLocalStorage<WorkContext>();
const turnContexts = new Map<string, WorkContext>();
const configuredApps = new WeakSet<FastifyInstance>();
const workChecks = new WeakMap<FastifyInstance, (id: string) => Promise<void>>();

export function captureInferlabTurn(turnId: string): void {
  const context = workContext.getStore();
  if (context && configuredApps.has(context.app) && !context.id)
    throw Object.assign(
      new Error('Start work through shared inferlab sign-in; a runtime key is not a user session.'),
      { statusCode: 401 },
    );
  if (context && !turnContexts.has(turnId)) turnContexts.set(turnId, context);
}

export function sameInferlabTurnAccess(first: string, second: string): boolean {
  const a = turnContexts.get(first);
  const b = turnContexts.get(second);
  return a?.app === b?.app && a?.id === b?.id;
}

export function withInferlabTurn<T>(app: FastifyInstance, turnId: string, run: () => T): T {
  const context = turnContexts.get(turnId);
  return workContext.run(context?.app === app ? context : { app, id: '' }, run);
}

export async function assertInferlabTurnAccess(app: FastifyInstance): Promise<void> {
  if (configuredApps.has(app)) await assertInferlabWorkAccess(app);
}

export async function assertInferlabWorkAccess(app: FastifyInstance): Promise<void> {
  const check = workChecks.get(app);
  const context = workContext.getStore();
  if (!check) throw new Error('Shared inferlab sign-in is required for Gatekeeper tools.');
  await check(context?.app === app ? context.id : '');
}

type Grant = {
  token: string;
  refreshToken?: string;
  expires: number;
  entering: boolean;
  lock?: Promise<boolean>;
};
const opaque = () => randomBytes(32).toString('base64url');
const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const cookieValue = (request: FastifyRequest, name: string) =>
  request.headers.cookie
    ?.split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(`${name}=`))
    ?.slice(name.length + 1);

export function registerInferlabAccess(
  app: FastifyInstance,
  config: InferlabAuth,
  nativeOrigin: string,
  runtimeKey?: string,
) {
  configuredApps.add(app);
  const cookie = `inferlab-nod-${new URL(nativeOrigin).port}`;
  const flowCookie = `${cookie}-flow`;
  const pending = new Map<string, { verifier: string; expires: number }>();
  const sessions = new Map<string, Grant>();
  const callback = `${nativeOrigin}/auth/callback`;
  const request = (path: string, init: RequestInit = {}) =>
    fetch(`${config.origin}${path}`, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  const check = async (grant: Grant) => {
    const admission = () =>
      request('/inferagent/admission', {
        headers: { authorization: `Bearer ${grant.token}`, 'x-workspace-id': config.spaceId },
      });
    try {
      let response = await admission();
      if (response.status === 401) {
        if (!grant.refreshToken) return false;
        const refreshed = await request('/auth/refresh', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ refreshToken: grant.refreshToken, transport: 'bearer' }),
        });
        if (!refreshed.ok) return false;
        const body = (await refreshed.json()) as { token?: string; refreshToken?: string };
        if (!body.token || !body.refreshToken) return false;
        grant.token = body.token;
        grant.refreshToken = body.refreshToken;
        response = await admission();
      }
      return response.ok;
    } catch {
      return false;
    }
  };
  const admitted = async (grant: Grant) => {
    if (grant.expires < Date.now()) return false;
    if (!grant.lock)
      grant.lock = check(grant).finally(() => {
        grant.lock = undefined;
      });
    return grant.lock;
  };
  const forget = (id: string) => {
    sessions.delete(id);
    for (const [turnId, context] of turnContexts)
      if (context.app === app && context.id === id) turnContexts.delete(turnId);
  };
  workChecks.set(app, async (id) => {
    const grant = sessions.get(id);
    if (grant && (await admitted(grant))) return;
    forget(id);
    throw Object.assign(
      new Error(
        'The initiating inferlab session expired or was revoked. Start new work after signing in.',
      ),
      { statusCode: 401 },
    );
  });
  app.addHook('onRequest', (req, _reply, done) => {
    const handoff = req.headers['x-inferlab-work-token'];
    if (handoff !== undefined) {
      const supplied = Buffer.from(req.headers.authorization ?? '');
      const expected = Buffer.from(`Bearer ${runtimeKey ?? ''}`);
      if (
        !runtimeKey ||
        supplied.length !== expected.length ||
        !timingSafeEqual(supplied, expected) ||
        typeof handoff !== 'string' ||
        !handoff ||
        handoff.length > 16384
      )
        return done(
          Object.assign(new Error('The native work handoff was refused.'), { statusCode: 401 }),
        );
      const id = hash(`handoff:${handoff}`);
      workContext.run({ app, id }, () => {
        void (async () => {
          for (const [key, value] of sessions) if (value.expires < Date.now()) forget(key);
          let grant = sessions.get(id);
          if (!grant) {
            if (sessions.size >= 1000)
              throw Object.assign(new Error('Sign-in capacity reached.'), { statusCode: 503 });
            grant = { token: handoff, expires: Date.now() + 900000, entering: false };
            sessions.set(id, grant);
          }
          if (!(await admitted(grant))) {
            forget(id);
            throw Object.assign(new Error('The initiating work session was refused.'), {
              statusCode: 401,
            });
          }
        })().then(
          () => done(),
          (error: Error) => done(error),
        );
      });
      return;
    }
    const id = cookieValue(req, cookie);
    workContext.run({ app, id: id ? hash(id) : '' }, done);
  });
  app.addHook('onClose', async () => {
    for (const id of sessions.keys()) forget(id);
    workChecks.delete(app);
  });
  app.get('/auth/inferlab', async (_request, reply) => {
    for (const [key, value] of pending) if (value.expires < Date.now()) pending.delete(key);
    for (const [key, value] of sessions) if (value.expires < Date.now()) forget(key);
    if (pending.size >= 1000 || sessions.size >= 1000)
      return reply.code(503).send('Sign-in capacity reached.');
    const state = opaque();
    const verifier = opaque();
    pending.set(hash(state), { verifier, expires: Date.now() + 300000 });
    reply.header(
      'set-cookie',
      `${flowCookie}=${state}; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=300`,
    );
    const url = new URL('/authorize', config.origin);
    url.search = new URLSearchParams({
      client_id: 'inferagent',
      redirect_uri: callback,
      state,
      code_challenge: hash(verifier),
      code_challenge_method: 'S256',
      prompt: 'none',
    }).toString();
    return reply.redirect(url.href);
  });
  app.get('/auth/callback', async (req, reply) => {
    reply.header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    const query = req.query as Record<string, unknown>;
    const state = typeof query.state === 'string' ? query.state : '';
    const flow = pending.get(hash(state));
    pending.delete(hash(state));
    reply.header('set-cookie', `${flowCookie}=; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=0`);
    if (
      !flow ||
      flow.expires < Date.now() ||
      cookieValue(req, flowCookie) !== state ||
      typeof query.code !== 'string'
    )
      return reply
        .code(403)
        .send('Shared sign-in was refused. Return to inferlab and sign in again.');
    try {
      const response = await request('/auth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          clientId: 'inferagent',
          code: query.code,
          codeVerifier: flow.verifier,
          redirectUri: callback,
        }),
      });
      if (!response.ok) return reply.code(403).send('Shared sign-in was refused.');
      const body = (await response.json()) as { token?: string; refreshToken?: string };
      if (!body.token || !body.refreshToken)
        return reply.code(502).send('Shared sign-in returned an invalid grant.');
      const grant: Grant = {
        token: body.token,
        refreshToken: body.refreshToken,
        expires: Date.now() + 86400000,
        entering: true,
      };
      if (!(await admitted(grant)))
        return reply.code(403).send('inferAgent access is not granted in this Space.');
      const previous = cookieValue(req, cookie);
      if (previous) forget(hash(previous));
      const id = opaque();
      sessions.set(hash(id), grant);
      reply.header('set-cookie', [
        `${flowCookie}=; Path=/auth; HttpOnly; SameSite=Lax; Max-Age=0`,
        `${cookie}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=86400`,
      ]);
      const nonce = opaque();
      reply.header(
        'content-security-policy',
        `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
      );
      return reply
        .type('text/html')
        .send(
          `<!doctype html><title>Opening inferAgent</title><script nonce="${nonce}">location.replace('/')</script>`,
        );
    } catch {
      return reply.code(503).send('Shared sign-in is unavailable. Return to inferlab to retry.');
    }
  });
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (path.startsWith('/auth/')) return;
    if (
      req.method === 'GET' &&
      req.headers['sec-fetch-mode'] === 'navigate' &&
      req.headers['sec-fetch-dest'] === 'document'
    ) {
      const id = cookieValue(req, cookie);
      const grant = id ? sessions.get(hash(id)) : undefined;
      if (grant?.entering) {
        grant.entering = false;
        if (await admitted(grant)) return;
      }
      if (id) forget(hash(id));
      return reply.redirect('/auth/inferlab');
    }
  });
  for (const operation of ['open', 'preview'] as const) {
    app.get(`/api/discovery/${operation}`, async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const target = discoveryReferenceSchema.safeParse(req.query);
      if (!target.success) return reply.code(400).send({ error: 'Invalid discovery reference.' });
      const context = workContext.getStore();
      const id = context?.app === app ? context.id : '';
      const grant = sessions.get(id);
      const current = async () => {
        if (!grant || sessions.get(id) !== grant || !(await admitted(grant))) {
          forget(id);
          throw Object.assign(
            new Error('The current inferlab session is unavailable or revoked.'),
            {
              statusCode: 401,
            },
          );
        }
      };
      await current();
      const resolve = operation === 'open' ? resolveDiscoveryReference : readDiscoveryPreview;
      const result = await resolve(async (path) => {
        await current();
        return request(path, {
          headers: {
            authorization: `Bearer ${grant!.token}`,
            'x-workspace-id': config.spaceId,
          },
        });
      }, target.data);
      await current();
      return result;
    });
  }
  return async (req: FastifyRequest) => {
    const id = cookieValue(req, cookie);
    const grant = id ? sessions.get(hash(id)) : undefined;
    if (!grant) return false;
    if (await admitted(grant)) return true;
    forget(hash(id!));
    return false;
  };
}
