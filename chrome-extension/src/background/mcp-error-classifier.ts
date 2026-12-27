// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import { extractHttpStatus } from '../mcpclient/plugins/errorHelpers.js';

export interface ClassifiedMcpError {
  isConnectionError: boolean;
  isToolError: boolean;
  isAuthError: boolean;
  isRetryable: boolean;
  statusCode?: number;
  category: 'auth_failed' | 'tool_error' | 'connection_error' | 'unknown_tool_error';
  safeSummary: string;
}

/**
 * Extract an HTTP status code from SDK errors (StreamableHTTPError.code / SseError.code)
 * first, falling back to message regex only when no numeric HTTP code is present.
 */
export function extractHttpStatusCode(error: unknown): number | undefined {
  return extractHttpStatus(error);
}

export function formatAuthFailureSummary(statusCode?: number): string {
  if (statusCode === 403) {
    return 'Access forbidden (HTTP 403). Check your credentials or server permissions in Settings.';
  }
  return 'Authentication failed (HTTP 401). Check your Bearer Token or custom headers in Settings.';
}

/**
 * Strip potential credentials/tokens and truncate overly verbose server bodies
 * before storing in latchedError or broadcasting to content scripts.
 */
export function sanitizeErrorSummary(error: unknown, fallback = 'Connection failed'): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const cleaned = raw
    .replace(/Bearer\s+[^\s,;"']+/gi, 'Bearer [REDACTED]')
    .replace(/(authorization|x-api-key|api-key|token)\s*[:=]\s*[^\s,;"']+/gi, '$1: [REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}

/**
 * Status-code-first error categorization.
 * Fixes prior bug where HTTP 401/403 was misclassified as unknown_tool_error.
 */
export function classifyMcpError(error: unknown): ClassifiedMcpError {
  const statusCode = extractHttpStatusCode(error);
  if (statusCode === 401 || statusCode === 403) {
    return {
      isConnectionError: true,
      isToolError: false,
      isAuthError: true,
      isRetryable: false,
      statusCode,
      category: 'auth_failed',
      safeSummary: formatAuthFailureSummary(statusCode),
    };
  }

  const errObj = error instanceof Error ? error : new Error(String(error ?? ''));
  const errorMessage = errObj.message.toLowerCase();

  const toolErrorPatterns = [
    /tool .* not found/i,
    /tool not found/i,
    /method not found/i,
    /invalid arguments/i,
    /invalid parameters/i,
    /mcp error -32602/i,
    /mcp error -32601/i,
    /mcp error -32600/i,
    /tool '[^']+' is not available/i,
    /tool '[^']+' not found on server/i,
  ];

  if (toolErrorPatterns.some(pattern => pattern.test(errorMessage))) {
    return {
      isConnectionError: false,
      isToolError: true,
      isAuthError: false,
      isRetryable: false,
      statusCode,
      category: 'tool_error',
      safeSummary: sanitizeErrorSummary(errObj, 'Tool execution failed'),
    };
  }

  const connectionErrorPatterns = [
    /connection refused/i,
    /econnrefused/i,
    /timeout/i,
    /etimedout/i,
    /enotfound/i,
    /network error/i,
    /server unavailable/i,
    /could not connect/i,
    /connection failed/i,
    /transport error/i,
    /fetch failed/i,
    /failed to fetch/i,
    /sse error/i,
    /streamable http error/i,
    /not connected/i,
  ];

  if (
    (statusCode !== undefined && statusCode >= 400) ||
    connectionErrorPatterns.some(pattern => pattern.test(errorMessage))
  ) {
    return {
      isConnectionError: true,
      isToolError: false,
      isAuthError: false,
      isRetryable: true,
      statusCode,
      category: 'connection_error',
      safeSummary: sanitizeErrorSummary(errObj, 'Server connection failed'),
    };
  }

  return {
    isConnectionError: false,
    isToolError: true,
    isAuthError: false,
    isRetryable: false,
    statusCode,
    category: 'unknown_tool_error',
    safeSummary: sanitizeErrorSummary(errObj, 'Tool error'),
  };
}
