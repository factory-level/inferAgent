import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import Fastify from 'fastify';
import { z } from 'zod';
import {
  addressBinding,
  addressTask,
  type AddressCall,
  AddressEvidenceError,
} from '../ports/personal-address.ts';
import { createPersonalRuntime } from './composition.ts';
import { runPersonalAddressTask } from './personal-address-task.ts';
import { cancelTurnOperations, withTurnCancellation } from './turn-cancellation.ts';
import { createWorkAdmission, registerWorkAdmission } from './work-admission.ts';

const token = z.string().regex(/^[\w-]{43}$/);
const lines = createInterface({ input: process.stdin });
const requests = new Map<string, (value: unknown) => void>();
const running = new Map<string, string>();
const admission = createWorkAdmission();
const app = Fastify({ logger: false, bodyLimit: 1024, requestTimeout: 5000 });
const send = (value: unknown) => process.stdout.write(JSON.stringify(value) + '\n');
const unavailable = () => new Error('The initiating Work request is no longer admitted.');

async function request(
  ticket: string,
  kind: 'claim' | 'authorize' | 'read',
  signal: AbortSignal,
  call?: AddressCall,
) {
  signal.throwIfAborted();
  const id = randomUUID();
  let abort!: () => void;
  try {
    return await new Promise<unknown>((resolve, reject) => {
      abort = () => reject(unavailable());
      signal.addEventListener('abort', abort, { once: true });
      requests.set(id, (value) => (value === undefined ? abort() : resolve(value)));
      send({ id, kind, ticket, call });
    });
  } finally {
    requests.delete(id);
    signal.removeEventListener('abort', abort);
  }
}

async function start(config: unknown) {
  const { binding, key } = z.strictObject({ binding: addressBinding, key: token }).parse(config);
  const expected = Buffer.from('Bearer ' + key);
  registerWorkAdmission(app, admission);
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof AddressEvidenceError || error instanceof z.ZodError)
      return reply.code(422).send({ code: 'invalid_result' });
    return reply.code(503).send({ code: 'personal_runtime_failed' });
  });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (
      req.headers.host !== '127.0.0.1:' + req.socket.localPort ||
      req.headers.origin ||
      req.headers.cookie ||
      req.headers['sec-fetch-site'] ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      return reply.code(401).send({ code: 'personal_runtime_refused' });
  });
  app.get('/api/personal/health', async () => ({
    bindingId: binding.bindingId,
    bindingGeneration: binding.bindingGeneration,
  }));
  app.post('/api/personal/tasks', async (req, reply) => {
    const ticket = token.safeParse(req.headers['x-inferlab-work-token']);
    if (!ticket.success || req.body !== undefined || running.has(ticket.data))
      return reply.code(401).send({ code: 'handoff_refused' });
    const disconnected = new AbortController();
    reply.raw.once('close', () => disconnected.abort());
    const task = addressTask.parse(
      await request(
        ticket.data,
        'claim',
        AbortSignal.any([disconnected.signal, AbortSignal.timeout(10000)]),
      ),
    );
    const remaining = Date.parse(task.expiresAt) - Date.now();
    if (
      remaining <= 0 ||
      remaining > 900000 ||
      !isDeepStrictEqual(addressBinding.strip().parse(task), binding)
    )
      return reply.code(403).send({ code: 'binding_changed' });
    if (running.size) return reply.code(409).send({ code: 'busy' });
    running.set(ticket.data, task.runId);
    try {
      return await withTurnCancellation(task.runId, async (stopped) => {
        const signal = AbortSignal.any([
          stopped,
          disconnected.signal,
          AbortSignal.timeout(remaining),
        ]);
        return runPersonalAddressTask(
          task,
          {
            signal,
            async authorize() {
              if ((await request(ticket.data, 'authorize', signal)) !== true) throw unavailable();
            },
            read: (call) => request(ticket.data, 'read', signal, call),
          },
          process.cwd(),
          createPersonalRuntime,
        );
      });
    } finally {
      running.delete(ticket.data);
    }
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (address && typeof address === 'object') send({ port: address.port });
}

let started = false;
lines.on('line', (line) => {
  const message = JSON.parse(line);
  if (!started) {
    started = true;
    void start(message).catch(() => {
      send({ failed: true });
      lines.close();
    });
  } else if (message.stop) {
    const turn = running.get(message.stop);
    if (turn) cancelTurnOperations([turn]);
  } else {
    requests.get(message.id)?.(message.value);
  }
});
lines.once('close', () => {
  admission.close();
  cancelTurnOperations();
  for (const complete of requests.values()) complete(undefined);
  void app.close().finally(() => process.exit());
});
