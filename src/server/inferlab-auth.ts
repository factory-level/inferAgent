// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export interface InferlabAuth {
  origin: string;
  spaceId: string;
}

const workChecks = new WeakMap<FastifyInstance, () => Promise<void>>();

export async function assertInferlabWorkAccess(app: FastifyInstance): Promise<void> {
  const check = workChecks.get(app);
  if (!check) throw new Error('Shared inferlab sign-in is required for Gatekeeper tools.');
  await check();
}

type Grant = {
  token: string;
  refreshToken: string;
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
) {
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
  workChecks.set(app, async () => {
    for (const [id, grant] of sessions) {
      if (await admitted(grant)) return;
      sessions.delete(id);
    }
    throw new Error('inferAgent access expired or was revoked. Return to inferlab to sign in.');
  });
  app.get('/auth/inferlab', async (_request, reply) => {
    for (const [key, value] of pending) if (value.expires < Date.now()) pending.delete(key);
    for (const [key, value] of sessions) if (value.expires < Date.now()) sessions.delete(key);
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
      if (previous) sessions.delete(hash(previous));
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
      if (id) sessions.delete(hash(id));
      return reply.redirect('/auth/inferlab');
    }
  });
  return async (req: FastifyRequest) => {
    const id = cookieValue(req, cookie);
    const grant = id ? sessions.get(hash(id)) : undefined;
    if (!grant) return false;
    if (await admitted(grant)) return true;
    sessions.delete(hash(id!));
    return false;
  };
}
