import { MCP_TOOL_CALL_TIMEOUT_MS } from '@extension/shared';
import type { TransportType, PluginConfig } from './plugin.js';

export interface GlobalConfig {
  timeout: number;
  maxRetries: number;
  reconnectDelay: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}

export interface SSEPluginConfig extends PluginConfig {
  keepAlive?: boolean;
  connectionTimeout?: number;
  readTimeout?: number;
}

export interface WebSocketPluginConfig extends PluginConfig {
  protocols?: string[];
  pingInterval?: number;
  pongTimeout?: number;
  maxReconnectAttempts?: number;
  binaryType?: 'blob' | 'arraybuffer';
  readTimeout?: number;
}

export interface StreamableHttpPluginConfig extends PluginConfig {
  keepAlive?: boolean;
  connectionTimeout?: number;
  readTimeout?: number;
  fallbackToSSE?: boolean;
  maxRetries?: number;
}

export interface ClientConfig {
  defaultTransport: TransportType;
  defaultUri: string;
  plugins: {
    sse?: SSEPluginConfig;
    websocket?: WebSocketPluginConfig;
    'streamable-http'?: StreamableHttpPluginConfig;
  };
  global: GlobalConfig;
}

export interface ConnectionRequest {
  uri: string;
  type: TransportType;
  /** Per-connection HTTP headers (never cached in PluginConfig or PluginRegistry). */
  headers?: Record<string, string>;
  /** Identity key (e.g. `${profileId}:${activeRevision}`) for connection reuse checks. */
  connectionKey?: string;
  config?: PluginConfig;
}

export const DEFAULT_CLIENT_CONFIG: ClientConfig = {
  defaultTransport: 'sse',
  defaultUri: 'http://localhost:3006/sse',
  plugins: {
    sse: {
      keepAlive: true,
      connectionTimeout: 5000,
      readTimeout: MCP_TOOL_CALL_TIMEOUT_MS,
    },
    websocket: {
      protocols: ['mcp-v1'],
      pingInterval: 30000,
      pongTimeout: 5000,
      maxReconnectAttempts: 3,
      binaryType: 'arraybuffer',
      readTimeout: MCP_TOOL_CALL_TIMEOUT_MS,
    },
    'streamable-http': {
      keepAlive: true,
      connectionTimeout: 5000,
      readTimeout: MCP_TOOL_CALL_TIMEOUT_MS,
      fallbackToSSE: false,
      maxRetries: 2,
    },
  },
  global: {
    timeout: MCP_TOOL_CALL_TIMEOUT_MS,
    maxRetries: 3,
    reconnectDelay: 2000,
    logLevel: 'info',
  },
};
