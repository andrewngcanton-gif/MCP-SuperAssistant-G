import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

import type { ITransportPlugin, PluginMetadata, PluginConfig, TransportConnectOptions } from '../../types/plugin.js';
import type { SSEPluginConfig } from '../../types/config.js';
import { MCP_TOOL_CALL_TIMEOUT_MS } from '@extension/shared';
import { createLogger } from '@extension/shared/lib/logger';
import { listAllTools } from '../listAllTools.js';
import { isMethodNotFoundError, sanitizeMcpLogError } from '../errorHelpers.js';

const logger = createLogger('SSEPlugin');

export class SSEPlugin implements ITransportPlugin {
  readonly metadata: PluginMetadata = {
    name: 'SSE Transport Plugin',
    version: '1.0.0',
    transportType: 'sse',
    description: 'Server-Sent Events transport for MCP protocol',
    author: 'MCP SuperAssistant',
  };

  private config: SSEPluginConfig = {};
  private transport: Transport | null = null;

  async initialize(config: PluginConfig): Promise<void> {
    this.config = {
      keepAlive: true,
      connectionTimeout: 5000,
      readTimeout: MCP_TOOL_CALL_TIMEOUT_MS,
      ...config,
    } as SSEPluginConfig;

    logger.debug('[SSEPlugin] Initialized');
  }

  async connect(uri: string, options?: TransportConnectOptions): Promise<Transport> {
    logger.debug(`Creating transport for: ${uri}`);

    try {
      const transport = await this.createConnection(uri, options);
      this.transport = transport;
      logger.debug('[SSEPlugin] Transport created successfully');
      return transport;
    } catch (error) {
      logger.error('[SSEPlugin] Transport creation failed:', error);
      throw error;
    }
  }

  private async createConnection(uri: string, options?: TransportConnectOptions): Promise<Transport> {
    try {
      const url = new URL(uri);
      logger.debug(`Creating SSE transport for: ${url.toString()}`);

      // Fast Path: omit requestInit when no custom headers are configured
      const transport = options?.headers
        ? new SSEClientTransport(url, { requestInit: { headers: options.headers } })
        : new SSEClientTransport(url);

      logger.debug('[SSEPlugin] SSE transport created successfully');
      return transport;
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'number') {
        throw error;
      }
      const errorMessage = error instanceof Error ? error.message : String(error);

      let enhancedError = errorMessage;
      if (errorMessage.includes('404')) {
        enhancedError = 'SSE endpoint not found (404). Verify the server URL and SSE endpoint path.';
      } else if (errorMessage.includes('timeout')) {
        enhancedError = 'SSE connection timeout. The server may be slow or the endpoint may not support SSE.';
      } else if (errorMessage.includes('Failed to fetch')) {
        enhancedError = 'SSE connection failed. Check if the server is running and accessible.';
      }

      throw new Error(`SSE Plugin: ${enhancedError}`);
    }
  }

  async disconnect(): Promise<void> {
    logger.debug('[SSEPlugin] Disconnecting...');

    if (this.transport) {
      try {
        if ('close' in this.transport && typeof this.transport.close === 'function') {
          await (this.transport as any).close();
        }
      } catch (error) {
        logger.warn('[SSEPlugin] Error during transport cleanup:', error);
      }
    }

    this.transport = null;

    logger.debug('[SSEPlugin] Disconnected');
  }

  isConnected(): boolean {
    return this.transport !== null;
  }

  isSupported(uri: string): boolean {
    try {
      const url = new URL(uri);
      return url.protocol === 'http:' || url.protocol === 'https:';
    } catch {
      return false;
    }
  }

  getDefaultConfig(): PluginConfig {
    return {
      keepAlive: true,
      connectionTimeout: 5000,
      readTimeout: MCP_TOOL_CALL_TIMEOUT_MS,
    };
  }

  async isHealthy(): Promise<boolean> {
    if (!this.isConnected() || !this.transport) {
      return false;
    }
    return true;
  }

  async callTool(client: Client, toolName: string, args: any): Promise<any> {
    if (!this.isConnected()) {
      throw new Error('SSE Plugin: Not connected');
    }

    logger.debug(`Calling tool: ${toolName}`);

    try {
      const timeout =
        this.config.readTimeout && this.config.readTimeout > 0
          ? this.config.readTimeout
          : MCP_TOOL_CALL_TIMEOUT_MS;
      const result = await client.callTool(
        { name: toolName, arguments: args },
        undefined,
        { timeout },
      );
      logger.debug(`Tool call completed: ${toolName}`);
      return result;
    } catch (error) {
      logger.error(`Tool call failed: ${toolName}: ${sanitizeMcpLogError(error)}`);
      throw error;
    }
  }

  async getPrimitives(client: Client): Promise<any[]> {
    if (!this.isConnected()) {
      throw new Error('SSE Plugin: Not connected');
    }

    logger.debug('[SSEPlugin] Getting primitives...');

    const capabilities = client.getServerCapabilities();
    const primitives: any[] = [];
    const promises: Promise<void>[] = [];

    if (capabilities?.resources) {
      promises.push(
        client.listResources().then(({ resources }) => {
          resources.forEach(item => primitives.push({ type: 'resource', value: item }));
        }).catch(error => {
          if (isMethodNotFoundError(error)) {
            logger.debug('[SSEPlugin] Server does not implement resources/list (-32601), skipping');
            return;
          }
          throw error;
        }),
      );
    }

    if (capabilities?.tools) {
      promises.push(
        listAllTools(client).then(tools => {
          tools.forEach(item => primitives.push({ type: 'tool', value: item }));
        }),
      );
    }

    if (capabilities?.prompts) {
      promises.push(
        client.listPrompts().then(({ prompts }) => {
          prompts.forEach(item => primitives.push({ type: 'prompt', value: item }));
        }).catch(error => {
          if (isMethodNotFoundError(error)) {
            logger.debug('[SSEPlugin] Server does not implement prompts/list (-32601), skipping');
            return;
          }
          throw error;
        }),
      );
    }

    await Promise.all(promises);
    logger.debug(`Retrieved ${primitives.length} primitives`);
    return primitives;
  }
}
