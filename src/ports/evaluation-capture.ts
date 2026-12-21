export type CaptureDecision = 'approved' | 'declined' | 'expired' | 'cancelled';

export type CaptureOperation = 'agent-step' | 'classification' | 'structured-draft' | 'chat';

export interface CaptureModelStep {
  delta(text: string): void;
  completed(response?: { output?: unknown; usage?: CaptureUsage; finish_reason?: string }): void;
  failed(error: unknown): void;
}

export interface CaptureModel {
  provider?: string;
  model?: string;
}

export interface CaptureUsage extends CaptureModel {
  id?: string;
  status?: string;
  costUsd?: number | null;
  estimateUsd?: number | null;
  costSource?: string;
  pricing?: string;
  pricingSignature?: string;
}

export interface CaptureRun {
  readonly runId: string;
  readonly episodeId: string;
  readonly recording: boolean;
  catalog(tools: Array<{ name: string; description?: string; input_schema?: unknown }>): void;
  model(
    operation: CaptureOperation,
    request: Record<string, unknown>,
    requested?: CaptureModel,
    requestId?: string,
  ): CaptureModelStep;
  billed(operation: CaptureOperation, request: Record<string, unknown>, usage: CaptureUsage): void;
  tool: {
    called(callId: string, name: string, args: unknown): void;
    result(callId: string, name: string, result: unknown): void;
    error(callId: string, name: string, error: unknown): void;
    denied(callId: string, name: string, reason: string): void;
  };
  approval: {
    requested(callId: string, name: string, args: unknown, actionId: string): void;
    answered(
      callId: string,
      decision: CaptureDecision,
      actionId: string,
      decidedBy: 'principal' | 'system',
    ): void;
  };
  action: {
    committed(callId: string, actionId: string, name: string, result: unknown): void;
    unknown(callId: string, actionId: string, reason: string): void;
    failed(callId: string, actionId: string, name: string, error: unknown): void;
  };
  delegate(callId: string, child: { app: string; runtime: string }): unknown;
  delegated(callId: string, status: string, childEpisodeId?: string): void;
  cancelled(status: string): void;
  terminal(status: string, payload?: Record<string, unknown>): void;
  seal(): void;
}

export interface CaptureOrigin {
  runId: string;
  episodeId: string;
  callId: string;
}

export interface EvaluationCapture {
  run(input: {
    entrypoint: string;
    runId: string;
    episodeId: string;
    native: Record<string, string>;
    parent?: unknown;
    resumed?: string;
  }): Promise<CaptureRun>;
  within<T>(run: CaptureRun, callId: string, work: () => T): T;
  current(): { run: CaptureRun; callId: string } | undefined;
  model<T>(
    operation: 'classification' | 'structured-draft',
    entrypoint: string,
    request: Record<string, unknown>,
    invoke: (usage: (value: CaptureUsage) => void) => Promise<T>,
    options?: { privateOutput?: boolean; requestId?: string },
  ): Promise<T>;
  billed(entrypoint: string, operation: CaptureOperation, usage: CaptureUsage): Promise<void>;
  flush(): Promise<boolean>;
}
