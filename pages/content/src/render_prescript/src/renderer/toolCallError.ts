// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/** Message used by the tool card, history and the result sent back to the model. */
export function formatToolCallError(error: unknown, toolName: string, elapsedMs: number): string {
  const message = error instanceof Error ? error.message : String(error);
  const sdkTimeout = /^MCP error -32001\b/i.test(message);
  const structured = /MCP error -?\d+\b|"jsonrpc"|Expected input_schema|invalid arguments|Unknown tool\b/i.test(message);
  if (structured && !sdkTimeout) return message;

  if (sdkTimeout || /\b(?:timeout|timed out)\b/i.test(message)) {
    const seconds = (elapsedMs / 1000).toFixed(1);
    return `${message}\nWaited ${seconds}s for ${toolName}. The tool may still be running. Check its status or output before retrying.`;
  }
  if (message.includes('not connected') || message.includes('connection')) {
    return 'Connection lost. Please check your MCP server connection.';
  }
  if (message.includes('server unavailable') || message.includes('SERVER_UNAVAILABLE')) {
    return 'MCP server is unavailable. Please check the server status.';
  }
  return message;
}
