import { randomUUID } from 'node:crypto';
import type { Agent } from '../../ports/agent.ts';
import type { Computer, Workspace } from '../../ports/computer.ts';
import {
  addressDecision,
  type AddressRead,
  type AddressResult,
  type AddressTask,
} from '../../ports/personal-address.ts';

const forbidden = async (): Promise<never> => {
  throw new Error('Personal investigations can only use the admitted Gatekeeper reads.');
};

export const restrictedComputer: Computer = {
  act: forbidden,
  download: forbidden,
  upload: forbidden,
  screenshot: forbidden,
  control: forbidden,
  async *view() {
    await forbidden();
  },
  screenStatus: () => ({ state: 'unavailable' }),
  injectCredentials: forbidden,
  fillCard: forbidden,
  cardDestinations: forbidden,
  checkoutImage: forbidden,
  currentPage: forbidden,
  hold: forbidden,
  close: forbidden,
  clear: forbidden,
  discard: forbidden,
  async dispose() {},
};

export const restrictedWorkspace: Workspace = {
  available: () => false,
  readArtifact: forbidden,
  writeArtifact: forbidden,
  open: () => ({
    path: '/workspace',
    instructions: 'This investigation has no shell or file access.',
    available: () => false,
    exec: forbidden,
  }),
  async dispose() {},
};

export function createAddressInvestigator(
  task: AddressTask,
  tools: Map<AddressRead, string>,
  inputFor: (
    operation: AddressRead,
    values: AddressResult['values'],
  ) => Record<string, unknown> | null,
) {
  let result: AddressResult | undefined;
  const agent: Agent = {
    async open(options) {
      if (options.runId !== task.runId || options.threadId !== task.bindingId)
        throw new Error('This task belongs to a different personal agent turn.');
      const controller = new AbortController();
      return {
        resumed: false,
        abort: () => controller.abort(),
        dispose: () => controller.abort(),
        async prompt() {
          const values: AddressResult['values'] = {};
          const children: AddressResult['children'] = [];
          for (const operation of task.reads) {
            controller.signal.throwIfAborted();
            if (options.shouldStop()) throw new Error('The personal investigation stopped.');
            const input = inputFor(operation, values);
            if (!input) continue;
            const tool = options.tools.find(({ name }) => name === tools.get(operation));
            if (!tool) throw new Error('The selected Gatekeeper read is unavailable.');
            const reply = await tool.execute(input);
            controller.signal.throwIfAborted();
            const decision = addressDecision.parse(reply.details);
            if (
              decision.operation !== operation ||
              decision.taskId !== task.taskId ||
              decision.runId !== options.runId ||
              children.some(
                (child) =>
                  child.callId === decision.callId || child.decisionId === decision.decisionId,
              )
            )
              throw new Error('The selected read returned an unrelated decision.');
            if (!('value' in decision)) children.push(decision);
            else {
              const { value, ...child } = decision;
              children.push(child);
              values[operation] = value;
            }
          }
          if (!children.length) throw new Error('No selected read could run.');
          result = {
            runId: options.runId,
            taskId: task.taskId,
            turnId: task.turnId,
            resultId: randomUUID(),
            children,
            values,
          };
          options.onEvent({ type: 'final', text: result.resultId });
        },
      };
    },
    dispose() {},
  };
  return {
    agent,
    take(id?: string) {
      if (!result || result.resultId !== id)
        throw new Error('The native task did not complete with the verified reads.');
      const current = result;
      result = undefined;
      return current;
    },
  };
}
