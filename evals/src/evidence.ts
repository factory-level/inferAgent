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

export function evidenceCost(events: readonly OperationalEvent[], since?: Date): EvidenceCost {
  const tasks = new Map<string, unknown>();
  for (const event of events)
    if (event.kind === 'model.request' && event.correlation.model_request_id)
      tasks.set(event.correlation.model_request_id, (event.payload as { task?: unknown }).task);
  const billed = events.filter(
    (event) =>
      event.kind === 'model.response' &&
      (event.payload as Measured).finish_reason !== undefined &&
      (!since || Date.parse(event.observed_at) >= +since),
  );
  const measured = billed.map((event) => event.payload as Measured);
  const amounts = measured.map((payload) =>
    payload.finish_reason === 'cancelled' ? null : (payload.price?.amount_usd ?? null),
  );
  const spent = measured.map(
    (payload) => payload.price?.amount_usd ?? payload.price?.estimate_usd ?? 0,
  );
  return {
    calls: billed.length,
    tokens: measured.reduce((total, { usage_observation: usage = {} }) => {
      const units = [
        usage.input_units,
        usage.output_units,
        usage.cache_read_units,
        usage.cache_write_units,
      ];
      return total + units.reduce<number>((sum, value) => sum + (value ?? 0), 0);
    }, 0),
    costUsd:
      amounts.length && amounts.every((amount) => amount !== null)
        ? amounts.reduce<number>((total, amount) => total + amount!, 0)
        : null,
    spentUsd: spent.reduce((total, amount) => total + amount, 0),
    unpriced: measured.filter(
      (payload, index) => payload.finish_reason === 'succeeded' && spent[index] === 0,
    ).length,
    compactions: billed.filter(
      (event) => tasks.get(event.correlation.model_request_id ?? '') === 'pi.compaction',
    ).length,
  };
}

export function assertLedgerAgrees(
  evidence: Pick<EvidenceCost, 'calls' | 'tokens'> & { costUsd: number | null },
  ledger: { calls: number; tokens: number; costUsd: number | null },
) {
  const cost = (value: number | null) => (value === null ? 'unpriced' : value.toFixed(9));
  if (
    evidence.calls !== ledger.calls ||
    evidence.tokens !== ledger.tokens ||
    cost(evidence.costUsd) !== cost(ledger.costUsd)
  )
    throw new Error(
      `Evidence cost disagrees with the model_usage ledger: evidence ${evidence.calls} request(s), ${evidence.tokens} token(s), ${cost(evidence.costUsd)} USD; ledger ${ledger.calls} request(s), ${ledger.tokens} token(s), ${cost(ledger.costUsd)} USD.`,
    );
}
