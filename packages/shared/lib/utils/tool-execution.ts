/**
 * Cross-context timeout defaults and execution-update contracts shared by
 * background (chrome-extension) and content scripts (pages/content).
 */

export const TOOL_TIMEOUT_DEFAULTS = {
  defaultMs: 60_000,
  longRunningMs: 120_000,
  maxTotalMs: 300_000,
  bridgeBufferMs: 5_000,
  settleHardCapMs: 310_000,
  nonExecutingSubmitCapMs: 60_000,
} as const;

export interface ToolExecutionProgress {
  progress: number;
  total?: number;
  message?: string;
}

export type ToolExecutionUpdateStatus =
  | 'running'
  | 'progress'
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled';

export interface ToolExecutionUpdatePayload {
  executionId: string;
  status: ToolExecutionUpdateStatus;
  progress?: ToolExecutionProgress;
  error?: string;
}
