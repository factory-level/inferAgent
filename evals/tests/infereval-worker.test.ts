import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { runJob, type WorkerJob } from '../src/infereval-worker.ts';

test('an InferEval case returns its evidence with the request the model received', async () => {
  const job: WorkerJob = {
    id: 'one',
    runId: randomUUID(),
    threadId: randomUUID(),
    at: '2027-01-04T09:00:00.000Z',
    scope: { tenantId: randomUUID(), spaceId: randomUUID() },
    question: 'Read bills/one.md and tell me the total.',
    files: { 'bills/one.md': 'Total: $12.00\n' },
    call: { id: 'call-one', name: 'read', input: { path: 'bills/one.md' } },
    answer: 'The total is $12.00.',
  };
  const first = await runJob(job);
  assert.equal(first.modelCalls, 2);
  assert.equal(first.reply, job.answer);
  assert.match(first.request.system, /You are inferAgent/);
  assert.ok(first.request.messages.some((message) => message.content.includes(job.question)));
  assert.ok(first.request.tools.some((tool) => tool.name === 'read'));
  const kinds = first.events.map((event) => event.kind);
  assert.deepEqual(
    kinds.filter((kind) => kind.startsWith('tool.')),
    ['tool.requested', 'tool.result'],
  );
  assert.deepEqual(kinds.slice(-2), ['run.terminal', 'capture.seal']);
  assert.match(
    JSON.stringify(first.events.find((event) => event.kind === 'tool.result')!.payload),
    /12\.00/,
  );
  // A retried request is the same request, so InferEval counts it once.
  const again = await runJob({ ...job, id: 'two', runId: randomUUID(), threadId: randomUUID() });
  assert.deepEqual(again.request, first.request);
});
