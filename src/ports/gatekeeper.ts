// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import type { ConnectedMcpServer } from './agent.ts';

/**
 * This agent's run and tool call, relayed to inferOS so its InferEval evidence of the call joins
 * ours. A label only: inferOS takes the scope from the gatekeeper's own connection.
 */
export interface GatekeeperCallOrigin {
  runId: string;
  callId: string;
}

export interface GatekeeperTools {
  managementUrl: string;
  connectionsUrl?: string;
  servers(signal?: AbortSignal): Promise<ConnectedMcpServer[]>;
  call(
    connectionId: string,
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
    origin?: GatekeeperCallOrigin,
  ): Promise<unknown>;
}
