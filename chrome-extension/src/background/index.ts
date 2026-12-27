import 'webextension-polyfill';
import { exampleThemeStorage } from '@extension/storage';
import { RemoteConfigManager } from './remote-config-manager';
import {
  isMcpServerConnected,
  forceReconnectToMcpServer,
  checkMcpServerConnection,
  onMcpConnectionStatusChange,
  getMcpDiagnostics,
  callToolWithBackwardsCompatibility,
  getPrimitivesWithBackwardsCompatibility,
  disconnectMcpClient,
  resetMcpConnectionStateForRecovery,
  normalizeToolsFromPrimitives as normalizeTools,
  type TransportType,
} from '../mcpclient/index';
import { telemetry, TELEMETRY_ALARM, HEARTBEAT_EVERY_MINUTES } from '../../utils/telemetry';
import { failReason, msBucket, proxyVersion, serverCount } from '../../utils/telemetry-core';
import type { DropCause } from '../../utils/telemetry-core';
import { telemetryStorage } from '@extension/storage';
import { getBrowserTools, executeBrowserTool, listTabsRaw, readTabRaw } from './browser-tools';
import { browserBridgeStorage } from '@extension/storage';
import { initCaptureFlow, handleContentReady } from './browser-tools/capture';
import { handleCustomInstructionsMutation } from './custom-instructions';
import { CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE } from '@extension/shared/lib/custom-instructions';
import type { LatchedConnectionError, McpProfilesSummary } from '@extension/shared';
import { McpProfileStore } from './mcp-profile-store';
import { McpConnectionManager, type McpClientAdapter } from './mcp-connection-manager';
import { createMcpMessageHandler } from './mcp-message-router';
import { createLogger } from '@extension/shared/lib/logger';

const logger = createLogger('BACKGROUND');

type ConnectionType = TransportType;

// Remote Config Manager
let remoteConfigManager: RemoteConfigManager | null = null;

// Connection-health telemetry (in memory; a restarted worker simply records a fresh connect).
let connectedAt = 0;
let pendingConnectReport = false;
let nextDropCause: DropCause | undefined;
let lastProxyVersion = 'unknown';
let isConnected = false;
let connectionType: ConnectionType = 'sse';
let mcpToolCount = 0;
let markConnectionChecked!: () => void;
const connectionChecked = new Promise<void>(resolve => (markConnectionChecked = resolve));

function recordConnectionStatusTelemetry(status: boolean, transport: ConnectionType): void {
  connectionType = transport;
  if (status && !isConnected) {
    void telemetry.connected(transport);
    connectedAt = Date.now();
    pendingConnectReport = true;
  }
  if (!status && isConnected) {
    void telemetry.conn.dropped({
      transport,
      proxyVersion: lastProxyVersion,
      cause: nextDropCause ?? 'other',
      connectedMs: Date.now() - connectedAt,
      inFlight: getMcpDiagnostics().inFlight,
    });
  }
  nextDropCause = undefined;
  isConnected = status;
}

const mcpProfileStore = new McpProfileStore();

const mcpClientAdapter: McpClientAdapter = {
  async connectAndFetchPrimitives({ uri, type, headers, connectionKey }) {
    await forceReconnectToMcpServer(uri, type, { headers, connectionKey });
    const primitives = await getPrimitivesWithBackwardsCompatibility(uri, true, type, { headers, connectionKey });
    return normalizeTools(primitives);
  },
  async disconnect() {
    await disconnectMcpClient();
  },
  async isHealthy() {
    return checkMcpServerConnection();
  },
  isConnected() {
    return isMcpServerConnected();
  },
  async callTool({ uri, type, headers, connectionKey, toolName, args, adapterName }) {
    return callToolWithBackwardsCompatibility(uri, toolName, args, adapterName, type, { headers, connectionKey });
  },
  async getPrimitives({ uri, type, headers, connectionKey, forceRefresh }) {
    const primitives = await getPrimitivesWithBackwardsCompatibility(uri, forceRefresh, type, { headers, connectionKey });
    return normalizeTools(primitives);
  },
  resetForRecovery() {
    resetMcpConnectionStateForRecovery();
  },
};

const mcpConnectionManager = new McpConnectionManager({
  store: mcpProfileStore,
  client: mcpClientAdapter,
  broadcast: {
    connectionStatus(payload) {
      broadcastConnectionStatusToContentScripts(payload);
    },
    tools(mcpTools) {
      return broadcastToolsUpdateToContentScripts(mcpTools);
    },
    profilesUpdated(summary) {
      broadcastProfilesUpdatedToContentScripts(summary);
    },
    serverConfigUpdated(config) {
      broadcastConfigUpdateToContentScripts(config);
    },
  },
  onStatusChange(connected, transport) {
    recordConnectionStatusTelemetry(connected, transport);
  },
  onConnectFailed(transport, message, attempt) {
    void telemetry.conn.connectFailed({ transport, message, attempt });
  },
});

async function openOptionsForProfile(profileId?: string): Promise<void> {
  const suffix = profileId ? `?profile=${encodeURIComponent(profileId)}#mcp` : '#mcp';
  const targetUrl = chrome.runtime.getURL(`options/index.html${suffix}`);
  const baseOptionsUrl = chrome.runtime.getURL('options/index.html');
  try {
    const tabs = await chrome.tabs.query({});
    const existing = tabs.find(t => {
      if (typeof t.url !== 'string' || !t.url.startsWith(baseOptionsUrl)) return false;
      try {
        const parsed = new URL(t.url);
        if (parsed.hash.startsWith('#grant') || parsed.hash.startsWith('#consent')) return false;
      } catch {
        return false;
      }
      return true;
    });
    if (existing?.id !== undefined) {
      await chrome.tabs.update(existing.id, { url: targetUrl, active: true });
      if (existing.windowId !== undefined) {
        await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      }
      return;
    }
  } catch {
    // Fall through to creating a new tab
  }
  await chrome.tabs.create({ url: targetUrl });
}

const handleMcpMessage = createMcpMessageHandler({
  manager: mcpConnectionManager,
  executeBrowserTool,
  getBrowserTools,
  openOptionsPage: openOptionsForProfile,
  onManualReconnect: () => {
    void telemetry.conn.manualReconnect();
  },
  onToolCallTelemetry: ({ isBrowserTool, ok, reason, durationMs, where, transport }) => {
    const normalizedReason = ok ? undefined : reason === 'tool_error' ? 'tool_error' : failReason(reason ?? '');
    const callCtx = () => ({
      transport,
      proxy_version: lastProxyVersion,
      duration: msBucket(durationMs),
    });
    if (!isBrowserTool) {
      void telemetry.conn.toolCall({ ok, reason: normalizedReason, ms: durationMs });
    }
    void telemetry
      .toolRun(isBrowserTool, ok, where)
      .then(() => (ok ? undefined : telemetry.error('tool_failed', where, normalizedReason ?? 'tool_error', isBrowserTool ? {} : callCtx())));
  },
  onHeartbeatBroadcast: connected => {
    setTimeout(() => {
      const st = mcpConnectionManager.store.getStateSync();
      chrome.tabs.query({}, tabs => {
        tabs.forEach(tab => {
          if (tab.id) {
            chrome.tabs
              .sendMessage(tab.id, {
                type: 'mcp:heartbeat-response',
                payload: {
                  timestamp: Date.now(),
                  isConnected: connected,
                  activeProfileId: st.activeProfileId,
                  activeRevision: st.activeRevision,
                  latchedError: st.latchedError,
                },
                origin: 'background',
                timestamp: Date.now(),
              })
              .catch(() => {});
          }
        });
      });
    }, 0);
  },
});

async function initializeExtension() {
  logger.debug('Extension initializing...');

  try {
    const theme = await exampleThemeStorage.get();
    logger.debug('Theme initialized:', theme);
  } catch (error) {
    logger.warn('Error initializing theme, continuing with defaults:', error);
  }

  await mcpConnectionManager.ensureReady();
  const active = mcpProfileStore.getActiveProfileSync();
  connectionType = active.transportType;
  logger.debug('Background script initialized with active profile:', { id: active.id, transportType: active.transportType });

  await initializeRemoteConfig();
  logger.debug('Extension initialized successfully');

  mcpConnectionManager
    .tryConnectActiveProfile({ scheduleRetry: true })
    .catch(error => {
      logger.debug(`Initial connection attempt failed: ${error instanceof Error ? error.message : String(error)}`);
    })
    .finally(markConnectionChecked);
}

onMcpConnectionStatusChange(event => {
  if (!event.dropped) return;
  logger.debug('[Background] Connection dropped:', event.detail);
  nextDropCause = /websocket/i.test(event.detail ?? '') ? 'socket_closed' : 'call_lost';
  mcpConnectionManager.handleUnexpectedDrop(event.detail);
});

const PERIODIC_CHECK_INTERVAL = 15000;
setInterval(() => {
  void mcpConnectionManager.runPeriodicCheck().catch(err => {
    logger.warn('[Background] Periodic check error:', err);
  });
}, PERIODIC_CHECK_INTERVAL);
// Note: This may not catch all async errors perfectly depending on how they propagate
// Telemetry gets a code only, never the message or stack.
self.addEventListener('unhandledrejection', event => {
  logger.error('Unhandled rejection in service worker:', event.reason);
  void telemetry.error('sw_unhandled');
});

self.addEventListener('error', event => {
  logger.error('Uncaught error in service worker:', event.error);
  void telemetry.error('sw_unhandled');
});

// --- Lifecycle Events ---

chrome.runtime.onInstalled.addListener(async details => {
  logger.debug('Extension installed or updated:', details.reason);
  void telemetry.installed(details.reason, details.previousVersion);
  // Both install and update: drop any uninstall URL persisted under this extension id.
  void telemetry.clearUninstallUrl();

  const currentVersion = chrome.runtime.getManifest().version;
  const installDate = new Date().toISOString();

  // Perform initial setup on first install
  if (details.reason === 'install') {
    logger.debug('Performing first-time installation setup.');

    await chrome.storage.local.set({ installDate, version: currentVersion });

    // Initialize Remote Config after installation
    if (remoteConfigManager && remoteConfigManager.initialized) {
      await remoteConfigManager.fetchConfig(true);
    }
    
  } else if (details.reason === 'update') {
    const previousVersion = details.previousVersion || 'unknown';
    logger.debug(`Extension updated from ${previousVersion} to ${currentVersion}`);

    // Store version information
    await chrome.storage.local.set({
      version: currentVersion,
      previousVersion: previousVersion,
      lastUpdateDate: new Date().toISOString()
    });

    // Notify Remote Config about version update
    if (remoteConfigManager && remoteConfigManager.initialized) {
      await remoteConfigManager.fetchConfig(true);
    }
    
    // Broadcast version update to content scripts
    setTimeout(() => {
      chrome.tabs.query({}, (tabs) => {
        tabs.forEach(tab => {
          if (tab.id) {
            chrome.tabs.sendMessage(tab.id, {
              type: 'app:version-updated',
              data: {
                oldVersion: previousVersion,
                newVersion: currentVersion,
                timestamp: Date.now()
              }
            }).catch(() => {
              // Ignore errors for tabs that can't receive messages
            });
          }
        });
      });
    }, 1000); // Delay to ensure content scripts are ready
  }

  // Re-initialize after install/update (optional, depending on setup)
  // initializeExtension().catch(err => logger.error("Error re-initializing after install:", err));
});

chrome.runtime.onStartup.addListener(() => {
  logger.debug('Browser startup detected.');
  // Re-check connection on startup
  initializeExtension().catch(err => logger.error('Error initializing on startup:', err));
});

// Start extension initialization
initializeExtension()
  .then(() => {
    logger.debug('Extension startup complete');
  })
  .catch(error => {
    logger.error('Error during extension initialization:', error);
    logger.debug('Extension will continue running with limited functionality');
    markConnectionChecked();
  });

// --- Telemetry: daily heartbeat + rollup, once the initial connection check has settled ---
const telemetryTick = () =>
  connectionChecked.then(() => telemetry.tick({ connected: isConnected, transport: connectionType, tools: mcpToolCount }));
void telemetryTick();
// Clears the URL registered by older builds on every worker start; onInstalled covers updates.
void telemetry.clearUninstallUrl();
chrome.alarms.get(TELEMETRY_ALARM).then(a => {
  // Re-creating on every worker start would reset the period, so only create it once.
  if (!a) void chrome.alarms.create(TELEMETRY_ALARM, { periodInMinutes: HEARTBEAT_EVERY_MINUTES });
});
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === TELEMETRY_ALARM) void telemetryTick();
});

logger.debug('Background script loaded');
logger.debug("Edit 'chrome-extension/src/background/index.ts' and save to reload.");

// --- Browser Bridge wiring ---
initCaptureFlow();

// When browser-bridge settings change (e.g. tools toggled on/off), re-broadcast the
// merged tool list so the sidebar reflects the new toggle immediately.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes['browser-bridge-settings']) return;
  (async () => {
    let mcpTools: any[] = [];
    if (mcpConnectionManager.getIsConnected()) {
      try {
        mcpTools = await mcpConnectionManager.getActiveTools(false);
      } catch (error) {
        logger.warn('[Background] Could not refresh MCP tools on settings change:', error);
      }
    }
    await broadcastToolsUpdateToContentScripts(mcpTools);
  })().catch(err => logger.error('[Background] Error broadcasting tools on settings change:', err));
});

// Granting browser access (<all_urls>) turns AI browser tools on;
// single-origin MCP host grants do NOT trigger Browser Bridge.
chrome.permissions.onAdded.addListener(p => {
  if (p.origins?.includes('<all_urls>')) {
    void browserBridgeStorage.set(s => ({ ...s, browserToolsEnabled: true, browserControlEnabled: true }));
  }
  void mcpConnectionManager.handlePermissionsAdded();
});

chrome.permissions.onRemoved.addListener(() => {
  void mcpConnectionManager.handlePermissionsRemoved();
});

let grantWindowId: number | undefined;

// --- Enhanced Message Handling ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Enhanced logging for debugging
  logger.debug('[Background] Received message:', {
    type: message.type || message.command,
    origin: message.origin || 'unknown',
    id: message.id,
    hasPayload: !!message.payload,
    from: sender.tab ? `tab-${sender.tab.id}` : 'extension'
  });

  // Browser Bridge: content script announcing it's ready to receive a queued capture
  if (message.type === 'browser-bridge:content-ready') {
    handleContentReady(sender, sendResponse);
    return true; // Async response
  }

  // Browser Bridge: user-initiated tab picker (NOT an AI tool call; not gated on browserToolsEnabled).
  // Still enforces denylist / excluded hosts / <all_urls> via the shared raw helpers.
  if (message.type === 'browser-bridge:list-tabs') {
    (async () => {
      const { domainDenylist } = await browserBridgeStorage.get();
      const [tabs, hasAllUrls] = await Promise.all([
        listTabsRaw(domainDenylist),
        chrome.permissions.contains({ origins: ['<all_urls>'] }),
      ]);
      sendResponse({ success: true, tabs, senderTabId: sender.tab?.id, hasAllUrls });
    })().catch(e => sendResponse({ success: false, error: String(e) }));
    return true; // Async response
  }

  if (message.type === 'browser-bridge:get-tab-content') {
    const { tabId, maxChars } = message.payload ?? {};
    readTabRaw(Number(tabId), { maxChars })
      .then(r => {
        if (r.ok) void telemetry.record('tab_attach', sender.url ?? sender.tab?.url);
        sendResponse(
          r.ok
            ? { success: true, title: r.title, url: r.url, content: r.content, truncated: r.truncated }
            : { success: false, error: r.error, needsPermission: r.needsPermission },
        );
      })
      .catch(e => sendResponse({ success: false, error: String(e) }));
    return true; // Async response
  }

  // Content scripts can't call chrome.permissions.request, so open a small extension window
  // centered over the sender's window; one click there brings up Chrome's own prompt.
  // Firefox only: usage statistics need the browser's data consent, which updaters were never asked for.
  if (message.type === 'telemetry:consent-needed') {
    (async () => {
      const perms = (await chrome.permissions.getAll()) as { data_collection?: string[] };
      const { consentPromptDismissed } = await chrome.storage.local.get('consentPromptDismissed');
      const needed =
        !!perms.data_collection &&
        !perms.data_collection.includes('technicalAndInteraction') &&
        (await telemetryStorage.get()).enabled &&
        !consentPromptDismissed;
      sendResponse({ needed });
    })().catch(() => sendResponse({ needed: false }));
    return true;
  }
  if (message.type === 'telemetry:consent-dismiss') {
    void chrome.storage.local.set({ consentPromptDismissed: true });
    return false;
  }

  if (message.type === 'browser-bridge:request-access' || message.type === 'telemetry:request-consent') {
    const page = message.type === 'telemetry:request-consent' ? '#consent' : '#grant';
    (async () => {
      // Re-clicking "Allow access" focuses the open window instead of stacking another.
      if (grantWindowId !== undefined) {
        try {
          await chrome.windows.update(grantWindowId, { focused: true });
          return;
        } catch {
          grantWindowId = undefined; // closed since
        }
      }
      const width = 420;
      const height = 280;
      const parent = sender.tab ? await chrome.windows.get(sender.tab.windowId) : undefined;
      const left = parent?.left !== undefined ? Math.round(parent.left + ((parent.width ?? width) - width) / 2) : undefined;
      const top = parent?.top !== undefined ? Math.round(parent.top + ((parent.height ?? height) - height) / 3) : undefined;
      const win = await chrome.windows.create({
        url: chrome.runtime.getURL(`options/index.html${page}`),
        type: 'popup',
        width,
        height,
        left,
        top,
        focused: true,
      });
      grantWindowId = win?.id;
    })().catch(e => logger.warn('[Background] Could not open access window:', e));
    return false;
  }

  // Custom instructions: content contexts delegate migration and edits to this
  // extension-wide serialized owner so a stale migration cannot overwrite a
  // confirmed save from another tab.
  if (message.type === CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE) {
    handleCustomInstructionsMutation(message, sendResponse);
    return true; // Async response
  }

  // Usage statistics from content scripts: only these features; the site comes from the sender URL.
  if (message.type === 'telemetry') {
    const where = sender.url ?? sender.tab?.url;
    if (sender.tab && ['auto_execute', 'chip', 'sidebar'].includes(message.feature)) {
      void telemetry.record(message.feature, where);
    } else if (sender.tab && message.feature === 'instructions') {
      void telemetry.instructions(where);
    } else if (sender.tab && message.feature === 'card') {
      void telemetry.card(where);
    } else if (sender.tab && message.feature === 'setup_copy') {
      void telemetry.setupCopied(where);
    }
    return false;
  }

  /* ------------------------------------------------------------------ */
  /* MCP ContextBridge integration                                       */
  /* ------------------------------------------------------------------ */
  if (typeof message.type === 'string' && message.type.startsWith('mcp:')) {
    // Handle MCP messages asynchronously
    handleMcpMessage(message, sender, sendResponse);
    return true; // Keep channel open for async response
  }

  /* ------------------------------------------------------------------ */
  /* Remote Config integration                                           */
  /* ------------------------------------------------------------------ */
  if (typeof message.type === 'string' && message.type.startsWith('remote-config:')) {
    // Handle Remote Config messages asynchronously
    handleRemoteConfigMessage(message, sender, sendResponse);
    return true; // Keep channel open for async response
  }

  // Fallback – message not handled here
  logger.debug('[Background] Message not handled, ignoring:', message.type || message.command);
  return false;
});

function sendBroadcastToAllContexts(broadcastMessage: Record<string, unknown>) {
  chrome.tabs.query({}, tabs => {
    tabs.forEach(tab => {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, broadcastMessage).catch(() => {});
      }
    });
  });
  // Also notify extension pages (e.g. Options) if open
  try {
    chrome.runtime.sendMessage(broadcastMessage).catch(() => {});
  } catch {
    // Ignore when no extension pages are listening
  }
}

function broadcastConnectionStatusToContentScripts(payload: {
  status: 'connected' | 'disconnected' | 'connecting' | 'error';
  isConnected: boolean;
  error?: string;
  activeProfileId: string;
  activeRevision: number;
  latchedError: LatchedConnectionError | null;
}) {
  logger.debug(`Broadcasting connection status: ${payload.status} (connected: ${payload.isConnected})`);
  sendBroadcastToAllContexts({
    type: 'connection:status-changed',
    payload: {
      status: payload.status,
      error: payload.error || undefined,
      isConnected: payload.isConnected,
      activeProfileId: payload.activeProfileId,
      activeRevision: payload.activeRevision,
      latchedError: payload.latchedError,
      timestamp: Date.now(),
    },
    origin: 'background',
    timestamp: Date.now(),
  });
}

async function broadcastToolsUpdateToContentScripts(mcpTools: any[]) {
  mcpToolCount = mcpTools.length;
  if (isConnected) void telemetry.toolsListed(connectionType, mcpTools.length);
  if (isConnected && pendingConnectReport) {
    pendingConnectReport = false;
    const d = getMcpDiagnostics();
    lastProxyVersion = proxyVersion(d.serverName, d.serverVersion);
    void telemetry.conn.connected({
      transport: connectionType,
      proxyVersion: lastProxyVersion,
      tools: mcpTools.length,
      servers: serverCount(mcpTools.map(t => String(t?.name ?? ''))),
    });
  }
  const browserTools = await getBrowserTools();
  const tools = [...mcpTools, ...browserTools];
  logger.debug(`Broadcasting tools update to content scripts: ${tools.length} tools`);

  sendBroadcastToAllContexts({
    type: 'mcp:tool-update',
    payload: { tools },
    origin: 'background',
    timestamp: Date.now(),
  });
}

function broadcastProfilesUpdatedToContentScripts(summary: McpProfilesSummary) {
  logger.debug(`Broadcasting profiles update (active: ${summary.activeProfileId}, rev: ${summary.activeRevision})`);
  sendBroadcastToAllContexts({
    type: 'mcp:profiles-updated',
    payload: summary,
    origin: 'background',
    timestamp: Date.now(),
  });
}

function broadcastConfigUpdateToContentScripts(config: {
  uri: string;
  connectionType: ConnectionType;
  activeProfileId: string;
  activeRevision: number;
}) {
  logger.debug(`Broadcasting config update to content scripts: ${config.uri}`);
  sendBroadcastToAllContexts({
    type: 'mcp:server-config-updated',
    payload: {
      config: {
        uri: config.uri,
        connectionType: config.connectionType,
      },
      activeProfileId: config.activeProfileId,
      activeRevision: config.activeRevision,
    },
    origin: 'background',
    timestamp: Date.now(),
  });
}
/**
 * Enhanced Remote Config message handler
 * 
 * @param message - The message received from the content script
 * @param sender - Chrome runtime message sender information
 * @param sendResponse - Callback function to send response back to sender
 */
async function handleRemoteConfigMessage(
  message: any, 
  sender: chrome.runtime.MessageSender, 
  sendResponse: (response: any) => void
) {
  const startTime = Date.now();
  
  try {
    logger.debug(`Processing Remote Config message: ${message.type}`);
    
    if (!remoteConfigManager || !remoteConfigManager.initialized) {
      throw new Error('Remote Config Manager not initialized');
    }
    
    let result: any = null;

    switch (message.type) {
      case 'remote-config:fetch': {
        const { force = false } = message.payload || {};
        logger.debug(`Fetching remote config (force: ${force})`);
        await remoteConfigManager.fetchConfig(force);
        result = { success: true, timestamp: Date.now() };
        break;
      }

      case 'remote-config:get-feature-flag': {
        const { flagName } = message.payload || {};
        if (!flagName) {
          throw new Error('Feature flag name is required');
        }
        
        logger.debug(`Getting feature flag: ${flagName}`);
        result = await remoteConfigManager.getFeatureFlag(flagName);
        break;
      }

      case 'remote-config:get-config': {
        const { key } = message.payload || {};
        if (key) {
          logger.debug(`Getting specific config for key: ${key}`);
          result = await remoteConfigManager.getSpecificConfig(key);
        } else {
          logger.debug('[Background] Getting all remote config');
          result = await remoteConfigManager.getAllConfig();
        }
        //development
        // logger.debug('[Background] Remote config retrieved:', result);
        break;
      }

      case 'remote-config:get-status': {
        logger.debug('[Background] Getting remote config status');
        result = {
          initialized: remoteConfigManager.initialized,
          lastFetchTime: await remoteConfigManager.getLastFetchTimePublic(),
          timestamp: Date.now()
        };
        break;
      }

      case 'remote-config:clear-cache': {
        logger.debug('[Background] Clearing remote config cache and refreshing');
        const success = await remoteConfigManager.clearCacheAndRefresh();
        result = {
          success,
          timestamp: Date.now()
        };
        break;
      }

      default:
        throw new Error(`Unknown remote config message type: ${message.type}`);
    }

    // Send success response
    const response = {
      success: true,
      data: result,
      processingTime: Date.now() - startTime,
      timestamp: Date.now()
    };
    
    logger.debug(`Remote Config message processed successfully: ${message.type} (${response.processingTime}ms)`);
    sendResponse(response);
    
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error(`Error processing Remote Config message ${message.type}:`, error);
    
    // Send error response
    const response = {
      success: false,
      error: errorMessage,
      processingTime: Date.now() - startTime,
      timestamp: Date.now()
    };
    
    sendResponse(response);
  }
}

/**
 * Initialize Remote Config Manager
 */
async function initializeRemoteConfig(): Promise<void> {
  try {
    remoteConfigManager = new RemoteConfigManager();
    await remoteConfigManager.initialize();
    logger.debug('[Background] Remote Config Manager initialized successfully');
    
    // Make RemoteConfigManager globally accessible for testing
    if (typeof globalThis !== 'undefined') {
      (globalThis as any).remoteConfigManager = remoteConfigManager;
      logger.debug('[Background] RemoteConfigManager is now accessible globally as window.remoteConfigManager');
    }
  } catch (error) {
    logger.error('[Background] Failed to initialize Remote Config Manager:', error);
    // Don't throw - let the extension continue without remote config
  }
}

