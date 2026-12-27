import {
  contextBridge,
  isUndeliveredIpcError,
  type ContextBridgeError,
  type ContextBridgeErrorKind,
} from './context-bridge';
import { useConnectionStore } from '../stores/connection.store';
import { useToolStore } from '../stores/tool.store';
import { eventBus } from '../events/event-bus';
import type { ServerConfig, ConnectionStatus } from '../types/stores';
import { logMessage } from '../utils/helpers';
import { pluginRegistry } from '../plugins';
import { buildUnknownToolError, isNativeHostSearchToolName, resolveMetaToolName, runMetaTool } from './metaTools';
import {
  buildLocalUnknownToolErrorMeta,
  classifyThrownToolError,
  isRecoverableToolErrorMeta,
  MCP_TOOL_CALL_BRIDGE_TIMEOUT_MS,
  type LatchedConnectionError,
  type McpProfilesSummary,
  type McpToolErrorMeta,
} from '@extension/shared';

// Wording that marks a tool error as an argument/validation failure worth
// answering with the expected schema ("requires"/"must be one of" are the
// browser tools' phrasing; the rest matches proxy/Zod errors).
const SCHEMA_HINT_TRIGGER = /invalid|requir|schema|argument|parameter|missing|must be|expected/i;

/**
 * McpClient – Enhanced wrapper around ContextBridge for communicating with the
 * background script and managing MCP (Model Context Protocol) connections.
 * 
 * This class provides:
 * - Type-safe communication with the background script
 * - Automatic state synchronization with Zustand stores
 * - Connection heartbeat and health monitoring
 * - Tool execution and management
 * - Server configuration handling
 * - Comprehensive error handling and recovery
 * 
 * The client follows a singleton pattern to ensure consistent state management
 * across the entire content script lifecycle.
 */
class McpClient {
  private static instance: McpClient | null = null;
  private isInitialized = false;
  private heartbeatInterval: number | null = null;
  private readonly HEARTBEAT_INTERVAL = 30000; // 30 seconds
  private inFlightToolsFetch: Promise<any[]> | null = null;
  private inFlightToolsRevision: number | null = null;
  private toolUpdateSeq = 0;

  private constructor() {
    this.initialize();
  }

  /**
   * Initialize the MCP client and set up message listeners with enhanced error handling
   */
  private initialize(): void {
    if (this.isInitialized) {
      logMessage('[McpClient] Already initialized');
      return;
    }

    try {
      logMessage('[McpClient] Starting initialization...');

      // Initialize context bridge first
      contextBridge.initialize();
      logMessage('[McpClient] Context bridge initialized');

      // Set up message listeners for background script communication
      this.setupMessageListeners();
      logMessage('[McpClient] Message listeners setup complete');

      // Start heartbeat to maintain connection awareness
      this.startHeartbeat();
      logMessage('[McpClient] Heartbeat started');

      // Mark as initialized before requesting initial state to prevent race conditions
      this.isInitialized = true;

      // Request initial connection status and server config (async, don't block initialization)
      this.requestInitialState().catch(error => {
        logMessage(`[McpClient] Initial state request failed (non-blocking): ${error instanceof Error ? error.message : String(error)}`);
      });

      logMessage('[McpClient] Initialized successfully');
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logMessage(`[McpClient] Initialization failed: ${errorMessage}`);
      
      // Reset initialization flag on failure
      this.isInitialized = false;
      
      // Emit error event for other components to handle
      eventBus.emit('error:unhandled', { 
        error: error instanceof Error ? error : new Error(errorMessage),
        context: 'mcp-client-initialization'
      });
      
      throw error;
    }
  }

  /**
   * Request initial state from background script with enhanced error handling
   */
  private async requestInitialState(): Promise<void> {
    const maxRetries = 3;
    let retryCount = 0;
    
    while (retryCount < maxRetries) {
      try {
        logMessage(`[McpClient] Requesting initial state from background (attempt ${retryCount + 1}/${maxRetries})...`);
        
        // First, get current connection status with timeout
        try {
          const statusResponse = await this.getCurrentConnectionStatus();
          if (statusResponse) {
            logMessage(`[McpClient] Initial connection status: ${statusResponse.status} (isConnected: ${statusResponse.isConnected})`);
            useConnectionStore
              .getState()
              .setActiveIdentity(statusResponse.activeProfileId, statusResponse.activeRevision, statusResponse.latchedError);
            const connectionStatus = statusResponse.status as ConnectionStatus;
            this.handleConnectionStatusChange(connectionStatus, statusResponse.error ?? statusResponse.latchedError?.summary);
          }
        } catch (statusError) {
          logMessage(`[McpClient] Failed to get initial connection status: ${statusError instanceof Error ? statusError.message : String(statusError)}`);
        }

        // Get redacted profiles summary
        try {
          const summary = await this.getProfilesSummary();
          if (summary) {
            useConnectionStore.getState().setProfilesSummary(summary);
          }
        } catch (profilesError) {
          logMessage(`[McpClient] Failed to get profiles summary: ${profilesError instanceof Error ? profilesError.message : String(profilesError)}`);
        }

        // Get server config
        try {
          const config = await this.getServerConfig();
          useConnectionStore.getState().setServerConfig(config);
          logMessage(`[McpClient] Initial server config loaded: ${JSON.stringify(config)}`);
        } catch (configError) {
          logMessage(`[McpClient] Failed to get server config: ${configError instanceof Error ? configError.message : String(configError)}`);
          // Use default config if loading fails
          useConnectionStore.getState().setServerConfig({
            uri: 'http://localhost:3006/sse',
            connectionType: 'sse',
            timeout: 5000,
            retryAttempts: 3,
            retryDelay: 2000
          });
        }

        // Get available tools to populate initial state (force refresh to ensure fresh data)
        try {
          const tools = await this.getAvailableTools(true);
          logMessage(`[McpClient] Initial tools loaded: ${tools.length} tools`);
        } catch (toolsError) {
          logMessage(`[McpClient] Failed to get initial tools: ${toolsError instanceof Error ? toolsError.message : String(toolsError)}`);
          // Continue without tools - they can be loaded later
        }
        
        logMessage('[McpClient] Initial state request completed successfully');
        return; // Success, exit retry loop
        
      } catch (error) {
        retryCount++;
        const errorMessage = error instanceof Error ? error.message : String(error);
        logMessage(`[McpClient] Initial state request attempt ${retryCount} failed: ${errorMessage}`);
        
        if (retryCount >= maxRetries) {
          logMessage(`[McpClient] All ${maxRetries} initial state request attempts failed. Continuing with degraded functionality.`);
          
          // Emit error event but don't throw - let the client continue to work
          eventBus.emit('error:unhandled', {
            error: error instanceof Error ? error : new Error(errorMessage),
            context: 'mcp-client-initial-state'
          });
          
          return;
        }
        
        // Wait before retry with exponential backoff
        const delay = Math.min(1000 * Math.pow(2, retryCount - 1), 5000);
        logMessage(`[McpClient] Retrying in ${delay}ms...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
  }

  /**
   * Set up message listeners for various background script communications with enhanced error handling
   */
  private setupMessageListeners(): void {
    // Listen for connection status broadcasts coming from background script
    contextBridge.onMessage('connection:status-changed', message => {
      try {
        // Extract status from the payload (should now be properly structured)
        const { status, error, isConnected, activeProfileId, activeRevision, latchedError } = message.payload ?? {};
        useConnectionStore.getState().setActiveIdentity(activeProfileId, activeRevision, latchedError);
        
        // Ensure we handle the status properly
        if (status) {
          logMessage(`[McpClient] Processing status: ${status}, error: ${error}, isConnected: ${isConnected}`);
          this.handleConnectionStatusChange(status, error ?? latchedError?.summary);
        } else {
          logMessage(`[McpClient] Warning: No status in connection message payload. Received: ${JSON.stringify(message)}`);
        }
      } catch (error) {
        logMessage(`[McpClient] Error processing connection status message: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    // Listen for tool-list updates (broadcast by background when primitives change)
    contextBridge.onMessage('mcp:tool-update', message => {
      try {
        // Background broadcasts { payload: { tools: [...] } }; tolerate a bare array too.
        const payload = message.payload;
        const tools = Array.isArray(payload) ? payload : Array.isArray(payload?.tools) ? payload.tools : [];
        logMessage(`[McpClient] Received tool update: ${tools.length} tools`);
        this.handleToolUpdate(tools);
      } catch (error) {
        logMessage(`[McpClient] Error processing tool update: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    // Listen for redacted profile list/active updates
    contextBridge.onMessage('mcp:profiles-updated', message => {
      try {
        const summary = message.payload as McpProfilesSummary | undefined;
        if (summary && Array.isArray(summary.profiles)) {
          useConnectionStore.getState().setProfilesSummary(summary);
          useToolStore.getState().invalidateUnknownCatalog();
        }
      } catch (error) {
        logMessage(`[McpClient] Error processing profiles update: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    // Listen for server config updates
    contextBridge.onMessage('mcp:server-config-updated', message => {
      try {
        const { config } = message.payload ?? {};
        if (config) {
          logMessage(`[McpClient] Received server config update: ${JSON.stringify(config)}`);
          this.handleServerConfigUpdate(config);
        } else {
          logMessage(`[McpClient] Warning: No config in server config update message`);
        }
      } catch (error) {
        logMessage(`[McpClient] Error processing server config update: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    // Listen for heartbeat responses
    contextBridge.onMessage('mcp:heartbeat-response', message => {
      try {
        const { timestamp, isConnected, activeProfileId, activeRevision, latchedError } = message.payload ?? {};
        if (activeProfileId !== undefined) {
          useConnectionStore.getState().setActiveIdentity(activeProfileId, activeRevision, latchedError);
        }
        if (timestamp) {
          if (typeof isConnected === 'boolean') {
            const storeState = useConnectionStore.getState();
            const effectiveLatched = latchedError !== undefined ? latchedError : storeState.latchedError;
            const expectedStatus: ConnectionStatus = effectiveLatched
              ? 'error'
              : isConnected
                ? 'connected'
                : 'disconnected';
            const expectedError = effectiveLatched?.summary;

            if (
              storeState.status !== expectedStatus ||
              (expectedStatus === 'error' && storeState.error !== expectedError)
            ) {
              logMessage(`[McpClient] Heartbeat indicates status should be ${expectedStatus}, updating from ${storeState.status}`);
              this.handleConnectionStatusChange(expectedStatus, expectedError);
            }
          }
          this.handleHeartbeatResponse(timestamp);
        } else {
          logMessage(`[McpClient] Warning: No timestamp in heartbeat response`);
        }
      } catch (error) {
        logMessage(`[McpClient] Error processing heartbeat response: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

    logMessage('[McpClient] Message listeners configured successfully');
  }

  /**
   * Handle connection status changes from background script
   */
  private handleConnectionStatusChange(status: ConnectionStatus, error?: string): void {
    const store = useConnectionStore.getState();

    logMessage(`[McpClient] Connection status changed to: ${status}${error ? ` (${error})` : ''}`);

    switch (status) {
      case 'connected': {
        const wasConnected = store.status === 'connected';
        store.setConnected(Date.now());
        eventBus.emit('connection:status-changed', { status, error: undefined });
        logMessage(`[McpClient] Emitted connected status to event bus`);
        if (!wasConnected || !useToolStore.getState().catalogListVerified) {
          this.getAvailableTools(true).then(tools => {
            logMessage(`[McpClient] Auto-fetched ${tools.length} tools after connection`);
          }).catch(error => {
            logMessage(`[McpClient] Failed to auto-fetch tools after connection: ${error instanceof Error ? error.message : String(error)}`);
          });
        }
        break;
      }
      case 'reconnecting':
        useToolStore.getState().invalidateUnknownCatalog();
        store.startReconnecting();
        eventBus.emit('connection:status-changed', { status, error: undefined });
        logMessage(`[McpClient] Emitted reconnecting status to event bus`);
        break;
      case 'error':
        useToolStore.getState().invalidateUnknownCatalog();
        store.setDisconnected(error ?? 'Unknown connection error');
        eventBus.emit('connection:status-changed', { status, error: error ?? 'Unknown connection error' });
        logMessage(`[McpClient] Emitted error status to event bus`);
        break;
      case 'disconnected':
      default:
        useToolStore.getState().invalidateUnknownCatalog();
        store.setDisconnected(error);
        eventBus.emit('connection:status-changed', { status: 'disconnected', error });
        logMessage(`[McpClient] Emitted disconnected status to event bus`);
    }
  }

  /**
   * Handle tool updates from background script
   */
  private normalizeValidTools(tools: any[]): any[] {
    const raw = Array.isArray(tools) ? tools : [];
    return raw
      .filter(tool => tool && typeof tool.name === 'string' && tool.name.length > 0)
      .map(tool => ({
        name: tool.name,
        description: tool.description || '',
        input_schema: tool.input_schema || tool.schema || {},
        // Legacy support
        schema: typeof tool.schema === 'string' ? tool.schema : JSON.stringify(tool.input_schema || {}),
      }));
  }

  private handleToolUpdate(tools: any[]): void {
    logMessage(`[McpClient] Received tool update with ${Array.isArray(tools) ? tools.length : 0} tools`);
    this.toolUpdateSeq++;
    const normalizedTools = this.normalizeValidTools(tools);

    const verified =
      useConnectionStore.getState().status === 'connected' &&
      normalizedTools.some(t => !t.name.startsWith('browser_'));
    useToolStore.getState().setAvailableTools(normalizedTools, { verified });
    eventBus.emit('tool:list-updated', { tools: normalizedTools });
  }

  /**
   * Handle server config updates from background script
   */
  private handleServerConfigUpdate(config: Partial<ServerConfig>): void {
    logMessage('[McpClient] Server config updated from background');
    useToolStore.getState().invalidateUnknownCatalog();
    useConnectionStore.getState().setServerConfig(config);
  }

  /**
   * Handle heartbeat responses to maintain connection awareness
   */
  private handleHeartbeatResponse(timestamp: number): void {
    // Update last heartbeat time in connection store if needed
    eventBus.emit('connection:heartbeat', { timestamp });
  }

  /**
   * Start heartbeat to maintain connection awareness
   */
  private startHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
    }

    this.heartbeatInterval = window.setInterval(() => {
      this.sendHeartbeat().catch(error => {
        logMessage(`[McpClient] Heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, this.HEARTBEAT_INTERVAL);

    logMessage('[McpClient] Heartbeat started');
  }

  /**
   * Stop heartbeat
   */
  private stopHeartbeat(): void {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
      logMessage('[McpClient] Heartbeat stopped');
    }
  }

  /**
   * Send heartbeat to background script
   */
  private async sendHeartbeat(): Promise<void> {
    try {
      await contextBridge.sendMessage('background', 'mcp:heartbeat', { timestamp: Date.now() }, { timeout: 5000 });
    } catch (error) {
      // Heartbeat failure might indicate connection issues
      const errorMessage = error instanceof Error ? error.message : String(error);
      logMessage(`[McpClient] Heartbeat failed: ${errorMessage}`);

      // Don't automatically change connection status on heartbeat failure
      // Let the background script handle connection status updates
    }
  }

  /* ------------------------------------------------------------------ */
  /* Public API wrappers                                                */
  /* ------------------------------------------------------------------ */

  /**
   * Call a tool on the MCP server with enhanced error handling and validation
   */
  createLocalUnknownToolError(toolName: string): Error | null {
    const { availableTools, enabledTools, isLoadingEnablement } = useToolStore.getState();
    const unknownToolError = buildUnknownToolError(toolName, availableTools, enabledTools, isLoadingEnablement);
    if (!unknownToolError) return null;
    const error = new Error(unknownToolError);
    if (!isNativeHostSearchToolName(toolName)) {
      (error as Error & { toolErrorMeta?: McpToolErrorMeta }).toolErrorMeta =
        buildLocalUnknownToolErrorMeta(toolName);
    }
    return error;
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    expectedIdentityOverride?: { expectedProfileId?: string; expectedRevision?: number },
  ): Promise<any> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }

    if (!toolName || typeof toolName !== 'string') {
      throw new Error('Tool name is required and must be a string');
    }

    // Meta-tools (get_tool_schema / tool_lookup) resolve entirely client-side
    // from the tool store — no MCP server needed. Intercept BEFORE the
    // connection guard and BEFORE contextBridge so they work offline and never
    // reach the background/MCP proxy. Also normalize mistakenly prefixed names
    // (e.g. `webcodex.get_tool_schema`) when not advertised as real server tools.
    const { availableTools, enabledTools, isLoadingEnablement } = useToolStore.getState();
    const resolvedMetaTool = resolveMetaToolName(toolName, availableTools);
    if (resolvedMetaTool) {
      logMessage(`[McpClient] Handling meta-tool locally: ${toolName} -> ${resolvedMetaTool}`);
      return runMetaTool(resolvedMetaTool, args || {});
    }

    // Validate connection status before making the call.
    // Virtual browser_* tools execute locally in the background and work with no
    // MCP server connected — only gate real MCP tools on connection status.
    const connectionStore = useConnectionStore.getState();
    if (!toolName.startsWith('browser_') && connectionStore.status !== 'connected') {
      throw new Error(`Not connected to MCP server. Current status: ${connectionStore.status}. Please check your connection.`);
    }

    // Fast-fail hallucinated tool names locally (~1ms) before hitting the proxy
    // so auto-execute loops self-correct immediately instead of waiting through retries.
    const unknownToolError = buildUnknownToolError(toolName, availableTools, enabledTools, isLoadingEnablement);
    if (unknownToolError) {
      logMessage(`[McpClient] Intercepted unknown tool locally: ${toolName}`);
      const error = new Error(unknownToolError);
      if (!isNativeHostSearchToolName(toolName)) {
        (error as Error & { toolErrorMeta?: McpToolErrorMeta }).toolErrorMeta =
          buildLocalUnknownToolErrorMeta(toolName);
      }
      throw error;
    }

    logMessage(`[McpClient] Calling tool: ${toolName} with args: ${JSON.stringify(args)}`);

    const adapterName = pluginRegistry.getActivePlugin()?.name || 'unknown';

    // Generate execution ID for tracking
    const executionId = useToolStore.getState().startToolExecution(toolName, args);

    try {
      const resolvedProfileId = expectedIdentityOverride?.expectedProfileId ?? connectionStore.activeProfileId;
      const resolvedRevision =
        expectedIdentityOverride?.expectedRevision !== undefined
          ? expectedIdentityOverride.expectedRevision
          : connectionStore.activeRevision;
      const expectedIdentity = toolName.startsWith('browser_')
        ? {}
        : {
            ...(resolvedProfileId ? { expectedProfileId: resolvedProfileId } : {}),
            ...(resolvedRevision !== null && resolvedRevision !== undefined ? { expectedRevision: resolvedRevision } : {}),
          };
      const result = await contextBridge.sendMessage(
        'background',
        'mcp:call-tool',
        { toolName, args, adapterName, ...expectedIdentity },
        {
          timeout: MCP_TOOL_CALL_BRIDGE_TIMEOUT_MS,
          retries: 1,
          // Only retry when Chrome could not reach the background worker at all (e.g. cold wake-up);
          // never re-execute a tool call after timeout or after background already returned an error.
          shouldRetry: isUndeliveredIpcError,
        },
      );

      logMessage(`[McpClient] Tool call successful: ${toolName}`);

      // Tool errors usually come back as RESOLVED results (proxy: isError:true;
      // browser tools: plain text starting with the tool name), not thrown errors —
      // append the schema hint here too so the model can self-correct.
      this.appendSchemaHint(toolName, result);

      // Update tool execution with success
      useToolStore.getState().completeToolExecution(executionId, result, 'success');

      // Emit event for tracking
      eventBus.emit('tool:execution-completed', {
        execution: {
          id: executionId,
          toolName,
          parameters: args,
          result,
          timestamp: Date.now(),
          status: 'success' as const
        }
      });

      return result;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logMessage(`[McpClient] Tool call failed: ${toolName} - ${errorMessage}`);

      // Update tool execution with error
      useToolStore.getState().completeToolExecution(executionId, null, 'error', errorMessage);

      // Emit error event
      eventBus.emit('tool:execution-failed', {
        toolName,
        error: errorMessage,
        callId: executionId
      });

      // Schema-on-error and recovery classification metadata (resolved before connection-error check
      // so structured tool/argument errors mentioning "timeout_secs" or "connection" never drop status).
      const errorMeta =
        (error as Error & { toolErrorMeta?: McpToolErrorMeta }).toolErrorMeta ??
        (toolName.startsWith('browser_') ? undefined : classifyThrownToolError(error)) ??
        undefined;
      const bridgeErrorKind = (error as ContextBridgeError)?.bridgeErrorKind;

      // Check if this is a connection-related error (per-call timeouts stay connected;
      // background health checks own actual server drops).
      if (this.isConnectionError(errorMessage, { errorMeta, bridgeErrorKind })) {
        logMessage(`[McpClient] Tool call failed due to connection issue, updating connection status`);
        connectionStore.setDisconnected(`Tool call failed: ${errorMessage}`);
      }

      // Schema-on-error: if this looks like a validation error and we know the
      // tool's schema client-side, append it so the model can self-correct.
      const failedTool = useToolStore.getState().availableTools.find(x => x.name === toolName);
      if (failedTool && SCHEMA_HINT_TRIGGER.test(errorMessage)) {
        const enriched = new Error(
          `${errorMessage}\n\nExpected input_schema for ${toolName}:\n` +
            JSON.stringify(failedTool.input_schema, null, 2),
        );
        if (errorMeta) (enriched as Error & { toolErrorMeta?: McpToolErrorMeta }).toolErrorMeta = errorMeta;
        throw enriched;
      }

      if (errorMeta && !(error as Error & { toolErrorMeta?: McpToolErrorMeta }).toolErrorMeta) {
        (error as Error & { toolErrorMeta?: McpToolErrorMeta }).toolErrorMeta = errorMeta;
      }
      throw error;
    }
  }

  /**
   * Mutates an error-looking RESOLVED tool result to append the tool's
   * input_schema. Proxy errors arrive as isError:true results; browser-tool
   * validation errors arrive as short plain-text results starting with the tool
   * name (e.g. "browser_read_tab requires a numeric tabId ..."). Legit content
   * results never match both the error shape and the validation wording.
   */
  private appendSchemaHint(toolName: string, result: any): void {
    const item = Array.isArray(result?.content)
      ? result.content.find((c: any) => c?.type === 'text' && typeof c.text === 'string')
      : undefined;
    if (!item) return;
    const text: string = item.text;
    const looksLikeError =
      result?.isError === true || text.startsWith('Error') || text.startsWith(`${toolName} `);
    if (!looksLikeError || text.length > 600 || text.includes('Expected input_schema')) return;
    if (!SCHEMA_HINT_TRIGGER.test(text)) return;
    const tool = useToolStore.getState().availableTools.find(t => t.name === toolName);
    if (!tool) return;
    item.text = `${text}\n\nExpected input_schema for ${toolName}:\n${JSON.stringify(tool.input_schema, null, 2)}`;
  }

  /**
   * Check if an error message indicates a connection problem
   */
  private isConnectionError(
    errorMessage: string,
    context?: { errorMeta?: McpToolErrorMeta; bridgeErrorKind?: ContextBridgeErrorKind },
  ): boolean {
    if (context?.bridgeErrorKind === 'timeout' || context?.bridgeErrorKind === 'ipc_error') return false;
    if (isRecoverableToolErrorMeta(context?.errorMeta)) return false;
    if (context?.errorMeta?.source === 'http' && context?.errorMeta?.httpStatus === 400) return false;
    if (/MCP error -32001\b/i.test(errorMessage)) return false;

    const connectionErrorPatterns = [
      /connection refused/i,
      /econnrefused/i,
      /etimedout/i,
      /network error/i,
      /server unavailable/i,
      /could not connect/i,
      /connection failed/i,
      /transport error/i,
      /fetch failed/i,
      /not connected to any mcp server/i,
      /chrome runtime error/i,
    ];

    return connectionErrorPatterns.some(pattern => pattern.test(errorMessage));
  }

  /**
   * Retrieve the list of available tools with enhanced caching and validation
   */
  async getAvailableTools(forceRefresh = false): Promise<any[]> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }
    const startRevision = useToolStore.getState().catalogRevision;
    if (this.inFlightToolsFetch && this.inFlightToolsRevision === startRevision) {
      return this.inFlightToolsFetch;
    }

    const startUpdateSeq = this.toolUpdateSeq;
    logMessage(`[McpClient] Getting available tools (forceRefresh: ${forceRefresh})`);
    useToolStore.getState().setRefreshingCatalog(true);

    let fetchPromise: Promise<any[]> | null = null;
    fetchPromise = (async () => {
      try {
        const tools = await contextBridge.sendMessage(
          'background',
          'mcp:get-tools',
          { forceRefresh },
          { timeout: 10_000 }
        );

        const normalizedTools = this.normalizeValidTools(tools);
        const isStale =
          useToolStore.getState().catalogRevision !== startRevision ||
          this.inFlightToolsFetch !== fetchPromise ||
          this.toolUpdateSeq !== startUpdateSeq;

        if (isStale) {
          logMessage(`[McpClient] Ignoring stale tools/list response (${normalizedTools.length} tools)`);
          return normalizedTools;
        }

        const verified =
          useConnectionStore.getState().status === 'connected' &&
          normalizedTools.some(t => !t.name.startsWith('browser_'));

        useToolStore.getState().setAvailableTools(normalizedTools, { verified });
        logMessage(`[McpClient] Retrieved ${normalizedTools.length} tools (verified: ${verified})`);
        return normalizedTools;
      } catch (error) {
        if (this.inFlightToolsFetch === fetchPromise) {
          useToolStore.getState().invalidateUnknownCatalog();
        }
        const errorMessage = error instanceof Error ? error.message : String(error);
        logMessage(`[McpClient] Failed to get available tools: ${errorMessage}`);
        throw error;
      } finally {
        if (this.inFlightToolsFetch === fetchPromise) {
          this.inFlightToolsFetch = null;
          this.inFlightToolsRevision = null;
          useToolStore.getState().setRefreshingCatalog(false);
        }
      }
    })();

    this.inFlightToolsFetch = fetchPromise;
    this.inFlightToolsRevision = startRevision;
    return fetchPromise;
  }

  /**
   * Force a reconnect to the MCP SSE endpoint with enhanced state management
   */
  async forceReconnect(): Promise<boolean> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }

    logMessage('[McpClient] Force reconnect requested');

    const connectionStore = useConnectionStore.getState();

    try {
      // Set reconnecting state
      connectionStore.startReconnecting();

      // Emit reconnecting event immediately
      eventBus.emit('connection:status-changed', { status: 'reconnecting', error: undefined });

      const response = await contextBridge.sendMessage(
        'background',
        'mcp:force-reconnect',
        {},
        { timeout: 25_000 } // Increased timeout for reconnection
      );

      if (response?.code === 'busy') {
        connectionStore.stopReconnecting();
        const busyMsg = response?.error || 'A tool call is in progress; cannot reconnect right now.';
        logMessage(`[McpClient] Force reconnect skipped (busy): ${busyMsg}`);
        return false;
      }

      const isConnected = response?.isConnected ?? false;

      if (isConnected) {
        connectionStore.setConnected(Date.now());
        logMessage('[McpClient] Force reconnect successful');
        eventBus.emit('connection:status-changed', { status: 'connected', error: undefined });
        try {
          await this.getAvailableTools(true);
          logMessage('[McpClient] Tools refreshed after successful reconnection');
        } catch (toolError) {
          logMessage(`[McpClient] Failed to refresh tools after reconnect: ${toolError instanceof Error ? toolError.message : String(toolError)}`);
        }
      } else {
        const storeLatched = useConnectionStore.getState().latchedError;
        const isLatchedOrError =
          Boolean(storeLatched) ||
          response?.code === 'auth_failed' ||
          response?.code === 'permission_required' ||
          response?.code === 'config_changed' ||
          response?.code === 'invalid_config';
        const errorMsg = response?.error || storeLatched?.summary || 'Reconnect attempt failed';
        if (isLatchedOrError) {
          connectionStore.setDisconnected(errorMsg);
          eventBus.emit('connection:status-changed', { status: 'error', error: errorMsg });
        } else {
          connectionStore.setDisconnected(undefined);
          eventBus.emit('connection:status-changed', { status: 'disconnected', error: errorMsg });
        }
        logMessage(`[McpClient] Force reconnect failed: ${errorMsg}`);
      }

      return isConnected;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      connectionStore.setDisconnected(`Reconnect failed: ${errorMessage}`);
      logMessage(`[McpClient] Force reconnect error: ${errorMessage}`);

      // Emit error event for other components
      eventBus.emit('connection:status-changed', { status: 'error', error: `Reconnect failed: ${errorMessage}` });

      throw error;
    }
  }

  /**
   * Force an immediate connection status check
   */
  async forceConnectionStatusCheck(): Promise<void> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }

    logMessage('[McpClient] Forcing immediate connection status check');

    try {
      const statusResponse = await this.getCurrentConnectionStatus();
      if (statusResponse) {
        logMessage(`[McpClient] Immediate connection status: ${statusResponse.status} (isConnected: ${statusResponse.isConnected})`);
        if (statusResponse.activeProfileId !== undefined) {
          useConnectionStore
            .getState()
            .setActiveIdentity(statusResponse.activeProfileId, statusResponse.activeRevision, statusResponse.latchedError);
        }
        const connectionStatus: ConnectionStatus = statusResponse.latchedError
          ? 'error'
          : (statusResponse.status as ConnectionStatus);
        const errorSummary = statusResponse.error ?? statusResponse.latchedError?.summary;
        this.handleConnectionStatusChange(connectionStatus, errorSummary);
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logMessage(`[McpClient] Failed to get immediate connection status: ${errorMessage}`);
      // Don't throw - this is a best-effort check
    }
  }

  /**
   * Fetch current server configuration from background storage
   */
  async getServerConfig(): Promise<ServerConfig> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }

    logMessage('[McpClient] Getting server config');

    try {
      const config = await contextBridge.sendMessage(
        'background',
        'mcp:get-server-config',
        {},
        { timeout: 5_000 }
      );

      logMessage('[McpClient] Server config retrieved successfully');
      return config;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logMessage(`[McpClient] Failed to get server config: ${errorMessage}`);
      throw error;
    }
  }

  /**
   * Get current connection status from background script
   */
  async getProfilesSummary(): Promise<McpProfilesSummary> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }
    return await contextBridge.sendMessage('background', 'mcp:get-profiles-summary', {}, { timeout: 5_000 });
  }

  async switchProfile(profileId: string): Promise<{
    success: boolean;
    isConnected?: boolean;
    code?: string;
    error?: string;
    originPattern?: string;
    state?: McpProfilesSummary;
  }> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }
    const response = await contextBridge.sendMessage(
      'background',
      'mcp:switch-profile',
      { profileId },
      { timeout: 25_000 },
    );
    if (response?.state) {
      useConnectionStore.getState().setProfilesSummary(response.state);
    }
    if (response?.success) {
      useToolStore.getState().invalidateUnknownCatalog();
    }
    return response;
  }

  async openOptions(profileId?: string): Promise<void> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }
    await contextBridge.sendMessage('background', 'mcp:open-options', { profileId }, { timeout: 5_000 });
  }

  async getCurrentConnectionStatus(): Promise<{
    status: string;
    isConnected: boolean;
    error?: string;
    activeProfileId?: string;
    activeRevision?: number;
    latchedError?: LatchedConnectionError | null;
    timestamp: number;
  }> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }

    logMessage('[McpClient] Getting current connection status');

    try {
      const statusResponse = await contextBridge.sendMessage(
        'background',
        'mcp:get-connection-status',
        {},
        { timeout: 5_000 }
      );

      logMessage(`[McpClient] Current connection status retrieved: ${statusResponse.status}`);
      return statusResponse;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logMessage(`[McpClient] Failed to get current connection status: ${errorMessage}`);
      throw error;
    }
  }

  /**
   * Update server configuration in background storage
   */
  async updateServerConfig(config: Partial<ServerConfig>): Promise<boolean> {
    if (!this.isInitialized) {
      throw new Error('McpClient not initialized');
    }

    logMessage(`[McpClient] Updating server config: ${JSON.stringify(config)}`);

    try {
      const response = await contextBridge.sendMessage(
        'background',
        'mcp:update-server-config',
        { config },
        { timeout: 15_000 } // Increased timeout for reconnection process
      );

      const success = !!response?.success;

      if (success) {
        useToolStore.getState().invalidateUnknownCatalog();
        // Update local store
        useConnectionStore.getState().setServerConfig(config);
        logMessage('[McpClient] Server config updated successfully');
      } else {
        logMessage('[McpClient] Server config update failed');
      }

      return success;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logMessage(`[McpClient] Failed to update server config: ${errorMessage}`);
      throw error;
    }
  }

  /**
   * Get current connection status
   */
  getConnectionStatus(): ConnectionStatus {
    return useConnectionStore.getState().status;
  }

  /**
   * Check if client is properly initialized
   */
  isReady(): boolean {
    return this.isInitialized;
  }

  /**
   * Cleanup resources
   */
  cleanup(): void {
    this.stopHeartbeat();
    this.isInitialized = false;
    logMessage('[McpClient] Cleanup completed');
  }

  /* ------------------------------------------------------------------ */
  /* Singleton helper                                                   */
  /* ------------------------------------------------------------------ */
  public static getInstance(): McpClient {
    if (!McpClient.instance) {
      McpClient.instance = new McpClient();
    }
    return McpClient.instance;
  }

  /**
   * Reset singleton instance (useful for testing)
   */
  public static resetInstance(): void {
    if (McpClient.instance) {
      McpClient.instance.cleanup();
      McpClient.instance = null;
    }
  }
}

// Export the singleton for app-wide use
export const mcpClient = McpClient.getInstance();
export type { McpClient };
