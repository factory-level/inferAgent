import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import {
  type CaptureRedactor,
  createCapture,
  createCaptureCollector,
  memorySink,
  type ModelObservation,
  type OperationalCollector,
  staticPolicy,
} from '@inferlab/infereval-capture';
import type { OperationalEvent, OperationalParent } from '@inferlab/infereval-capture/shared';
import { createSpoolCollector } from '@inferlab/infereval-capture/node';
import type {
  CaptureModel,
  CaptureModelStep,
  CaptureOperation,
  CaptureRun,
  CaptureUsage,
  EvaluationCapture,
} from '../../ports/evaluation-capture.ts';

type PriceReceipt = NonNullable<Completion['price']>;

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

export function priceReceipt(usage: CaptureUsage): PriceReceipt {
  const signature = usage.pricingSignature ? { pricing_signature: usage.pricingSignature } : {};
  if (finite(usage.costUsd))
    return {
      amount_usd: usage.costUsd,
      source: usage.pricing === 'reported' ? 'provider' : 'sdk_estimate',
      billing: 'billed',
      ...signature,
    };
  if (finite(usage.estimateUsd))
    return {
      amount_usd: null,
      source: 'sdk_estimate',
      billing: 'plan_estimate',
      estimate_usd: usage.estimateUsd,
      ...signature,
    };
  return { amount_usd: null, source: 'unavailable', ...signature };
}

const modelOf = (usage: CaptureModel): CaptureModel | undefined =>
  usage.provider || usage.model
    ? {
        ...(usage.provider ? { provider: usage.provider } : {}),
        ...(usage.model ? { model: usage.model } : {}),
      }
    : undefined;

type Completion = NonNullable<Parameters<ModelObservation['completed']>[0]>;

const completion = (response: Parameters<CaptureModelStep['completed']>[0] = {}): Completion => {
  const { usage } = response;
  const answered = usage && modelOf(usage);
  return {
    ...response,
    ...(answered ? { answered } : {}),
    ...(usage ? { price: priceReceipt(usage) } : {}),
  };
};

const observed = (step: ModelObservation): CaptureModelStep => ({
  delta: (text) => step.delta(text),
  failed: (error) => step.failed(error),
  completed: (response) => step.completed(completion(response)),
});

const billedCompletion = (usage: CaptureUsage) =>
  completion({ usage, finish_reason: usage.status ?? 'succeeded' });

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
  const sourceFor = (entrypoint: string, native: Record<string, string>) =>
    capture.source(
      { tenantId: options.scope.tenantId, spaceId: options.scope.spaceId },
      entrypoint,
      { owner_id: owner, ...native },
    );
  async function billed(entrypoint: string, operation: CaptureOperation, usage: CaptureUsage) {
    const source = await sourceFor(entrypoint, {}).catch(() => undefined);
    const requested = modelOf(usage);
    if (source)
      await capture
        .model(
          source,
          operation,
          () => ({ task: entrypoint }),
          async () => usage,
          {
            ...(requested ? { requested } : {}),
            ...(usage.id ? { requestId: usage.id } : {}),
            completion: billedCompletion,
          },
        )
        .catch(() => undefined);
  }
  async function run(input: Parameters<EvaluationCapture['run']>[0]): Promise<CaptureRun> {
    const source = await sourceFor(input.entrypoint, input.native);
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
      model: (operation, request, requested, requestId) =>
        observed(
          session.model(operation, request, {
            ...(requested ? { requested } : {}),
            ...(requestId ? { requestId } : {}),
          }),
        ),
      billed: (operation, request, usage) => {
        const requested = modelOf(usage);
        settle(
          observed(
            session.model(operation, request, {
              ...(requested ? { requested } : {}),
              ...(usage.id ? { requestId: usage.id } : {}),
            }),
          ),
          usage,
        );
      },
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
      if (!active) {
        const source = await sourceFor(entrypoint, {}).catch(() => undefined);
        if (source) {
          const usages: CaptureUsage[] = [];
          try {
            const result = await capture.model(
              source,
              operation,
              () => ({ task: entrypoint, ...request }),
              () => invoke((usage) => usages.push(usage)),
              {
                completion: () => (usages[0] ? billedCompletion(usages[0]) : {}),
                ...(modelOptions?.privateOutput ? { content: 'omit' as const } : {}),
                ...(modelOptions?.requestId ? { requestId: modelOptions.requestId } : {}),
              },
            );
            for (const usage of usages.slice(1)) await billed(entrypoint, operation, usage);
            return result;
          } catch (error) {
            for (const usage of usages) await billed(entrypoint, operation, usage);
            throw error;
          }
        }
      }
      const id = randomUUID();
      const owner =
        active?.run ??
        (await run({ entrypoint, runId: id, episodeId: id, native: {} }).catch(() => undefined));
      const usages: CaptureUsage[] = [];
      let status = 'model_failed';
      let settled: { result: Awaited<ReturnType<typeof invoke>> } | { error: unknown };
      try {
        settled = { result: await invoke((usage) => usages.push(usage)) };
        status = 'model_returned';
      } catch (error) {
        settled = { error };
      }
      const output =
        'result' in settled && !modelOptions?.privateOutput ? settled.result : undefined;
      const [first, ...rest] = usages;
      const opening = { task: entrypoint, ...request };
      if (first)
        settle(
          owner?.model(operation, opening, modelOf(first), modelOptions?.requestId),
          first,
          output,
        );
      else {
        const step = owner?.model(operation, opening, undefined, modelOptions?.requestId);
        if ('error' in settled) step?.failed(settled.error);
        else step?.completed(output === undefined ? {} : { output });
      }
      for (const usage of rest) owner?.billed(operation, { task: entrypoint }, usage);
      try {
        if ('error' in settled) throw settled.error;
        return settled.result;
      } finally {
        if (!active) {
          owner?.terminal(status);
          owner?.seal();
        }
      }
    },
    billed,
    flush: () => capture.flush(),
  };
}
