// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { GatekeeperTools } from '../ports/gatekeeper.ts';
import type { EvaluationCapture } from '../ports/evaluation-capture.ts';

const input = z.object({
  connectionId: z.enum(['inferos:inferlab', 'inferos:infercrm']),
  tool: z.string().min(1),
  input: z.record(z.string(), z.unknown()).default({}),
});

export function createGatekeeperExecution(
  tools: GatekeeperTools | undefined,
  admit: () => Promise<void>,
  capture?: EvaluationCapture,
) {
  const epoch = randomUUID();
  const approval = input.extend({ gatekeeperEpoch: z.literal(epoch) });
  const validate = async (args: Record<string, unknown>) => {
    if (!tools) throw new Error('The inferOS Gatekeeper connection is not configured.');
    const parsed = approval.safeParse(args);
    if (!parsed.success)
      throw Object.assign(new Error('This Gatekeeper request needs a fresh native approval.'), {
        notRun: true,
      });
    await admit();
    return parsed.data;
  };
  return {
    prepare: (args: Record<string, unknown>) => ({ ...input.parse(args), gatekeeperEpoch: epoch }),
    validate,
    async execute(args: Record<string, unknown>, signal?: AbortSignal) {
      const request = await validate(args);
      signal?.throwIfAborted();
      const at = capture?.current();
      at?.run.delegate(at.callId, { app: 'inferos', runtime: 'gatekeeper' });
      try {
        const result = await tools!.call(
          request.connectionId,
          request.tool,
          request.input,
          signal,
          at ? { runId: at.run.runId, callId: at.callId } : undefined,
        );
        at?.run.delegated(at.callId, 'succeeded');
        return result;
      } catch (error) {
        at?.run.delegated(at.callId, 'failed');
        throw error;
      }
    },
  };
}
