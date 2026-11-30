// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createGatekeeperExecution } from '../src/server/gatekeeper-execution.ts';

test('native Gatekeeper approvals preserve exact inputs, recheck admission and expire across restart', async () => {
  let allowed = true;
  const calls: unknown[] = [];
  const tools = {
    managementUrl: 'http://localhost:37987',
    servers: async () => [],
    call: async (...args: unknown[]) => {
      calls.push(args);
      return { result: { status: 'pending', actionId: 2 } };
    },
  };
  const admit = async () => {
    if (!allowed) throw new Error('Central admission revoked');
  };
  const execution = createGatekeeperExecution(tools, admit);
  const request = execution.prepare({
    connectionId: 'inferos:infercrm',
    tool: 'crm_company_create',
    input: { name: 'Synthetic' },
  });
  await execution.validate(request);
  assert.deepEqual(await execution.execute(request), {
    result: { status: 'pending', actionId: 2 },
  });
  assert.deepEqual(calls[0], [
    'inferos:infercrm',
    'crm_company_create',
    { name: 'Synthetic' },
    undefined,
  ]);
  allowed = false;
  await assert.rejects(execution.execute(request), /revoked/);
  allowed = true;
  await assert.rejects(
    createGatekeeperExecution(tools, admit).execute(request),
    /fresh native approval/,
  );
  await assert.rejects(
    execution.execute({ ...request, connectionId: 'legacy-app' }),
    /fresh native approval/,
  );
  assert.equal(calls.length, 1);
});
