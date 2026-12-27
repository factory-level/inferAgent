// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import { newWebSocketRpcSession, type RpcTarget, type RpcStub } from 'capnweb';
import { z } from 'zod';
import type { GatekeeperCallOrigin, GatekeeperTools } from '../../ports/gatekeeper.ts';
import type { DiscoveredTool } from '../../ports/discovered.ts';

const configSchema = z
  .object({
    origin: z.url().refine((value) => {
      const url = new URL(value);
      return (
        url.origin === value &&
        (url.protocol === 'https:' ||
          (url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
      );
    }),
    connectionKey: z
      .string()
      .regex(/^[0-9a-f]{64}:[0-9a-f]{64}$/)
      .optional(),
    token: z.string().min(32).optional(),
    userId: z.string().min(1),
    workspaceId: z.string().regex(/^[0-9a-f]{64}$/),
    gadgetId: z.number().int().nonnegative(),
    spaceId: z.uuid().optional(),
  })
  .refine((config) => (config.connectionKey === undefined) !== (config.token === undefined), {
    message: 'inferOS Gatekeeper needs exactly one of connectionKey and token.',
  })
  .refine(
    (config) =>
      config.connectionKey === undefined ||
      config.connectionKey.startsWith(`${config.workspaceId}:`),
    { message: 'inferOS connection key belongs to another workspace.' },
  );

interface Bridge extends RpcTarget {
  listTools(connection: string): Promise<DiscoveredTool[]>;
  callTool(
    connection: string,
    name: string,
    input: Record<string, unknown>,
    origin?: GatekeeperCallOrigin,
  ): Promise<unknown>;
  getActionResult(connection: string, id: number): Promise<unknown>;
}
interface Gadget extends RpcTarget {
  connectToGadget(): Promise<RpcStub<Bridge>>;
}
interface Workspace extends RpcTarget {
  getGadget(id: number): Promise<RpcStub<Gadget>>;
}
interface User extends RpcTarget {
  whoami(): Promise<{ id: string }>;
  openWorkspace(id: string): Promise<RpcStub<Workspace>>;
}
interface GadgetConnection extends Gadget {
  getMetadata(): Promise<{ workspaceId: string; gadgetId: number; connectedAs: { id: string } }>;
}
interface Api extends RpcTarget {
  connectGadget(key: string): Promise<RpcStub<GadgetConnection>>;
  authenticate(token: string): Promise<RpcStub<User>>;
}
const resultTool = '__inferos_action_result';

export function createInferosGatekeeper(
  raw: string | undefined,
  open: (endpoint: string) => RpcStub<Api> = (endpoint) => newWebSocketRpcSession<Api>(endpoint),
): GatekeeperTools | undefined {
  if (!raw) return undefined;
  const config = configSchema.parse(JSON.parse(raw));
  const managementUrl = new URL(`/workspace/${config.workspaceId}`, config.origin);
  if (config.spaceId) managementUrl.searchParams.set('space', config.spaceId);
  const connectionsUrl = new URL(managementUrl);
  connectionsUrl.searchParams.set('w', String(config.gadgetId));
  connectionsUrl.searchParams.set('showConnections', 'true');
  async function legacyGadget(api: RpcStub<Api>, token: string) {
    using user = await api.authenticate(token);
    if ((await user.whoami()).id !== config.userId)
      throw new Error('inferOS connection belongs to a different user.');
    using workspace = await user.openWorkspace(config.workspaceId);
    return await workspace.getGadget(config.gadgetId);
  }
  async function keyedGadget(api: RpcStub<Api>, key: string) {
    const gadget = await api.connectGadget(key);
    try {
      const metadata = await gadget.getMetadata();
      if (metadata.connectedAs.id !== config.userId)
        throw new Error('inferOS connection belongs to a different user.');
      if (metadata.workspaceId !== config.workspaceId || metadata.gadgetId !== config.gadgetId)
        throw new Error('inferOS connection key opens a different Gadget.');
    } catch (error) {
      gadget[Symbol.dispose]();
      throw error;
    }
    return gadget;
  }
  async function use<T>(operation: (bridge: RpcStub<Bridge>) => Promise<T>, signal?: AbortSignal) {
    const abort = AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]);
    abort.throwIfAborted();
    const endpoint = new URL('/api', config.origin);
    endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
    using api = open(endpoint.href);
    const cancel = () => api[Symbol.dispose]();
    abort.addEventListener('abort', cancel, { once: true });
    try {
      using gadget = config.connectionKey
        ? await keyedGadget(api, config.connectionKey)
        : await legacyGadget(api, config.token ?? '');
      using bridge = await gadget.connectToGadget();
      const result = await operation(bridge);
      abort.throwIfAborted();
      return result;
    } finally {
      abort.removeEventListener('abort', cancel);
    }
  }
  return {
    managementUrl: managementUrl.href,
    connectionsUrl: connectionsUrl.href,
    async servers(signal) {
      return Promise.all(
        ['inferlab', 'infercrm'].map(async (connection) => {
          const tools = await use((bridge) => bridge.listTools(connection), signal);
          if (tools.some((tool) => tool.name === resultTool))
            throw new Error('inferOS tool name conflicts with action status.');
          return {
            connectionId: `inferos:${connection}`,
            pathId: connection,
            service: connection,
            name: connection === 'infercrm' ? 'inferCRM' : 'inferlab',
            accountName: 'Managed through inferOS Gatekeeper',
            instructions:
              'Writes return pending until approved in inferOS. Pending is not success. Never retry an uncertain write or use browser access to bypass a refusal. Check an existing action with __inferos_action_result.',
            tools: [
              ...tools,
              {
                name: resultTool,
                description:
                  'Read the outcome of an existing inferOS action. This does not approve or repeat it.',
                inputSchema: {
                  type: 'object',
                  properties: { actionId: { type: 'integer', minimum: 1 } },
                  required: ['actionId'],
                  additionalProperties: false,
                },
              },
            ],
          };
        }),
      );
    },
    async call(connectionId, name, input, signal, origin) {
      const connection = z
        .enum(['inferlab', 'infercrm'])
        .parse(connectionId.replace(/^inferos:/, ''));
      const result =
        name === resultTool
          ? await use(
              (bridge) =>
                bridge.getActionResult(
                  connection,
                  z.number().int().positive().parse(input.actionId),
                ),
              signal,
            )
          : await use((bridge) => bridge.callTool(connection, name, input, origin), signal);
      return { result, approvalsUrl: `${config.origin}/workspace/${config.workspaceId}` };
    },
  };
}
