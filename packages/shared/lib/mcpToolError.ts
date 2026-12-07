// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Trusted tool-error metadata shared by the MCP client, background proxy, content bridge and
 * renderer. Recovery decisions use this structure, never the model's text or ordinary tool output.
 */

export type McpToolErrorKind = 'unknown_tool' | 'invalid_params' | 'other';

export interface McpToolErrorMeta {
  kind: McpToolErrorKind;
  source: 'local' | 'mcp' | 'http';
  /** JSON-RPC error code when one was available. */
  code?: number;
  /** Streamable HTTP status, only on the explicit SDK transport failure path. */
  httpStatus?: number;
  toolName?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Parse the complete outer JSON-RPC object carried in the SDK's Streamable HTTP error text.
 * Only `error.code` is read; a partial/intended match or a regex hit is not enough.
 */
const extractOuterJsonRpcErrorCode = (message: string): number | undefined => {
  // A proxy may forward the SDK's transport diagnostic as a JSON-RPC error of its own.
  const diagnostic = message.replace(/^MCP error 400: /, '');
  const prefix = 'Streamable HTTP error: Error POSTing to endpoint:';
  if (!diagnostic.startsWith(prefix)) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnostic.slice(prefix.length));
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || parsed.jsonrpc !== '2.0' || !isObject(parsed.error) || 'result' in parsed) return undefined;
  if (parsed.id !== null && typeof parsed.id !== 'string' && typeof parsed.id !== 'number') return undefined;
  const { code, message: rpcMessage } = parsed.error;
  return typeof code === 'number' && Number.isInteger(code) && typeof rpcMessage === 'string' ? code : undefined;
};

/**
 * Classify an error actually thrown by a tool-call boundary.
 *
 * - Direct McpError with code -32602 is an invalid-arguments failure.
 * - Streamable HTTP 400 is only classified from the SDK transport path, and only by parsing the
 *   whole outer JSON-RPC object's error.code.
 * - Everything else (business isError results do not reach here, stdout/stderr, unrelated 400,
 *   plain success text) stays unclassified and must be delivered as the original result.
 */
export const classifyThrownToolError = (error: unknown): McpToolErrorMeta | null => {
  const code = isObject(error) && typeof error.code === 'number' ? (error.code as number) : undefined;
  if (code === -32602) {
    return { kind: 'invalid_params', source: 'mcp', code };
  }

  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (code === 400 && /^(?:MCP error 400: )?Streamable HTTP error:/.test(message)) {
    const rpcCode = extractOuterJsonRpcErrorCode(message);
    if (rpcCode === -32602) {
      return { kind: 'invalid_params', source: 'http', code: rpcCode, httpStatus: 400 };
    }
    return { kind: 'other', source: 'http', code: rpcCode, httpStatus: 400 };
  }

  return null;
};

export const buildLocalUnknownToolErrorMeta = (toolName: string): McpToolErrorMeta => ({
  kind: 'unknown_tool',
  source: 'local',
  toolName,
});

export const isRecoverableToolErrorMeta = (meta?: McpToolErrorMeta | null): boolean =>
  meta?.kind === 'unknown_tool' || meta?.kind === 'invalid_params';
