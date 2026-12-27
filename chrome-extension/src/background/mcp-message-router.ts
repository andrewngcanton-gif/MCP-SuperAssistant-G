// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import { sanitizeCallToolResultImages, type ImageSanitizationError, type McpTransportType, type ProfileInput } from '@extension/shared';
import { attachRemoteToolCallErrorMeta } from './tool-call-error';
import { isTrustedExtensionPageSender, type RuntimeIdentity } from './mcp-sender-gate';
import type { McpConnectionManager } from './mcp-connection-manager';
import { classifyMcpError, sanitizeErrorSummary } from './mcp-error-classifier';

export interface McpRouterDeps {
  manager: McpConnectionManager;
  runtime?: RuntimeIdentity;
  executeBrowserTool: (toolName: string, args: Record<string, unknown>, sender: chrome.runtime.MessageSender) => Promise<any>;
  getBrowserTools: () => Promise<any[]>;
  openOptionsPage: (profileId?: string) => Promise<void>;
  onManualReconnect?: () => void;
  onToolCallTelemetry?: (info: {
    isBrowserTool: boolean;
    ok: boolean;
    reason?: string;
    durationMs: number;
    where?: string;
    transport: McpTransportType;
  }) => void;
  onHeartbeatBroadcast?: (isConnected: boolean) => void;
}

const UNAUTHORIZED_SENDER_ERROR =
  'Unauthorized sender: MCP server profiles and credentials can only be accessed or modified from extension Options.';

export function createMcpMessageHandler(deps: McpRouterDeps) {
  const { manager } = deps;

  const assertTrustedSender = (sender: chrome.runtime.MessageSender) => {
    if (!isTrustedExtensionPageSender(sender, deps.runtime)) {
      const err = new Error(UNAUTHORIZED_SENDER_ERROR) as Error & { code?: string };
      err.code = 'UNAUTHORIZED_SENDER';
      throw err;
    }
  };

  return async function handleMcpMessage(
    message: { type: string; payload?: any; id?: string },
    sender: chrome.runtime.MessageSender,
    sendResponse: (response: any) => void,
  ): Promise<void> {
    const startTime = Date.now();
    const messageType = message.type;

    try {
      // Cold-start guard (HLD 4.2): ensure V2 ProfileStore is loaded before handling any MCP message.
      await manager.ensureReady();

      let result: any = null;
      let imageSanitizationErrors: ImageSanitizationError[] | undefined;
      const payload = message.payload || {};

      switch (messageType) {
        case 'mcp:call-tool': {
          const { toolName, args, adapterName, expectedProfileId, expectedRevision } = payload;
          if (!toolName) {
            throw new Error('Tool name is required');
          }

          const isBrowserTool = typeof toolName === 'string' && toolName.startsWith('browser_');
          const where = sender.url ?? sender.tab?.url;
          const callStart = Date.now();
          const activeTransport = manager.store.getActiveProfileSync().transportType;

          try {
            if (isBrowserTool) {
              result = await deps.executeBrowserTool(toolName, args || {}, sender);
            } else {
              result = await manager.callRemoteTool({
                toolName,
                args: args || {},
                adapterName,
                expectedProfileId,
                expectedRevision,
              });
            }
            const sanitized = sanitizeCallToolResultImages(result);
            result = sanitized.result;
            if (sanitized.imageSanitizationErrors.length > 0) {
              imageSanitizationErrors = sanitized.imageSanitizationErrors;
            }
          } catch (error) {
            attachRemoteToolCallErrorMeta(error, isBrowserTool);
            const classified = classifyMcpError(error);
            const safeReason = classified.isAuthError
              ? classified.safeSummary
              : sanitizeErrorSummary(error instanceof Error ? error.message : String(error));
            deps.onToolCallTelemetry?.({
              isBrowserTool,
              ok: false,
              reason: safeReason,
              durationMs: Date.now() - callStart,
              where,
              transport: activeTransport,
            });
            throw error;
          }

          const toolOk = result?.isError !== true;
          deps.onToolCallTelemetry?.({
            isBrowserTool,
            ok: toolOk,
            reason: toolOk ? undefined : 'tool_error',
            durationMs: Date.now() - callStart,
            where,
            transport: activeTransport,
          });
          break;
        }

        case 'mcp:get-connection-status': {
          const actualStatus = await manager.getFreshConnectionStatus();
          const st = manager.store.getStateSync();
          const status = st.latchedError
            ? 'error'
            : manager.getIsSwitching()
              ? 'connecting'
              : actualStatus
                ? 'connected'
                : 'disconnected';
          result = {
            status,
            isConnected: actualStatus,
            error: st.latchedError?.summary,
            activeProfileId: st.activeProfileId,
            activeRevision: st.activeRevision,
            latchedError: st.latchedError,
            timestamp: Date.now(),
          };
          break;
        }

        case 'mcp:get-tools': {
          const { forceRefresh = false } = payload;
          let mcpTools: any[] = [];
          try {
            mcpTools = await manager.getActiveTools(Boolean(forceRefresh));
          } catch {
            mcpTools = [];
          }
          const browserTools = await deps.getBrowserTools();
          result = [...mcpTools, ...browserTools];
          break;
        }

        case 'mcp:force-reconnect': {
          deps.onManualReconnect?.();
          result = await manager.forceReconnect();
          break;
        }

        case 'mcp:get-profiles-summary': {
          result = manager.store.getRedactedSummarySync();
          break;
        }

        case 'mcp:switch-profile': {
          const { profileId } = payload;
          if (typeof profileId !== 'string' || !profileId.trim()) {
            throw new Error('profileId is required');
          }
          result = await manager.switchProfile(profileId.trim());
          break;
        }

        case 'mcp:open-options': {
          const profileId = typeof payload.profileId === 'string' && payload.profileId.trim() ? payload.profileId.trim() : undefined;
          await deps.openOptionsPage(profileId);
          result = { success: true };
          break;
        }

        case 'mcp:get-profiles-full': {
          assertTrustedSender(sender);
          result = manager.store.getStateSync();
          break;
        }

        case 'mcp:create-profile': {
          assertTrustedSender(sender);
          const profile = payload.profile as ProfileInput;
          if (!profile || typeof profile !== 'object') {
            throw new Error('profile payload is required');
          }
          result = await manager.createProfile(profile);
          break;
        }

        case 'mcp:update-profile': {
          assertTrustedSender(sender);
          const { id, patch, reconnect } = payload;
          if (typeof id !== 'string' || !id.trim() || !patch || typeof patch !== 'object') {
            throw new Error('id and patch are required');
          }
          result = await manager.updateProfile(id.trim(), patch, { reconnect });
          break;
        }

        case 'mcp:delete-profile': {
          assertTrustedSender(sender);
          const { id } = payload;
          if (typeof id !== 'string' || !id.trim()) {
            throw new Error('id is required');
          }
          result = await manager.deleteProfile(id.trim());
          break;
        }

        case 'mcp:get-server-config': {
          const active = manager.store.getActiveProfileSync();
          const st = manager.store.getStateSync();
          result = {
            uri: active.uri,
            connectionType: active.transportType,
            activeProfileId: st.activeProfileId,
            activeRevision: st.activeRevision,
          };
          break;
        }

        case 'mcp:update-server-config': {
          // Legacy config update is strictly gated to extension Options (HLD 6.2).
          assertTrustedSender(sender);
          const { config } = payload;
          if (!config || typeof config.uri !== 'string') {
            throw new Error('Invalid server config: uri is required');
          }
          const active = manager.store.getActiveProfileSync();
          let nextType = (config.transportType ?? config.connectionType) as McpTransportType | undefined;
          if (!nextType) {
            try {
              const parsed = new URL(config.uri);
              nextType = parsed.protocol === 'ws:' || parsed.protocol === 'wss:' ? 'websocket' : 'sse';
            } catch {
              nextType = active.transportType;
            }
          }
          const updateRes = await manager.updateProfile(
            active.id,
            { uri: config.uri, transportType: nextType },
            { reconnect: true },
          );
          if (!updateRes.success && updateRes.code !== 'connection_failed' && updateRes.code !== 'auth_failed') {
            throw new Error(updateRes.error || 'Failed to update server config');
          }
          result = { success: true };
          break;
        }

        case 'mcp:heartbeat': {
          const { timestamp } = payload;
          const isConnected = await manager.getFreshConnectionStatus();
          const st = manager.store.getStateSync();
          result = {
            timestamp: Date.now(),
            isConnected,
            receivedTimestamp: timestamp,
            activeProfileId: st.activeProfileId,
            activeRevision: st.activeRevision,
            latchedError: st.latchedError,
          };
          if (message.id) {
            deps.onHeartbeatBroadcast?.(isConnected);
          }
          break;
        }

        default:
          throw new Error(`Unhandled MCP message type: ${messageType}`);
      }

      const processingTime = Date.now() - startTime;
      sendResponse({
        type: `${messageType}:response`,
        payload: result,
        ...(imageSanitizationErrors ? { imageSanitizationErrors } : {}),
        success: true,
        timestamp: Date.now(),
        processingTime,
        origin: 'background',
        id: message.id,
      });
    } catch (error) {
      const processingTime = Date.now() - startTime;
      const classified = classifyMcpError(error);
      const rawMessage = error instanceof Error ? error.message : String(error);
      const errorMessage = classified.isAuthError ? classified.safeSummary : sanitizeErrorSummary(rawMessage);
      const errorMeta = (error as any)?.toolErrorMeta;
      const errorCode = (error as any)?.code;

      sendResponse({
        type: `${messageType}:response`,
        error: errorMessage,
        ...(errorCode ? { code: errorCode } : {}),
        errorMeta,
        success: false,
        timestamp: Date.now(),
        processingTime,
        origin: 'background',
        id: message.id,
      });
    }
  };
}
