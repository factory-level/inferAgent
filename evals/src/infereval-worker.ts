import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { RuntimeContext } from '../../src/ports/agent.ts';
import type { Computer, Workspace } from '../../src/ports/computer.ts';
import type { ModelAccess } from '../../src/ports/models.ts';
import {
  capturePolicy,
  createEvaluationCapture,
  memoryCollector,
  type OperationalEvent,
} from '../../src/providers/infereval/index.ts';
import { createPiAgent } from '../../src/providers/pi/index.ts';
import { createSkillLibrary } from '../../src/providers/pi/skills.ts';
import { createAgentRuntime } from '../../src/runtime/index.ts';
import { coreSkills } from '../../src/runtime/prompt.ts';
import { redactEvaluationPayload } from '../../src/server/evaluation-capture.ts';

/**
 * One InferEval case: the owner asks, the scripted model makes `call`, then says `answer`.
 * InferEval (inferops `scripts/infereval-local.ts`) hands these out over loopback, and this process
 * runs each through the real agent runtime. The model is a loopback stand-in, so nothing is called.
 */
export interface WorkerJob {
  id: string;
  runId: string;
  threadId: string;
  /** The turn's clock, so a retried request is the same request. */
  at: string;
  scope: { tenantId: string; spaceId: string };
  question: string;
  files: Record<string, string>;
  call: { id: string; name: string; input: Record<string, unknown> };
  answer: string;
}
export interface WorkerResult {
  id: string;
  events: OperationalEvent[];
  /** The first request exactly as the model received it. */
  request: {
    system: string;
    messages: { role: 'user' | 'assistant'; content: string }[];
    tools: { name: string; description: string; schema: Record<string, unknown> }[];
  };
  reply: string;
  modelCalls: number;
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const WORKSPACE = '/workspace';
const MODEL = 'scripted-primary';

type Wire = {
  messages: { role: string; content: string | { type: string; text?: string }[] | null }[];
  tools?: {
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }[];
};
const textOf = (content: Wire['messages'][number]['content']) =>
  typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('');

function scriptedModel(job: WorkerJob) {
  const requests: Wire[] = [];
  const server = http.createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    requests.push(JSON.parse(text) as Wire);
    const first = requests.length === 1;
    const chunk = (delta: object, finish: string | null = null) =>
      `data: ${JSON.stringify({
        id: `scripted-${requests.length}`,
        model: MODEL,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: finish }],
        ...(finish ? { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } : {}),
      })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(
      chunk(
        first
          ? {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: job.call.id,
                  type: 'function',
                  function: { name: job.call.name, arguments: JSON.stringify(job.call.input) },
                },
              ],
            }
          : { role: 'assistant', content: job.answer },
      ) +
        chunk({}, first ? 'tool_calls' : 'stop') +
        'data: [DONE]\n\n',
    );
  });
  return { requests, server };
}

/** Runs one case through the agent runtime and returns its sealed evidence. */
export async function runJob(job: WorkerJob): Promise<WorkerResult> {
  const directory = await mkdtemp(join(tmpdir(), 'inferagent-infereval-'));
  const files = join(directory, 'files');
  const model = scriptedModel(job);
  await new Promise<void>((resolve) => model.server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(model.server.address() as AddressInfo).port}/v1`;
  const access: ModelAccess = {
    provider: 'compatible',
    method: 'api_key',
    effort: 'off',
    read: async () => ({ type: 'endpoint', url, key: 'local' }),
    definition: {
      choice: {
        id: MODEL,
        name: MODEL,
        efforts: ['off'],
        images: false,
        contextWindow: 32_768,
      },
      spec: {
        id: MODEL,
        name: MODEL,
        provider: 'compatible',
        api: 'openai-completions',
        baseUrl: url,
        reasoning: false,
        input: ['text'],
        contextWindow: 32_768,
        maxTokens: 1024,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: { supportsDeveloperRole: false, maxTokensField: 'max_tokens' },
      },
    },
  };
  const recorded = memoryCollector({ revision: 'infereval-local', scope: job.scope });
  const capture = createEvaluationCapture({
    collector: recorded.collector,
    policy: capturePolicy('filtered', 'infereval-local'),
    scope: job.scope,
    owner: 'infereval-local',
    redact: redactEvaluationPayload,
  });
  const unused = async () => {
    throw new Error('Not available in an InferEval case.');
  };
  const runtime = createAgentRuntime({
    agent: createPiAgent({
      provider: 'compatible',
      resolve: async () => access,
      sessionRoot: join(directory, 'sessions'),
    }),
    capture,
    skills: createSkillLibrary(join(ROOT, 'src/runtime/skills'), coreSkills),
    computer: {
      act: unused,
      screenStatus: () => ({ state: 'unavailable' }),
      close: async () => {},
      dispose: async () => {},
    } as unknown as Computer,
    workspace: {
      open: () => ({
        path: WORKSPACE,
        instructions: "The owner's files are in the workspace.",
        // The model is scripted, so the only commands are the ones the file tools build.
        exec: (command, options) =>
          new Promise((resolve, reject) => {
            const child = spawn('sh', ['-c', command.replaceAll(WORKSPACE, files)], { cwd: files });
            child.stdout.on('data', (chunk: Buffer) => options?.onData?.(chunk));
            child.stderr.on('data', (chunk: Buffer) => options?.onData?.(chunk));
            child.on('error', reject);
            child.on('close', (code) => resolve({ exitCode: code ?? 1 }));
            // A command may exit without reading its input.
            child.stdin.on('error', () => {});
            child.stdin.end(options?.input ?? '');
          }),
      }),
      writeArtifact: unused,
      readArtifact: unused,
      dispose: () => {},
    } as Workspace,
  });
  const replies: string[] = [];
  try {
    for (const [name, content] of Object.entries(job.files)) {
      await mkdir(dirname(join(files, name)), { recursive: true });
      await writeFile(join(files, name), content);
    }
    mock.timers.enable({ apis: ['Date'], now: new Date(job.at) });
    const context: RuntimeContext = {
      threadId: job.threadId,
      sessionId: job.threadId,
      turnId: job.runId,
      workspacePath: files,
      prompt: job.question,
      history: [],
      attachments: [],
      timeZone: 'UTC',
      signal: AbortSignal.timeout(30_000),
      emit: async () => {},
      delta: () => {},
      reply: async (text) => void replies.push(text),
      publish: unused,
      requestCredential: unused,
      integration: unused,
      manage: async () => [],
    };
    await runtime.runTurn(context);
    if (!(await capture.flush())) throw new Error('The evidence was not flushed.');
  } finally {
    mock.timers.reset();
    await runtime.dispose();
    model.server.close();
    await rm(directory, { recursive: true, force: true });
  }
  const first = model.requests[0];
  if (!first) throw new Error('The agent never asked the model.');
  return {
    id: job.id,
    events: recorded.events,
    request: {
      system: first.messages
        .filter((message) => message.role === 'system')
        .map((message) => textOf(message.content))
        .join('\n\n'),
      messages: first.messages
        .filter((message) => message.role !== 'system')
        .map((message) => ({
          role: message.role as 'user' | 'assistant',
          content: textOf(message.content),
        })),
      tools: (first.tools ?? []).map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        schema: tool.function.parameters,
      })),
    },
    reply: replies.at(-1) ?? '',
    modelCalls: model.requests.length,
  };
}

/** Takes cases from InferEval's loopback broker until it says there are no more (410). */
export async function serve(broker: string) {
  if (new URL(broker).hostname !== '127.0.0.1') throw new Error('The broker must be on loopback.');
  for (;;) {
    const next = await fetch(`${broker}/next`);
    if (next.status === 410) return;
    if (next.status === 204) continue;
    if (!next.ok) throw new Error(`The broker answered ${next.status}.`);
    const job = (await next.json()) as WorkerJob;
    const result = await runJob(job).catch((error: unknown) => ({
      id: job.id,
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    }));
    await fetch(`${broker}/result`, { method: 'POST', body: JSON.stringify(result) });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const broker = process.env.INFEREVAL_BROKER;
  if (!broker)
    throw new Error('Run this through InferEval: bun run infereval run --app inferagent');
  await serve(broker);
  process.exit(0);
}
