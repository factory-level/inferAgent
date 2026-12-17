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
