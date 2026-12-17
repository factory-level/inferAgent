import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  type CaptureRedactor,
  createCapture,
  createCaptureCollector,
  memorySink,
  type OperationalCollector,
  staticPolicy,
} from '@inferlab/infereval-capture';
import type { OperationalEvent, OperationalParent } from '@inferlab/infereval-capture/shared';
import { createSpoolCollector } from '@inferlab/infereval-capture/node';
import type {
  CaptureModelStep,
  CaptureRun,
  CaptureUsage,
  EvaluationCapture,
} from '../../ports/evaluation-capture.ts';

const settle = (step: CaptureModelStep | undefined, usage: CaptureUsage, output?: unknown) =>
  step?.completed({
    ...(output === undefined ? {} : { output }),
    usage,
    finish_reason: usage.status ?? 'succeeded',
  });

export type { OperationalEvent };

export interface EvaluationScope {
  tenantId: string;
  spaceId: string;
}

export function spoolCollector(options: {
  directory: string;
  payload: 'metadata' | 'filtered';
  revision: string;
  scope: EvaluationScope;
}): OperationalCollector {
  return createSpoolCollector({
    enabled: true,
    directory: options.directory,
    payload: options.payload,
    revision: options.revision,
    retention_hours: 24 * 7,
    max_events: 100_000,
    max_bytes: 500_000_000,
    max_event_bytes: 65_536,
    max_queue: 256,
    writer_wait_ms: 1000,
    writer_batch_events: 32,
    scopes: [
      { app: 'inferagent', company_id: options.scope.tenantId, space_id: options.scope.spaceId },
    ],
  });
}

export function memoryCollector(options: { revision: string; scope: EvaluationScope }): {
  collector: OperationalCollector;
  events: OperationalEvent[];
} {
  const memory = memorySink({ maxEvents: 1_000_000 });
  return {
    events: memory.events,
    collector: createCaptureCollector(
      {
        enabled: true,
        payload: 'filtered',
        revision: options.revision,
        retention_hours: 24,
        max_bytes: 2_000_000_000,
        max_event_bytes: 1_048_576,
        max_queue: 4096,
        scopes: [
          {
            app: 'inferagent',
            company_id: options.scope.tenantId,
            space_id: options.scope.spaceId,
          },
        ],
      },
      memory.sink,
    ),
  };
}

export function capturePolicy(mode: 'metadata' | 'filtered', revision: string) {
  return staticPolicy({ revision, apps: { inferagent: mode } });
}

export function createEvaluationCapture(options: {
  collector: OperationalCollector;
  policy: ReturnType<typeof capturePolicy>;
  scope: EvaluationScope;
  owner: string;
  redact?: CaptureRedactor;
}): EvaluationCapture {
  const owner = `opaque:${createHash('sha256').update(options.owner).digest('hex').slice(0, 32)}`;
  const capture = createCapture({
    app: 'inferagent',
    runtime: 'pi',
    collector: options.collector,
    policy: options.policy,
    ...(options.redact ? { redact: options.redact } : {}),
  });
  const calls = new AsyncLocalStorage<{ run: CaptureRun; callId: string }>();
  async function run(input: Parameters<EvaluationCapture['run']>[0]): Promise<CaptureRun> {
    const source = await capture.source(
      { tenantId: options.scope.tenantId, spaceId: options.scope.spaceId },
      input.entrypoint,
      { owner_id: owner, ...input.native },
    );
    const session = capture.session(source, {
      runId: input.runId,
      episodeId: input.episodeId,
      ...(input.parent ? { parent: input.parent as OperationalParent } : {}),
      ...(input.resumed ? { resumed: { reason: input.resumed } } : {}),
    });
    return {
      runId: session.runId,
      episodeId: session.episodeId,
      recording: session.recording,
      catalog: (tools) => session.catalog(tools),
      model: (operation, request) => session.model(operation, request),
      billed: (operation, request, usage) => settle(session.model(operation, request), usage),
      tool: session.tool,
      approval: {
        requested: (callId, name, args, actionId) =>
          session.approval.requested(callId, name, args, { link: { action_id: actionId } }),
        answered: (callId, decision, actionId, decidedBy) =>
          session.approval.answered(callId, decision, {
            link: { action_id: actionId, origin_call_id: callId, origin_run_id: session.runId },
            decided_by: { kind: decidedBy },
          }),
      },
      action: {
        committed: (callId, actionId, name, result) =>
          session.action.committed(
            { action_id: actionId, origin_call_id: callId, origin_run_id: session.runId },
            { name, result },
            { callId },
          ),
        unknown: (callId, actionId, reason) =>
          session.action.unknown(
            { action_id: actionId, origin_call_id: callId, origin_run_id: session.runId },
            reason,
            { callId },
          ),
        failed: (callId, actionId, name, error) =>
          session.tool.error(callId, name, error, {
            link: { action_id: actionId, origin_call_id: callId, origin_run_id: session.runId },
          }),
      },
      delegate: (callId, child) =>
        session.delegate(callId, child as Parameters<typeof session.delegate>[1]),
      delegated: (callId, status, childEpisodeId) =>
        session.delegation.result(
          callId,
          { status },
          childEpisodeId ? { child: { episode_id: childEpisodeId } } : undefined,
        ),
      cancelled: (status) => session.cancellation.observed(status),
      terminal: (status, payload) => session.terminal(status, payload),
      seal: () => session.seal(),
    };
  }
  return {
    run,
    within: (value, callId, work) => calls.run({ run: value, callId }, work),
    current: () => calls.getStore(),
    async model(operation, entrypoint, request, invoke, modelOptions) {
      const active = calls.getStore();
      const id = randomUUID();
      const owner =
        active?.run ??
        (await run({ entrypoint, runId: id, episodeId: id, native: {} }).catch(() => undefined));
      const step = owner?.model(operation, { task: entrypoint, ...request });
      const usages: CaptureUsage[] = [];
      let status = 'model_failed';
      try {
        const result = await invoke((usage) => usages.push(usage));
        const output = modelOptions?.privateOutput ? undefined : result;
        if (usages.length) settle(step, usages[0], output);
        else step?.completed(output === undefined ? {} : { output });
        for (const usage of usages.slice(1)) owner?.billed(operation, { task: entrypoint }, usage);
        status = 'model_returned';
        return result;
      } catch (error) {
        if (usages.length) settle(step, usages[0]);
        else step?.failed(error);
        for (const usage of usages.slice(1)) owner?.billed(operation, { task: entrypoint }, usage);
        throw error;
      } finally {
        if (!active) {
          owner?.terminal(status);
          owner?.seal();
        }
      }
    },
    async billed(entrypoint, operation, usage) {
      const id = randomUUID();
      const owner = await run({ entrypoint, runId: id, episodeId: id, native: {} }).catch(
        () => undefined,
      );
      owner?.billed(operation, { task: entrypoint }, usage);
      owner?.terminal(usage.status === 'failed' ? 'model_failed' : 'model_returned');
      owner?.seal();
    },
    flush: () => capture.flush(),
  };
}
