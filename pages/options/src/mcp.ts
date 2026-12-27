// Thin wrapper around chrome.runtime.sendMessage matching the background's
// handleMcpMessage envelope. Requests: { type, payload, origin, timestamp, id }.
// Responses come back through sendResponse as { type, payload, success, error }.

import type {
  LatchedConnectionError,
  McpProfilesFullState,
  McpProfilesSummary,
  McpServerProfile,
  McpTransportType,
  ProfileInput,
} from '@extension/shared';

export type ConnectionType = McpTransportType;

export interface ServerConfig {
  uri: string;
  connectionType: ConnectionType;
}

export interface ConnectionStatusInfo {
  status: string;
  isConnected: boolean;
  error?: string;
  activeProfileId?: string;
  activeRevision?: number;
  latchedError?: LatchedConnectionError | null;
  timestamp: number;
}

export interface ProfileOperationResponse {
  success: boolean;
  isConnected?: boolean;
  code?: string;
  error?: string;
  originPattern?: string;
  profile?: McpServerProfile;
  state?: McpProfilesFullState | McpProfilesSummary;
}

interface McpResponse<T> {
  type: string;
  payload?: T;
  success: boolean;
  error?: string;
  code?: string;
}

let counter = 0;
const nextId = () => `options-${Date.now()}-${counter++}`;

const rawSend = <T>(type: string, payload: Record<string, unknown>): Promise<McpResponse<T>> =>
  chrome.runtime.sendMessage({ type, payload, origin: 'options', timestamp: Date.now(), id: nextId() });

// The background may be asleep when the page opens; the first message can be
// dropped while the worker spins up, so retry once.
const send = async <T>(type: string, payload: Record<string, unknown> = {}): Promise<T> => {
  let res: McpResponse<T> | undefined;
  try {
    res = await rawSend<T>(type, payload);
  } catch {
    res = undefined;
  }
  if (!res) {
    res = await rawSend<T>(type, payload);
  }
  if (!res?.success) {
    throw new Error(res?.error || 'No response from background');
  }
  return res.payload as T;
};

export const getServerConfig = () => send<ServerConfig>('mcp:get-server-config');

export const updateServerConfig = (config: ServerConfig) =>
  send<{ success: boolean }>('mcp:update-server-config', { config });

export const getConnectionStatus = () => send<ConnectionStatusInfo>('mcp:get-connection-status');

export const getProfilesFull = () => send<McpProfilesFullState>('mcp:get-profiles-full');

export const createProfile = (profile: ProfileInput) =>
  send<ProfileOperationResponse>('mcp:create-profile', { profile });

export const updateProfile = (id: string, patch: Partial<ProfileInput>, reconnect = true) =>
  send<ProfileOperationResponse>('mcp:update-profile', { id, patch, reconnect });

export const deleteProfile = (id: string) =>
  send<ProfileOperationResponse>('mcp:delete-profile', { id });

export const switchProfile = (profileId: string) =>
  send<ProfileOperationResponse>('mcp:switch-profile', { profileId });

export const forceReconnect = () =>
  send<{ isConnected: boolean; message?: string; error?: string; code?: string }>('mcp:force-reconnect');
