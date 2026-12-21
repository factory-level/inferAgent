import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { GatekeeperTools } from '../ports/gatekeeper.ts';
import { discoveryOpeningSchema, nativeApprovalReferenceSchema } from '../shared/discovery.ts';
import { assertInferlabWorkAccess } from './inferlab-auth.ts';

const querySchema = nativeApprovalReferenceSchema.extend({
  actionId: z.coerce.number().int().positive().safe(),
});
const pendingSchema = z.object({
  result: z.object({
    status: z.literal('pending'),
    actionId: z.number().int().positive().safe(),
  }),
});

export function registerGatekeeperReview(app: FastifyInstance, tools: GatekeeperTools | undefined) {
  app.get('/api/gatekeeper/review', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const target = querySchema.safeParse(request.query);
    if (!target.success)
      return reply.code(400).send({ error: 'Invalid native approval reference.' });
    await assertInferlabWorkAccess(app);
    if (!tools)
      return reply
        .code(503)
        .send({ error: 'The inferOS Gatekeeper connection is not configured.' });
    const outcome = await tools.call(target.data.connectionId, '__inferos_action_result', {
      actionId: target.data.actionId,
    });
    await assertInferlabWorkAccess(app);
    const pending = pendingSchema.safeParse(outcome);
    if (!pending.success || pending.data.result.actionId !== target.data.actionId)
      return reply.code(409).send({
        error: 'This native action no longer has a pending outcome. Check its current result.',
      });
    const opening = discoveryOpeningSchema.safeParse({ kind: 'link', href: tools.managementUrl });
    if (!opening.success)
      return reply
        .code(502)
        .send({ error: 'The configured native approval destination is invalid.' });
    return opening.data;
  });
}
