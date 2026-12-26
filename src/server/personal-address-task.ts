import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ConnectedMcpServer, RuntimeContext, RuntimeResult } from '../ports/agent.ts';
import type { GatekeeperTools } from '../ports/gatekeeper.ts';
import {
  addressDecision,
  AddressEvidenceError,
  type AddressRead,
  type AddressResult,
  type AddressSession,
  type AddressTask,
} from '../ports/personal-address.ts';
import { createGatekeeperExecution } from './gatekeeper-execution.ts';
import { personalAddressRead } from './trust.ts';

const id = z
  .string()
  .min(1)
  .refine((value) => value.trim() === value);
const revision = z.union([id, z.int().nonnegative()]);
const companySchema = z.object({
  instanceId: id,
  crmCompanyId: id,
  revision,
  relationshipRevision: z.int().nonnegative(),
  primaryContactId: id.nullish(),
});
const contactSchema = companySchema.omit({ primaryContactId: true }).extend({
  companyRevision: revision,
  contactId: id,
  displayName: id,
});

function object(value: unknown) {
  return z.record(z.string(), z.unknown()).safeParse(value).data;
}

function siteEvidence(values: AddressResult['values']) {
  const resolved = object(values['location.resolve']);
  const visited = object(values['visit.read']);
  const location = object(resolved?.location) ?? object(resolved?.site) ?? resolved;
  const visit = object(visited?.visit) ?? visited ?? object(resolved?.visit);
  const locationId = location?.locationId ?? location?.id;
  const visitId = visit?.visitId ?? visit?.id ?? resolved?.visitId;
  if (
    location &&
    visit &&
    (visit.locationId !== locationId ||
      (visit.projectId !== undefined && visit.projectId !== location.projectId) ||
      (visit.locationRevision !== undefined && visit.locationRevision !== location.revision))
  )
    throw new AddressEvidenceError();
  const roads = object(values['roads.read']);
  const route = object(values['route.compute']);
  if (
    values['route.compute'] !== undefined &&
    (!route ||
      !roads ||
      !visit ||
      !location ||
      route.locationId !== locationId ||
      route.visitId !== visitId ||
      route.visitRevision !== visit.revision ||
      route.appointment !== visit.plannedStart ||
      route.networkId !== roads.networkId ||
      route.roadRevision !== roads.revision)
  )
    throw new AddressEvidenceError();
  return { locationId, visitId, roads, visit, location };
}

function sourceInput(task: AddressTask, operation: AddressRead, values: AddressResult['values']) {
  const site = siteEvidence(values);
  if (operation === 'visit.read' && task.reads.includes('location.resolve') && !site.location)
    return null;
  if (operation === 'route.compute' && (!site.location || !site.visit || !site.roads)) return null;
  if (operation !== 'crm.company.read' && operation !== 'crm.contact.read') return task.input;
  if (!site.location || (task.reads.includes('visit.read') && !site.visit)) return null;
  if (!site.visitId) return null;
  const locationId = id.parse(site.locationId);
  const visitId = id.parse(site.visitId);
  if (operation === 'crm.company.read') return { locationId, visitId };
  const company = values['crm.company.read'];
  if (!company) return null;
  const { relationshipRevision, primaryContactId } = companySchema.parse(company);
  if (primaryContactId === null) return null;
  return { locationId, visitId, relationshipRevision };
}

function checkRelationship(values: AddressResult['values']) {
  const account = values['crm.company.read'];
  const person = values['crm.contact.read'];
  if (account === undefined && person === undefined) return;
  const company = companySchema.parse(account);
  if (person === undefined) return;
  const contact = contactSchema.parse(person);
  if (
    company.instanceId !== contact.instanceId ||
    company.crmCompanyId !== contact.crmCompanyId ||
    company.relationshipRevision !== contact.relationshipRevision ||
    company.revision !== contact.companyRevision ||
    company.primaryContactId !== contact.contactId
  )
    throw new AddressEvidenceError();
}

function connections(reads: AddressRead[]): ConnectedMcpServer[] {
  return ['inferlab', 'infercrm']
    .map((service) => ({
      connectionId: 'inferos:' + service,
      service,
      pathId: service,
      name: service,
      accountName: 'Personal connection',
      tools: reads
        .filter((op) => op.startsWith('crm.') === (service === 'infercrm'))
        .map((name) => ({
          name,
          inputSchema: { type: 'object' },
        })),
    }))
    .filter((server) => server.tools.length !== 0);
}

export type PersonalRuntime = (
  task: AddressTask,
  servers: ConnectedMcpServer[],
  inputFor: (
    operation: AddressRead,
    values: AddressResult['values'],
  ) => Record<string, unknown> | null,
  authorize: () => Promise<void>,
) => {
  runTurn(context: RuntimeContext): Promise<RuntimeResult>;
  dispose(): Promise<void>;
  take(id?: string): AddressResult;
};

export async function runPersonalAddressTask(
  task: AddressTask,
  session: AddressSession,
  directory: string,
  createRuntime: PersonalRuntime,
) {
  const { signal, authorize } = session;
  await authorize();
  signal.throwIfAborted();
  const servers = connections(task.reads);
  let callId: string | undefined;
  let delivered: string | undefined;
  let invalid: AddressEvidenceError | undefined;
  function checked<T>(parse: () => T) {
    try {
      return parse();
    } catch {
      invalid = new AddressEvidenceError();
      throw invalid;
    }
  }
  const tools: GatekeeperTools = {
    managementUrl: '',
    async servers() {
      return servers;
    },
    async call(connection, tool, input) {
      const operation = personalAddressRead(task.reads, connection, tool);
      const { runId, taskId } = task;
      if (!callId) throw new Error('The native tool call has no initiating turn.');
      const request = { operation, taskId, runId, callId, input };
      callId = undefined;
      const raw = await session.read(request);
      signal.throwIfAborted();
      const decision = checked(() => addressDecision.parse(raw));
      if (
        decision.operation !== operation ||
        decision.taskId !== taskId ||
        decision.runId !== runId ||
        decision.callId !== request.callId
      ) {
        invalid = new AddressEvidenceError();
        throw invalid;
      }
      const status =
        'unavailable' in decision
          ? { operation, unavailable: true, reason: decision.reason }
          : { operation, permitted: !('denied' in decision) };
      return {
        content: [{ type: 'text', text: JSON.stringify(status) }],
        details: decision,
      };
    },
  };
  const gatekeeper = createGatekeeperExecution(tools, authorize);
  const runtime = createRuntime(
    task,
    servers,
    (operation, values) => checked(() => sourceInput(task, operation, values)),
    authorize,
  );
  const unavailable = async (): Promise<never> => {
    throw new Error('Only scoped reads are available in a personal investigation.');
  };
  try {
    const result = await runtime.runTurn({
      threadId: task.bindingId,
      turnId: task.runId,
      sessionId: randomUUID(),
      prompt: task.question,
      taskContext: {
        id: task.runId,
        title: 'Work investigation',
        brief: task.question,
        doneWhen: 'Each selected read has a verified Gatekeeper decision.',
        revision: task.bindingGeneration,
      },
      workspacePath: directory,
      mcpServers: servers,
      history: [],
      attachments: [],
      signal,
      async emit(type, _text, event) {
        if (type === 'tool_start') {
          if (event?.execution.runId !== task.runId || !event.callId || callId)
            throw new Error('The native call has no valid parent.');
          callId = event.callId;
        }
      },
      async integration(action, args, nativeSignal, admit, nested) {
        if (action !== 'CONNECTED_MCP_CALL' || nested) return unavailable();
        personalAddressRead(task.reads, args.connectionId, args.tool);
        await admit?.(false, true);
        return gatekeeper.execute(gatekeeper.prepare(args), nativeSignal);
      },
      async reply(text) {
        await authorize();
        signal.throwIfAborted();
        delivered = z.uuid().parse(text);
      },
      delta() {},
      publish: unavailable,
      requestCredential: unavailable,
      manage: unavailable,
    });
    signal.throwIfAborted();
    if (invalid) throw invalid;
    if (result.status !== 'succeeded' || !result.completed || result.completed !== delivered)
      throw new Error('The native investigation did not deliver its result.');
    const evidence = runtime.take(result.completed);
    siteEvidence(evidence.values);
    checkRelationship(evidence.values);
    await authorize();
    return evidence;
  } catch (error) {
    throw invalid ?? error;
  } finally {
    await runtime.dispose();
  }
}
