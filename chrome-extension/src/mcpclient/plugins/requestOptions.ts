import { TOOL_TIMEOUT_DEFAULTS } from '@extension/shared';
import type { ToolCallOptions } from '../types/plugin.js';

export function buildToolCallRequestOptions(options?: ToolCallOptions) {
  if (!options) return undefined;
  return {
    signal: options.signal,
    timeout: options.timeoutMs ?? TOOL_TIMEOUT_DEFAULTS.defaultMs,
    maxTotalTimeout: options.maxTotalTimeoutMs ?? TOOL_TIMEOUT_DEFAULTS.maxTotalMs,
    resetTimeoutOnProgress: true,
    ...(options.onProgress
      ? {
          onprogress: (p: { progress: number; total?: number; message?: string }) =>
            options.onProgress?.({ progress: p.progress, total: p.total, message: p.message }),
        }
      : {}),
  };
}
