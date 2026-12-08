import { MCP_TOOL_CALL_TIMEOUT_MS } from '@extension/shared';

export const DEFAULT_WEBSOCKET_URI = 'ws://localhost:3006/message';
export const DEFAULT_SSE_URI = 'http://localhost:3006/sse';
export const DEFAULT_STREAMABLE_HTTP_URI = 'http://localhost:3006';

export const CONNECTION_DEFAULTS = {
  websocket: {
    uri: DEFAULT_WEBSOCKET_URI,
    protocols: ['mcp-v1'],
    pingInterval: 30000,
    pongTimeout: 5000,
    maxReconnectAttempts: 3,
    binaryType: 'arraybuffer' as const,
    readTimeout: MCP_TOOL_CALL_TIMEOUT_MS
  },
  sse: {
    uri: DEFAULT_SSE_URI,
    keepAlive: true,
    connectionTimeout: 5000,
    readTimeout: MCP_TOOL_CALL_TIMEOUT_MS
  },
  'streamable-http': {
    uri: DEFAULT_STREAMABLE_HTTP_URI,
    keepAlive: true,
    connectionTimeout: 5000,
    readTimeout: MCP_TOOL_CALL_TIMEOUT_MS,
    fallbackToSSE: false,
    maxRetries: 2
  }
};

export const GLOBAL_DEFAULTS = {
  timeout: MCP_TOOL_CALL_TIMEOUT_MS,
  maxRetries: 3,
  reconnectDelay: 2000,
  logLevel: 'info' as const
};

export function getDefaultUri(type: 'websocket' | 'sse' | 'streamable-http'): string {
  return type === 'websocket' 
    ? DEFAULT_WEBSOCKET_URI 
    : type === 'streamable-http'
      ? DEFAULT_STREAMABLE_HTTP_URI
      : DEFAULT_SSE_URI;
}