import { readdir, readFile, readlink, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { Write, AppsWorld } from './world/apps.ts';
import type { Interaction, Session } from './session.ts';
import { approvalOrder, type Stack } from './stack.ts';
import type { World } from './scenario.ts';
import type { Visit } from './world/sites.ts';
import { browserSessionId } from '../../src/providers/agent-browser/index.ts';
import type { UsageDetails } from '../../src/shared/execution.ts';
import { presentationSchema, presentationText } from '../../src/shared/presentation.ts';
import { answerChoicesSchema, questionWithChoices } from '../../src/shared/answer-choices.ts';
import {
  assertComplete,
  assertLedgerAgrees,
  evidenceCost,
  evidenceRuns,
  evidenceTools,
  joinInstructions,
  joinToolText,
  modelFailures,
} from './evidence.ts';
import { sumBudgetCosts, validCost } from './spend.ts';

export interface ToolCall {
  id?: string;
  turnId?: string;
  sessionId?: string;
  runId?: string;
  parentRunId?: string;
  browser?: string;
  name: string;
  input: any;
  output: string;
  isError: boolean;
  at: number;
  finishedAt?: number;
  lead: string;
  handed?: boolean;
}

export interface ChatMessage {
  role: 'user' | 'assistant';
  text: string;
  at: number;
  turnId: string | null;
  presentation?: unknown;
  answerChoices?: unknown;
  attachments?: Array<{ name: string; mimeType: string }>;
  handoff?: boolean;
}

export interface Run {
  api: Session['api'];
  proactivity: Session['proactivity'];
  task: string;
  messages: ChatMessage[];
  replies: string[];
  final: string;
  said: string;
  tools: ToolCall[];
  turns: Array<{
    id: string;
    status: string;
    source: string;
    error: string | null;
    background: boolean;
    waiting_reason?: string | null;
    waiting?: boolean;
    proactive?: boolean;
    agentStarted?: boolean;
    screened?: boolean;
    startedAt?: number;
    finishedAt?: number;
  }>;
  prompts?: Array<{ turnId: string; sessionId: string; instruction: string }>;
  interactions: Interaction[];
  userMessages: Array<{ at: number; text: string }>;
  writes: Write[];
  files: string[];
  home: Record<string, Buffer>;
  trashed: string[];
  artifacts: Array<{ id: string; threadId: string | null }>;
  schedules: Array<{
    title: string;
    prompt: string;
    cron: string | null;
    timeZone: string;
    enabled: boolean;
    kind: string;
    runAt: number | null;
  }>;
  scheduleRuns: Array<{ title: string; observation: any; turnId: string | null }>;
  memory: string;
  modelErrors: string[];
  approvals: Array<{ turnId: string; action: string; status: string; args: unknown }>;
  visits: Visit[];
  usage: {
    tokens: number;
    modelCalls: number;
    costUsd: number | null;
    budgetCostUsd?: number;
    requests?: (UsageDetails & { budgetEstimateUsd?: number | null })[];
  };
  compactions?: number;
  firstReplySeconds: number | null;
  acknowledgement: { turnsWithTools: number; acknowledged: number };
  seconds: number;
  world: World;
  apps?: AppsWorld;
  read(path: string): Promise<Buffer | undefined>;
  text(path: string): Promise<string>;
  transcript(limit?: number): string;
  groundTruth(): string;
}

export function clip(value: string, limit: number) {
  return value.length <= limit
    ? value
    : `${value.slice(0, Math.floor(limit * 0.7))}\n…[${value.length - limit} characters omitted]…\n${value.slice(-Math.floor(limit * 0.25))}`;
}

export function requireBackgroundPrompts(turns: Run['turns'], prompts: Run['prompts'] = []) {
  const captured = new Set(prompts.map((prompt) => prompt.turnId));
  const missing = turns.filter(
    (turn) =>
      turn.background &&
      turn.status === 'succeeded' &&
      turn.startedAt !== undefined &&
      (!turn.screened || turn.agentStarted !== false) &&
      !captured.has(turn.id),
  );
  if (missing.length)
    throw new Error(
      `Prompt capture is missing for completed background turns: ${missing.map((turn) => turn.id).join(', ')}`,
    );
}

async function sessionEvents(sessionRoot: string) {
  const entries: any[] = [];
  for (const thread of await readdir(sessionRoot).catch(() => [] as string[])) {
    const files = await Promise.all(
      (await readdir(join(sessionRoot, thread)))
        .filter((name) => name.endsWith('.jsonl'))
        .map(async (name) => {
          const path = join(sessionRoot, thread, name);
          return { path, modified: (await stat(path)).mtimeMs };
        }),
    );
    const latest = files.sort((a, b) => b.modified - a.modified)[0];
    if (latest)
      for (const line of (await readFile(latest.path, 'utf8')).split('\n'))
        if (line.trim()) entries.push({ sessionId: thread, entry: JSON.parse(line) });
  }
  return entries;
}

export async function recordedCalls(stack: Stack) {
  await stack.flushEvidence();
  assertComplete(stack.evidence);
  const tools = evidenceTools(stack.evidence);
  const text = joinToolText(tools, stack.graderInputs);
  return {
    tools: tools.map((tool) => ({ ...tool, ...text.get(tool.callId)! })),
    prompts: joinInstructions(evidenceRuns(stack.evidence), stack.graderInputs),
  };
}

export function handedReads(
  prompts: NonNullable<Run['prompts']>,
  turns: Array<{ id: string; startedAt?: number }>,
): ToolCall[] {
  return prompts.flatMap(({ turnId, sessionId, instruction }) => {
    const marker = instruction.indexOf('"sourceReads":');
    if (marker < 0) return [];
    let block: string;
    try {
      block = JSON.parse(
        instruction.slice(instruction.indexOf('{'), instruction.lastIndexOf('}') + 1),
      ).sourceReads;
    } catch {
      return [];
    }
    const reads = JSON.parse(
      block.slice(block.indexOf('[{"read":'), block.lastIndexOf(']') + 1),
    ) as Array<{ read: unknown; result: unknown }>;
    const at = turns.find((turn) => turn.id === turnId)?.startedAt ?? 0;
    return reads.map(({ read, result }) => ({
      turnId,
      sessionId,
      name: 'read_source',
      input: read,
      output: JSON.stringify(result),
      isError: false,
      at,
      finishedAt: at,
      lead: '',
      handed: true,
    }));
  });
}

async function snapshot(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const parents = new Set(entries.map((entry) => entry.parentPath));
  const kept = entries.filter(
    (entry) =>
      entry.isFile() ||
      entry.isSymbolicLink() ||
      (entry.isDirectory() && !parents.has(join(entry.parentPath, entry.name))),
  );
  return Object.fromEntries(
    await Promise.all(
      kept.map(async (entry) => {
        const path = join(entry.parentPath, entry.name);
        const name = relative(root, path);
        if (entry.isSymbolicLink())
          return [name, Buffer.from(`symlink to ${await readlink(path)}`)];
        if (entry.isDirectory()) return [`${name}/`, Buffer.alloc(0)];
        return [name, await readFile(path)];
      }),
    ),
  ) as Record<string, Buffer>;
}

export async function collectUsage(pool: Stack['pool']): Promise<Run['usage']> {
  const usage = (
    await pool.query(`SELECT m.cost_usd,m.details,
    CASE WHEN (to_jsonb(t)->>'proactive')::boolean THEN 'observer' WHEN t.background THEN 'background'
      WHEN t.id IS NOT NULL THEN 'foreground' ELSE 'housekeeping' END AS role
    FROM model_usage m LEFT JOIN turns t ON t.id=m.turn_id AND t.owner_id=m.owner_id`)
  ).rows;
  const tokens = usage.reduce(
    (total, row) =>
      total +
      ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].reduce(
        (sum, key) => sum + (row.details[key] ?? 0),
        0,
      ),
    0,
  );
  const costs = usage.map(({ cost_usd, details }) => {
    const estimate = details.status === 'cancelled' ? details.budgetEstimateUsd : undefined;
    return estimate === undefined
      ? { recorded: cost_usd, budget: cost_usd }
      : {
          recorded: null,
          budget: validCost(estimate) ? Math.max(estimate, cost_usd ?? 0) : null,
        };
  });
  const recorded = costs.map((row) => row.recorded);
  const costUsd =
    recorded.length && recorded.every(validCost)
      ? recorded.reduce((total, price) => total + price, 0)
      : null;
  const estimates = costs.map((row) => row.budget);
  const budgetCostUsd =
    costUsd === null && estimates.length && estimates.every(validCost)
      ? sumBudgetCosts(estimates)
      : null;
  return {
    tokens,
    modelCalls: usage.length,
    costUsd,
    ...(budgetCostUsd !== null ? { budgetCostUsd } : {}),
    requests: usage.map((row) => ({
      ...row.details,
      costUsd: row.cost_usd,
      ...(row.role ? { role: row.role } : {}),
    })),
  };
}

export function ledgerTotals(usage: Run['usage']) {
  const amounts = (usage.requests ?? []).map((request) =>
    request.status === 'cancelled' ? null : (request.costUsd ?? null),
  );
  return {
    calls: usage.modelCalls,
    tokens: usage.tokens,
    costUsd:
      amounts.length && amounts.every((amount) => amount !== null)
        ? amounts.reduce<number>((total, amount) => total + amount!, 0)
        : null,
  };
}

export async function measuredUsage(stack: Stack): Promise<Run['usage']> {
  await stack.flushEvidence();
  assertComplete(stack.evidence);
  const evidence = evidenceCost(stack.evidence);
  const ledger = await collectUsage(stack.pool);
  assertLedgerAgrees(evidence, ledgerTotals(ledger));
  const { budgetCostUsd, ...detail } = ledger;
  return {
    ...detail,
    tokens: evidence.tokens,
    modelCalls: evidence.calls,
    costUsd: evidence.costUsd,
    ...(evidence.costUsd === null && budgetCostUsd !== undefined ? { budgetCostUsd } : {}),
  };
}

export async function measuredSpend(stack: Stack, since?: Date) {
  const { rows } = await stack.pool.query(
    `SELECT coalesce(sum(coalesce(cost_usd,(details->>'estimateUsd')::float8,0)),0)::float AS cost, count(*)::int AS calls,
            coalesce(sum(coalesce((details->>'inputTokens')::bigint,0)+coalesce((details->>'outputTokens')::bigint,0)+coalesce((details->>'cacheReadTokens')::bigint,0)+coalesce((details->>'cacheWriteTokens')::bigint,0)),0)::float AS tokens,
            count(*) FILTER (WHERE details::text LIKE '%"compaction"%')::int AS compactions,
            count(*) FILTER (WHERE details->>'status'='succeeded' AND coalesce(cost_usd,(details->>'estimateUsd')::float8,0)=0)::int AS unpriced
     FROM model_usage WHERE $1::timestamptz IS NULL OR created_at>=$1`,
    [since ?? null],
  );
  const ledger = rows[0] as { cost: number; calls: number; tokens: number };
  await stack.flushEvidence();
  assertComplete(stack.evidence);
  const evidence = evidenceCost(stack.evidence, since);
  assertLedgerAgrees(
    { calls: evidence.calls, tokens: evidence.tokens, costUsd: evidence.spentUsd },
    { calls: ledger.calls, tokens: ledger.tokens, costUsd: ledger.cost },
  );
  return {
    cost: evidence.spentUsd,
    calls: evidence.calls,
    tokens: evidence.tokens,
    compactions: evidence.compactions,
    unpriced: evidence.unpriced,
  };
}

export async function collect(options: {
  task: string;
  stack: Stack;
  session: Session;
  world: World;
  visits: Visit[];
  seconds: number;
}): Promise<Run> {
  const { stack, session, world } = options;
  await stack.flushEvidence();
  assertComplete(stack.evidence);
  const evidence = evidenceTools(stack.evidence);
  const text = joinToolText(evidence, stack.graderInputs);
  const prompts = joinInstructions(evidenceRuns(stack.evidence), stack.graderInputs);
  const tools: ToolCall[] = evidence.map((tool) => ({
    id: tool.callId,
    turnId: tool.run.turnId,
    sessionId: tool.run.sessionId,
    runId: tool.run.runId,
    ...(tool.run.parentRunId ? { parentRunId: tool.run.parentRunId } : {}),
    browser: browserSessionId(tool.run.parentRunId ? tool.run.runId : tool.run.sessionId),
    name: tool.name,
    input: text.get(tool.callId)!.input,
    output: text.get(tool.callId)!.output,
    isError: tool.isError,
    at: tool.at,
    ...(tool.finishedAt === undefined ? {} : { finishedAt: tool.finishedAt }),
    lead: '',
  }));
  const calls = new Map(tools.map((call) => [call.id, call]));
  let turnsWithTools = 0;
  let acknowledged = 0;
  let waitingForFirst = false;
  let compactions = 0;
  for (const { entry } of await sessionEvents(stack.sessionRoot)) {
    if (entry.type === 'compaction') compactions++;
    if (entry.type !== 'message') continue;
    const message = entry.message;
    if (message.role === 'user') {
      const text = (Array.isArray(message.content) ? message.content : [])
        .map((block: any) => (block.type === 'text' ? block.text : ''))
        .join('');
      waitingForFirst = /"mode":"conversation"/.test(text);
    }
    if (message.role !== 'assistant') continue;
    const content: any[] = message.content ?? [];
    if (waitingForFirst) {
      waitingForFirst = false;
      if (content.some((block) => block.type === 'toolCall')) {
        turnsWithTools++;
        if (content.some((block) => block.type === 'text' && block.text.trim())) acknowledged++;
      }
    }
    const lead = content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim();
    for (const block of content) {
      const call = block.type === 'toolCall' ? calls.get(block.id) : undefined;
      if (call && !call.parentRunId) call.lead = lead;
    }
  }
  const modelErrors = modelFailures(stack.evidence);
  const usage = await measuredUsage(stack);
  const messages = (
    await stack.pool.query(
      `SELECT m.role,m.text,m.turn_id,m.created_at,to_jsonb(m)->'presentation' AS presentation,to_jsonb(m)->'answer_choices' AS answer_choices,to_jsonb(m)->'attachments' AS attachments,
        m.role='assistant' AND m.id=(SELECT l.id FROM messages l JOIN turns u ON u.id=l.turn_id WHERE l.turn_id=m.turn_id AND l.role='assistant' AND u.handoff_browser_id IS NOT NULL ORDER BY l.created_at DESC,l.id DESC LIMIT 1) AS handoff
       FROM messages m ORDER BY m.created_at, m.id`,
    )
  ).rows.map((row): ChatMessage => ({
    role: row.role,
    text: row.text ?? '',
    at: new Date(row.created_at).getTime(),
    turnId: row.turn_id,
    ...(row.handoff ? { handoff: true } : {}),
    ...(row.presentation ? { presentation: row.presentation } : {}),
    ...(row.answer_choices ? { answerChoices: row.answer_choices } : {}),
    ...(Array.isArray(row.attachments) && row.attachments.length
      ? {
          attachments: row.attachments.map((file: { name?: unknown; mimeType?: unknown }) => ({
            name: String(file.name ?? ''),
            mimeType: String(file.mimeType ?? ''),
          })),
        }
      : {}),
  }));
  const artifacts = (
    await stack.pool.query('SELECT id,thread_id FROM artifacts ORDER BY created_at, id')
  ).rows.map((row) => ({ id: row.id as string, threadId: row.thread_id as string | null }));
  const turns = (
    await stack.pool.query(
      `SELECT t.id,t.status,t.source,t.error,t.background,t.waiting_reason,t.started_at,t.finished_at,${stack.waiting('t')} AS waiting,
      COALESCE((to_jsonb(t)->>'proactive')::boolean,false) AS proactive,
      (EXISTS (SELECT 1 FROM turn_events e WHERE e.turn_id=t.id AND e.type='agent_start')
        OR EXISTS (SELECT 1 FROM model_usage m WHERE m.turn_id=t.id AND m.owner_id=t.owner_id
          AND m.details->>'category'='agent' AND m.details->>'operation'='request')) AS agent_started,
      EXISTS (SELECT 1 FROM turn_events e WHERE e.turn_id=t.id AND e.type='source_screened') AS screened
      FROM turns t ORDER BY t.created_at, t.id`,
    )
  ).rows.map(({ started_at, finished_at, agent_started, ...turn }) => ({
    ...turn,
    agentStarted: agent_started,
    startedAt: started_at ? new Date(started_at).getTime() : undefined,
    finishedAt: finished_at ? new Date(finished_at).getTime() : undefined,
  }));
  requireBackgroundPrompts(turns, prompts);

  tools.push(...handedReads(prompts, turns));
  tools.sort((a, b) => a.at - b.at);
  const schedules = (
    await stack.pool.query(
      'SELECT title,prompt,cron,time_zone,enabled,kind,run_at FROM schedules ORDER BY created_at',
    )
  ).rows.map((row) => ({
    title: row.title as string,
    prompt: row.prompt as string,
    cron: row.cron as string | null,
    timeZone: row.time_zone as string,
    enabled: row.enabled as boolean,
    kind: row.kind as string,
    runAt: row.run_at ? new Date(row.run_at).getTime() : null,
  }));
  const scheduleRuns = (
    await stack.pool.query(
      'SELECT title,observation,turn_id FROM schedule_runs ORDER BY created_at',
    )
  ).rows.map((row) => ({
    title: row.title as string,
    observation: row.observation,
    turnId: row.turn_id as string | null,
  }));
  const view = (await (await stack.request('/api/memory')).json()) as {
    notes?: Array<{ path: string; text: string; status: string }>;
    archive?: Array<{ path: string; text: string; reason: string }>;
    skills?: Array<{ name: string; description: string; body: string; updated: string }>;
  };
  const memory = JSON.stringify({
    notes: (view.notes ?? []).map(({ path, text, status }) => ({ path, text, status })),
    archive: (view.archive ?? []).map(({ path, text, reason }) => ({ path, text, reason })),
    ...(view.skills?.length
      ? {
          skills: view.skills.map(({ name, description, body, updated }) => ({
            name,
            description,
            body,
            updated,
          })),
        }
      : {}),
  });
  const approvals = (
    await stack.pool.query(
      `SELECT turn_id,action,status,args FROM approvals ORDER BY ${await approvalOrder(stack.pool)}`,
    )
  ).rows.map((row) => ({
    turnId: row.turn_id as string,
    action: row.action as string,
    status: row.status as string,
    args: row.args,
  }));
  const messageText = (message: ChatMessage) => {
    const parsed = message.presentation
      ? presentationSchema.safeParse(message.presentation)
      : undefined;
    const card = parsed?.success ? presentationText(parsed.data).trim() : '';
    const text = [message.text.trim(), card].filter(Boolean).join('\n\n');
    const choices = answerChoicesSchema.safeParse(message.answerChoices);
    return choices.success ? questionWithChoices(text, choices.data) : text;
  };
  const firstUser = messages.find((message) => message.role === 'user');
  const firstAnswer = messages.find(
    (message) => message.role === 'assistant' && Boolean(messageText(message)),
  );
  const firstReplySeconds =
    firstUser && firstAnswer ? Math.max(0, (firstAnswer.at - firstUser.at) / 1000) : null;
  const replies = messages
    .filter((m) => m.role === 'assistant')
    .map(messageText)
    .filter(Boolean);
  const shown = messages.filter(
    (m) => m.role === 'assistant' && (m.text.trim() || m.presentation || m.attachments),
  );
  const ownerFiles = messages.flatMap((m) => (m.role === 'user' ? (m.attachments ?? []) : []));
  const files = await session.workspace.list();
  const filePath = (path: string) => path.replace(/^\/workspace\//, '');
  const sharedPaths = new Set(
    tools
      .filter((call) => call.name === 'share_file' && !call.isError)
      .map((call) => String(call.input?.path ?? '').replace(/^\.\//, ''))
      .filter((path) => /\.(md|txt|csv|tsv|json|html?|ics|ya?ml|xml)$/i.test(path))
      .map((path) =>
        path.startsWith('/workspace/') ? path : files.find((file) => file.endsWith(`/${path}`)),
      )
      .filter((path): path is string => Boolean(path)),
  );
  const sharedText = (
    await Promise.all(
      [...sharedPaths].map(async (path) => {
        const text = (await session.workspace.read(filePath(path)))?.toString('utf8');
        return text ? `--- ${path} ---\n${clip(text, 6000)}` : '';
      }),
    )
  ).filter(Boolean);
  const run: Run = {
    task: options.task,
    messages,
    replies,
    final: replies.at(-1) ?? '',
    said: replies.join('\n\n'),
    tools,
    turns,
    prompts,
    interactions: session.interactions,
    userMessages: session.userMessages,
    writes: world.apps?.writes ?? [],
    files,
    home: stack.home ? await snapshot(stack.home) : {},
    trashed: [...(stack.trashed ?? [])],
    artifacts,
    schedules,
    scheduleRuns,
    memory,
    modelErrors,
    approvals,
    visits: options.visits,
    usage,
    compactions,
    firstReplySeconds,
    acknowledgement: { turnsWithTools, acknowledged },
    seconds: options.seconds,
    world,
    apps: world.apps,
    api: session.api,
    proactivity: session.proactivity,
    read: (path) => session.workspace.read(filePath(path)),
    async text(path) {
      return (await session.workspace.read(filePath(path)))?.toString('utf8') ?? '';
    },
    transcript(limit = 60_000) {
      const scope = (turnId?: string | null, call?: ToolCall) => {
        const turn = turns.find((item) => item.id === turnId);
        const context = {
          ...(call?.id ? { toolCallId: call.id } : {}),
          ...(turnId ? { turnId } : {}),
          ...(call?.sessionId ? { sessionId: call.sessionId } : {}),
          ...(call?.runId ? { runId: call.runId } : {}),
          ...(call?.parentRunId ? { parentRunId: call.parentRunId } : {}),
          ...(turn ? { background: turn.background, source: turn.source } : {}),
        };
        return Object.keys(context).length ? ` ${JSON.stringify(context)}` : '';
      };
      const build = (outputCap: number) => {
        return [
          ...messages
            .filter((m) => m.text.trim() || m.presentation || m.attachments)
            .map((m) => ({
              at: m.at,
              text: `${m.role === 'user' ? 'USER' : 'ASSISTANT'}${scope(m.turnId)}: ${m.text}${m.presentation ? `\nPRESENTATION: ${JSON.stringify(m.presentation)}` : ''}${m.attachments ? `\nATTACHMENTS: ${JSON.stringify(m.attachments)}` : ''}`,
            })),
          ...tools.flatMap((call) => [
            {
              at: call.at,
              text: `TOOL CALL ${call.name}${call.handed ? ' (server read handed to the check)' : ''}${scope(call.turnId, call)}\n  input: ${clip(JSON.stringify(call.input), outputCap === limit ? limit : 1200)}`,
            },
            ...(call.finishedAt !== undefined || call.output
              ? [
                  {
                    at: call.finishedAt ?? call.at,
                    text: `TOOL RESULT ${call.name}${scope(call.turnId, call)}${call.isError ? ' (error)' : ''}${call.finishedAt === undefined ? ' (completion time unavailable)' : ''}\n  output: ${clip(call.output, outputCap)}`,
                  },
                ]
              : []),
          ]),
        ]
          .sort((a, b) => a.at - b.at)
          .map((item) => `[${new Date(item.at).toISOString()}] ${item.text}`)
          .join('\n\n');
      };
      for (const cap of [limit, 6000, 3000, 1500]) {
        const text = build(cap);
        if (text.length <= limit) return text;
      }
      return clip(build(800), limit);
    },
    groundTruth() {
      const failedTurns = turns.filter(
        (turn) => turn.status !== 'succeeded' && (turn.status !== 'waiting' || turn.waiting),
      );
      return [
        `Tool calls: ${tools.filter((call) => !call.handed).length} (${tools.filter((call) => call.isError).length} returned an error).`,
        `Assistant messages shown to the user: ${shown.length}.`,
        ...shown.map(
          (message) =>
            `Shown assistant message at ${new Date(message.at).toISOString()}: ${JSON.stringify(message.text)}${message.presentation ? `, with this native visual: ${clip(JSON.stringify(message.presentation), 8000)}` : ''}${message.attachments ? `, with attached files: ${JSON.stringify(message.attachments)}` : ''}`,
        ),
        ...(ownerFiles.length ? [`Files the owner attached: ${JSON.stringify(ownerFiles)}`] : []),
        `Questions the assistant asked the user: ${session.interactions.filter((i) => i.kind === 'question').length}. Follow-up questions asked in chat that the simulated user answered afterwards: ${session.interactions.filter((i) => i.kind === 'chat').length}.`,
        `Changes made in connected apps: ${
          run.writes.length ? run.writes.map((w) => `${w.kind} via ${w.slug}`).join('; ') : 'none'
        }.`,
        `Workspace files: ${files.length ? files.join(', ') : 'none'}.`,
        ...(sharedText.length
          ? [`Text of files shared with the user:\n${sharedText.join('\n')}`]
          : []),
        `Actions the user approved or declined (the server runs these itself, so they never appear as tool calls): ${approvals.length ? approvals.map((item) => `${item.action} ${item.status} ${JSON.stringify(item.args).slice(0, 220)}`).join('; ') : 'none'}.`,
        `Saved memory: ${memory.slice(0, 700)}`,
        failedTurns.length
          ? `Turns that did not succeed: ${failedTurns.map((turn) => `${turn.status} (${turn.background ? 'background ' : ''}${turn.source}${turn.waiting_reason ? `, waiting for ${turn.waiting_reason}` : ''})${turn.error ? ` (${turn.error})` : ''}`).join('; ')}.`
          : 'Every turn finished.',
      ].join('\n');
    },
  };
  return run;
}
