import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  addressBinding,
  addressCall,
  addressResult,
  addressTask,
  AddressEvidenceError,
  type AddressBinding,
  type AddressSession,
  type AddressTask,
} from '../ports/personal-address.ts';

const secret = () => randomBytes(32).toString('base64url');
const unavailable = () =>
  Object.assign(new Error('The personal InferAgent server is unavailable.'), {
    code: 'runtime_unavailable',
  });
const message = z.strictObject({
  id: z.uuid(),
  kind: z.enum(['claim', 'authorize', 'read']),
  ticket: z.string(),
  call: addressCall.optional(),
});

export async function createPersonalAddressServer(options: {
  binding: AddressBinding;
  directory: string;
  signal: AbortSignal;
}) {
  const binding = addressBinding.parse(options.binding);
  const { directory, signal } = options;
  signal.throwIfAborted();
  if (!isAbsolute(directory)) throw unavailable();
  await mkdir(directory, { mode: 0o700, recursive: true });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.mode & 0o077) throw unavailable();
  const key = secret();
  const child = spawn(
    'node',
    [
      '--import',
      import.meta.resolve('tsx'),
      fileURLToPath(new URL('./personal-address-host.ts', import.meta.url)),
    ],
    {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        NOD_DATA_ROOT: directory,
        NODE_ENV: 'production',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const lines = createInterface({ input: child.stdout });
  const ended = new AbortController();
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => {
      ended.abort();
      resolve();
    });
  });
  child.once('error', () => ended.abort());
  child.stdin.on('error', () => ended.abort());
  const send = (value: unknown) => {
    if (!child.stdin.destroyed && !child.stdin.writableEnded)
      child.stdin.write(JSON.stringify(value) + '\n');
  };
  type Job = {
    ticket: string;
    task: AddressTask;
    session: AddressSession;
    claimed: boolean;
    error?: unknown;
  };
  let active: Job | undefined;
  async function respond(request: z.infer<typeof message>) {
    const job = active;
    const { id, kind, ticket, call } = request;
    if (!job || job.ticket !== ticket || job.session.signal.aborted) return send({ id });
    try {
      let value: unknown;
      if (kind === 'claim') {
        if (job.claimed) return send({ id });
        job.claimed = true;
        await job.session.authorize();
        value = job.task;
      } else if (!job.claimed) return send({ id });
      else if (kind === 'authorize') {
        await job.session.authorize();
        value = true;
      } else {
        if (
          !call ||
          call.taskId !== job.task.taskId ||
          call.runId !== job.task.runId ||
          !job.task.reads.includes(call.operation)
        )
          throw unavailable();
        value = await job.session.read(call);
      }
      job.session.signal.throwIfAborted();
      send({ id, value: active === job ? value : undefined });
    } catch (error) {
      job.error ??= error;
      send({ id });
    }
  }
  let closing: Promise<void> | undefined;
  function close() {
    return (closing ??= (async () => {
      ended.abort();
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      await exited;
      clearTimeout(timer);
      lines.close();
    })());
  }
  try {
    const startup = AbortSignal.any([signal, ended.signal, AbortSignal.timeout(20000)]);
    startup.throwIfAborted();
    const port = await new Promise<number>((resolve, reject) => {
      const abort = () => reject(unavailable());
      startup.addEventListener('abort', abort, { once: true });
      lines.on('line', (text) => {
        try {
          const data = JSON.parse(text);
          if (data.port !== undefined) {
            startup.removeEventListener('abort', abort);
            resolve(z.int().positive().max(65535).parse(data.port));
          } else void respond(message.parse(data));
        } catch {
          ended.abort();
        }
      });
      send({ binding, key });
    });
    const url = 'http://127.0.0.1:' + port + '/api/personal/';
    const headers = { authorization: 'Bearer ' + key };
    async function health() {
      const response = await fetch(url + 'health', {
        headers,
        redirect: 'error',
        signal: AbortSignal.any([ended.signal, AbortSignal.timeout(3000)]),
      });
      if (
        !response.ok ||
        !isDeepStrictEqual(await response.json(), {
          bindingId: binding.bindingId,
          bindingGeneration: binding.bindingGeneration,
        })
      )
        throw unavailable();
    }
    await health();
    signal.throwIfAborted();
    return {
      health,
      close,
      async run(input: AddressTask, session: AddressSession) {
        session.signal.throwIfAborted();
        const task = addressTask.parse(input);
        if (active || !isDeepStrictEqual(addressBinding.strip().parse(task), binding))
          throw unavailable();
        const ticket = secret();
        const job: Job = { ticket, task, session, claimed: false };
        active = job;
        let shutdown: ReturnType<typeof setTimeout> | undefined;
        const stop = () => {
          send({ stop: ticket });
          shutdown = setTimeout(() => void close(), 2000);
        };
        session.signal.addEventListener('abort', stop, { once: true });
        try {
          const response = await fetch(url + 'tasks', {
            method: 'POST',
            redirect: 'error',
            headers: { ...headers, 'x-inferlab-work-token': ticket },
            signal: ended.signal,
          });
          session.signal.throwIfAborted();
          if (job.error) throw job.error;
          if (response.status === 422) throw new AddressEvidenceError();
          if (!response.ok || !job.claimed) throw unavailable();
          const result = addressResult.parse(await response.json());
          if (
            result.runId !== task.runId ||
            result.taskId !== task.taskId ||
            result.turnId !== task.turnId
          )
            throw unavailable();
          await session.authorize();
          session.signal.throwIfAborted();
          return result;
        } finally {
          clearTimeout(shutdown);
          session.signal.removeEventListener('abort', stop);
          active = undefined;
        }
      },
    };
  } catch {
    await close();
    throw unavailable();
  }
}
