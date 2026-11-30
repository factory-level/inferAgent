// Modified by InferLab for the inferAgent local fork, 2026-11-29.
import type { ConnectedMcpServer } from './agent.ts';

export interface GatekeeperTools {
  managementUrl: string;
  servers(signal?: AbortSignal): Promise<ConnectedMcpServer[]>;
  call(
    connectionId: string,
    name: string,
    input: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown>;
}
