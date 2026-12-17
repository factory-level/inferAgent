import type { OperationalEvent } from '../../src/providers/infereval/index.ts';
import type { GraderInputs, ToolText } from './grader-inputs.ts';

export interface EvidenceRun {
  runId: string;
  sessionId: string;
  turnId?: string;
  parentRunId?: string;
}

export interface EvidenceTool {
  callId: string;
  name: string;
  run: EvidenceRun;
  at: number;
  finishedAt?: number;
  isError: boolean;
}

const runOf = (event: OperationalEvent): EvidenceRun => ({
  runId: event.run_id,
  sessionId: event.episode_id,
  ...(event.source.native.turn_id ? { turnId: event.source.native.turn_id } : {}),
  ...(event.source.native.parent_run_id ? { parentRunId: event.source.native.parent_run_id } : {}),
});

export function evidenceRuns(events: readonly OperationalEvent[]) {
  const runs = new Map<string, EvidenceRun>();
  for (const event of events) if (!runs.has(event.run_id)) runs.set(event.run_id, runOf(event));
  return runs;
}

export function evidenceTools(events: readonly OperationalEvent[]): EvidenceTool[] {
  const tools = new Map<string, EvidenceTool>();
  for (const event of events) {
    const callId = event.correlation.call_id;
    if (!callId || event.correlation.action_id) continue;
    if (event.kind === 'tool.requested') {
      if (tools.has(callId)) throw new Error(`Evidence repeats tool call ${callId}.`);
      tools.set(callId, {
        callId,
        name: String((event.payload as { name?: unknown }).name),
        run: runOf(event),
        at: Date.parse(event.observed_at),
        isError: false,
      });
    } else if (['tool.result', 'tool.error', 'tool.denied'].includes(event.kind)) {
      const tool = tools.get(callId);
      if (!tool) throw new Error(`Evidence settles tool call ${callId} it never requested.`);
      tool.finishedAt = Date.parse(event.observed_at);
      tool.isError = event.kind !== 'tool.result';
    }
  }
  return [...tools.values()];
}

export function modelFailures(events: readonly OperationalEvent[]) {
  return events.flatMap((event) => {
    const payload = event.payload as {
      type?: unknown;
      error_type?: unknown;
      error_status?: unknown;
    };
    const failed =
      (event.kind === 'native.event' && payload.type === 'model.failed') ||
      (event.kind === 'model.response' &&
        (event.payload as { finish_reason?: unknown }).finish_reason === 'failed');
    return failed
      ? [
          `Model request failed (${String(payload.error_type ?? 'failed')}${payload.error_status ? ` ${String(payload.error_status)}` : ''}).`,
        ]
      : [];
  });
}

export function assertComplete(events: readonly OperationalEvent[]) {
  const lost = events.filter(
    (event) => event.kind === 'source.loss' || (event.seal?.loss_count ?? 0) > 0,
  );
  if (lost.length) throw new Error(`Evaluation evidence lost ${lost.length} record(s).`);
}

export function joinToolText(tools: readonly EvidenceTool[], inputs: GraderInputs) {
  const text = new Map<string, ToolText>();
  const unmatched = tools.filter((tool) => !inputs.toolText.has(tool.callId));
  const extra = [...inputs.toolText.keys()].filter(
    (callId) => !tools.some((tool) => tool.callId === callId),
  );
  if (unmatched.length || extra.length)
    throw new Error(
      `Grader tool text does not match the evidence: ${unmatched.length} evidence call(s) without text, ${extra.length} text call(s) without evidence (${[...unmatched.map((tool) => tool.callId), ...extra].slice(0, 5).join(', ')}).`,
    );
  for (const tool of tools) text.set(tool.callId, inputs.toolText.get(tool.callId)!);
  return text;
}

export function joinInstructions(
  runs: ReadonlyMap<string, EvidenceRun>,
  inputs: GraderInputs,
): Array<{ turnId: string; sessionId: string; instruction: string }> {
  return [...inputs.instructions].flatMap(([runId, instructions]) => {
    const run = runs.get(runId);
    if (!run?.turnId) throw new Error(`Grader instructions name run ${runId} with no evidence.`);
    return instructions.map((instruction) => ({
      turnId: run.turnId!,
      sessionId: run.sessionId,
      instruction,
    }));
  });
}

export interface EvidenceCost {
  calls: number;
  tokens: number;
  costUsd: number | null;
  spentUsd: number;
  unpriced: number;
  compactions: number;
}

export interface PricedRequest {
  id: string;
  runId: string;
  at: number;
  task?: unknown;
  finishReason: string;
  tokens: number;
  amountUsd: number | null;
  spentUsd: number;
}

export interface LedgerRow {
  id: string;
  run_id: string | null;
  cost_usd: number | null;
  details: Record<string, unknown>;
}

interface Measured {
  finish_reason?: string;
  usage_observation?: {
    input_units?: number;
    output_units?: number;
    cache_read_units?: number;
    cache_write_units?: number;
  };
  price?: { amount_usd: number | null; estimate_usd?: number };
}

const CACHE_WARM = 'pi.cache_warm';

export function pricedRequests(events: readonly OperationalEvent[]): PricedRequest[] {
  const tasks = new Map<string, unknown>();
  for (const event of events)
    if (event.kind === 'model.request' && event.correlation.model_request_id)
      tasks.set(event.correlation.model_request_id, (event.payload as { task?: unknown }).task);
  return events.flatMap((event) => {
    const payload = event.payload as Measured;
    const id = event.correlation.model_request_id;
    if (
      event.kind !== 'model.response' ||
      payload.finish_reason === undefined ||
      !id ||
      tasks.get(id) === CACHE_WARM
    )
      return [];
    const usage = payload.usage_observation ?? {};
    return [
      {
        id,
        runId: event.run_id,
        at: Date.parse(event.observed_at),
        task: tasks.get(id),
        finishReason: payload.finish_reason,
        tokens:
          (usage.input_units ?? 0) +
          (usage.output_units ?? 0) +
          (usage.cache_read_units ?? 0) +
          (usage.cache_write_units ?? 0),
        amountUsd: payload.price?.amount_usd ?? null,
        spentUsd: payload.price?.amount_usd ?? payload.price?.estimate_usd ?? 0,
      },
    ];
  });
}

export function evidenceCost(events: readonly OperationalEvent[], since?: Date): EvidenceCost {
  const requests = pricedRequests(events).filter((request) => !since || request.at >= +since);
  const amounts = requests.map((request) =>
    request.finishReason === 'cancelled' ? null : request.amountUsd,
  );
  return {
    calls: requests.length,
    tokens: requests.reduce((total, request) => total + request.tokens, 0),
    costUsd:
      amounts.length && amounts.every((amount) => amount !== null)
        ? amounts.reduce<number>((total, amount) => total + amount!, 0)
        : null,
    spentUsd: requests.reduce((total, request) => total + request.spentUsd, 0),
    unpriced: requests.filter(
      (request) => request.finishReason === 'succeeded' && request.spentUsd === 0,
    ).length,
    compactions: requests.filter((request) => request.task === 'pi.compaction').length,
  };
}

const ledgerKey = (row: LedgerRow) =>
  typeof row.details.requestRef === 'string' ? row.details.requestRef : row.id;

const ledgerTokens = (row: LedgerRow) =>
  ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'].reduce(
    (sum, key) => sum + (Number(row.details[key]) || 0),
    0,
  );

const usd = (value: number | null) => (value === null ? 'unpriced' : value.toFixed(9));

export function assertLedgerAgrees(requests: readonly PricedRequest[], rows: readonly LedgerRow[]) {
  const ids = new Map(requests.map((request) => [request.id, request]));
  const runs = new Set(requests.map((request) => request.runId));
  const ledger = new Map(
    rows
      .filter(
        (row) =>
          row.details.operation !== 'cache_warm' &&
          (ids.has(ledgerKey(row)) || (row.run_id !== null && runs.has(row.run_id))),
      )
      .map((row) => [ledgerKey(row), row]),
  );
  const problems = [
    ...requests.flatMap((request) => {
      const row = ledger.get(request.id);
      if (!row) return [`request ${request.id} is missing from the ledger`];
      return ledgerTokens(row) !== request.tokens || usd(row.cost_usd) !== usd(request.amountUsd)
        ? [
            `request ${request.id}: evidence ${request.tokens} token(s), ${usd(request.amountUsd)} USD; ledger ${ledgerTokens(row)} token(s), ${usd(row.cost_usd)} USD`,
          ]
        : [];
    }),
    ...[...ledger.keys()]
      .filter((key) => !ids.has(key))
      .map((key) => `ledger request ${key} is missing from the evidence`),
  ];
  if (problems.length)
    throw new Error(
      `Evidence cost disagrees with the model_usage ledger: ${problems.slice(0, 5).join('; ')}${problems.length > 5 ? `; and ${problems.length - 5} more` : ''}.`,
    );
}
