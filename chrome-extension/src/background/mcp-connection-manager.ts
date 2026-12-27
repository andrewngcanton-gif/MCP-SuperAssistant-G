// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  haveConnectionFieldsChanged,
  isLoopbackUrl,
  normalizeOriginPattern,
  validateProfileConfig,
  type LatchedConnectionError,
  type McpProfilesFullState,
  type McpProfilesSummary,
  type McpServerProfile,
  type McpTransportType,
  type ProfileInput,
} from '@extension/shared';
import { McpProfileStore } from './mcp-profile-store';
import { classifyMcpError, sanitizeErrorSummary } from './mcp-error-classifier';

export interface McpClientAdapter {
  connectAndFetchPrimitives(params: {
    uri: string;
    type: McpTransportType;
    headers?: Record<string, string>;
    connectionKey: string;
  }): Promise<any[]>;
  disconnect(): Promise<void>;
  isHealthy(): Promise<boolean>;
  isConnected(): boolean;
  callTool(params: {
    uri: string;
    type: McpTransportType;
    headers?: Record<string, string>;
    connectionKey: string;
    toolName: string;
    args: Record<string, unknown>;
    adapterName?: string;
  }): Promise<any>;
  getPrimitives(params: {
    uri: string;
    type: McpTransportType;
    headers?: Record<string, string>;
    connectionKey: string;
    forceRefresh: boolean;
  }): Promise<any[]>;
  resetForRecovery?(): void;
}

export interface PermissionsAdapter {
  contains(permissions: { origins?: string[] }): Promise<boolean>;
}

export interface BroadcastAdapter {
  connectionStatus(payload: {
    status: 'connected' | 'disconnected' | 'connecting' | 'error';
    isConnected: boolean;
    error?: string;
    activeProfileId: string;
    activeRevision: number;
    latchedError: LatchedConnectionError | null;
  }): void;
  tools(mcpTools: any[]): Promise<void> | void;
  profilesUpdated(summary: McpProfilesSummary): void;
  serverConfigUpdated(config: {
    uri: string;
    connectionType: McpTransportType;
    activeProfileId: string;
    activeRevision: number;
  }): void;
}

export interface ConnectionOperationResult {
  success: boolean;
  isConnected?: boolean;
  code?: 'busy' | 'invalid_config' | 'permission_required' | 'auth_failed' | 'connection_failed';
  error?: string;
  originPattern?: string;
  profile?: McpServerProfile;
  state?: McpProfilesFullState | McpProfilesSummary;
}

export class McpConnectionManager {
  readonly store: McpProfileStore;
  private client: McpClientAdapter;
  private permissions: PermissionsAdapter;
  private broadcast: BroadcastAdapter;
  private onStatusChange?: (connected: boolean, transport: McpTransportType) => void;
  private onConnectFailed?: (transport: McpTransportType, message: string, attempt: number) => void;

  private isConnectedFlag = false;
  private isConnectingFlag = false;
  private connectAttemptSeq = 0;
  private isSwitchingFlag = false;
  private inflightToolCalls = 0;
  private connectionAttemptCount = 0;
  private readonly MAX_CONNECTION_ATTEMPTS = 3;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private switchLockChain: Promise<void> = Promise.resolve();
  private lastHealthCheckAt = 0;
  private healthCheckInFlight: Promise<boolean> | null = null;
  private readonly connectTimeoutMs: number;

  constructor(options: {
    store: McpProfileStore;
    client: McpClientAdapter;
    permissions?: PermissionsAdapter;
    broadcast: BroadcastAdapter;
    onStatusChange?: (connected: boolean, transport: McpTransportType) => void;
    onConnectFailed?: (transport: McpTransportType, message: string, attempt: number) => void;
    connectTimeoutMs?: number;
  }) {
    this.store = options.store;
    this.client = options.client;
    this.permissions = options.permissions ?? {
      contains: perms => chrome.permissions.contains(perms),
    };
    this.broadcast = options.broadcast;
    this.onStatusChange = options.onStatusChange;
    this.onConnectFailed = options.onConnectFailed;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 20000;
  }

  async ensureReady(): Promise<McpProfilesFullState> {
    return this.store.ensureReady();
  }

  getIsConnected(): boolean {
    return this.isConnectedFlag;
  }

  getIsConnecting(): boolean {
    return this.isConnectingFlag;
  }

  getIsSwitching(): boolean {
    return this.isSwitchingFlag;
  }

  getInflightToolCalls(): number {
    return this.inflightToolCalls;
  }

  private setConnectedFlag(connected: boolean): void {
    const active = this.store.getActiveProfileSync();
    this.isConnectedFlag = connected;
    this.onStatusChange?.(connected, active.transportType);
  }

  private cancelScheduledRetry(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private withSwitchLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.switchLockChain.then(fn, fn);
    this.switchLockChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private makeConnectionKey(profileId: string, revision: number): string {
    return `${profileId}:${revision}`;
  }

  private emitStatus(
    status: 'connected' | 'disconnected' | 'connecting' | 'error',
    isConnected: boolean,
    error?: string,
  ): void {
    const st = this.store.getStateSync();
    this.broadcast.connectionStatus({
      status,
      isConnected,
      error,
      activeProfileId: st.activeProfileId,
      activeRevision: st.activeRevision,
      latchedError: st.latchedError,
    });
  }

  private emitProfilesAndConfig(): void {
    const summary = this.store.getRedactedSummarySync();
    const active = this.store.getActiveProfileSync();
    this.broadcast.profilesUpdated(summary);
    this.broadcast.serverConfigUpdated({
      uri: active.uri,
      connectionType: active.transportType,
      activeProfileId: summary.activeProfileId,
      activeRevision: summary.activeRevision,
    });
  }

  async checkOriginPermission(uri: string): Promise<{ allowed: boolean; pattern: string | null }> {
    if (isLoopbackUrl(uri)) {
      return { allowed: true, pattern: null };
    }
    const pattern = normalizeOriginPattern(uri);
    if (!pattern) {
      return { allowed: true, pattern: null };
    }
    try {
      const allowed = await this.permissions.contains({ origins: [pattern] });
      return { allowed, pattern };
    } catch {
      return { allowed: false, pattern };
    }
  }

  private async connectWithTimeout(params: {
    uri: string;
    type: McpTransportType;
    headers?: Record<string, string>;
    connectionKey: string;
  }): Promise<any[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Connection timeout after ${this.connectTimeoutMs}ms`)), this.connectTimeoutMs);
    });
    try {
      return await Promise.race([this.client.connectAndFetchPrimitives(params), timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async attemptConnectActiveProfile(
    profile: McpServerProfile,
    revision: number,
    headers: Record<string, string> | undefined,
  ): Promise<ConnectionOperationResult> {
    const attemptId = ++this.connectAttemptSeq;
    this.isConnectingFlag = true;
    try {
      const tools = await this.connectWithTimeout({
        uri: profile.uri,
        type: profile.transportType,
        headers,
        connectionKey: this.makeConnectionKey(profile.id, revision),
      });
      this.connectionAttemptCount = 0;
      this.setConnectedFlag(true);
      this.emitStatus('connected', true);
      await this.broadcast.tools(tools);
      return {
        success: true,
        isConnected: true,
        state: this.store.getRedactedSummarySync(),
      };
    } catch (error) {
      const classified = classifyMcpError(error);
      this.onConnectFailed?.(profile.transportType, classified.safeSummary, 1);
      await this.client.disconnect().catch(() => {});
      this.setConnectedFlag(false);

      if (classified.isAuthError) {
        const latched: LatchedConnectionError = {
          profileId: profile.id,
          revision,
          code: 'auth_failed',
          statusCode: classified.statusCode,
          summary: classified.safeSummary,
          updatedAt: Date.now(),
        };
        await this.store.setLatchedError(latched);
        this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
        this.emitStatus('error', false, latched.summary);
        return {
          success: false,
          isConnected: false,
          code: 'auth_failed',
          error: latched.summary,
          state: this.store.getRedactedSummarySync(),
        };
      }

      this.emitStatus('disconnected', false);
      return {
        success: false,
        isConnected: false,
        code: 'connection_failed',
        error: classified.safeSummary,
        state: this.store.getRedactedSummarySync(),
      };
    } finally {
      if (this.connectAttemptSeq === attemptId) {
        this.isConnectingFlag = false;
      }
    }
  }

  async tryConnectActiveProfile(options: { scheduleRetry?: boolean } = {}): Promise<boolean> {
    await this.ensureReady();
    if (this.isConnectingFlag || this.isSwitchingFlag) {
      return this.isConnectedFlag;
    }

    const st = this.store.getStateSync();
    if (st.latchedError !== null) {
      return false;
    }

    const active = this.store.getActiveProfileSync();
    const validation = validateProfileConfig(active);
    if (!validation.ok) {
      const latched: LatchedConnectionError = {
        profileId: active.id,
        revision: st.activeRevision,
        code: 'invalid_config',
        summary: validation.error,
        updatedAt: Date.now(),
      };
      await this.store.setLatchedError(latched);
      this.setConnectedFlag(false);
      this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
      this.emitStatus('error', false, latched.summary);
      return false;
    }

    const perm = await this.checkOriginPermission(active.uri);
    if (!perm.allowed && perm.pattern) {
      const latched: LatchedConnectionError = {
        profileId: active.id,
        revision: st.activeRevision,
        code: 'permission_required',
        summary: `Host permission required for ${perm.pattern}. Open Settings to grant access.`,
        updatedAt: Date.now(),
      };
      await this.store.setLatchedError(latched);
      this.setConnectedFlag(false);
      this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
      this.emitStatus('error', false, latched.summary);
      return false;
    }

    const attemptId = ++this.connectAttemptSeq;
    this.isConnectingFlag = true;
    this.connectionAttemptCount += 1;
    const revisionAtStart = st.activeRevision;

    try {
      const tools = await this.connectWithTimeout({
        uri: validation.uri,
        type: active.transportType,
        headers: validation.headers,
        connectionKey: this.makeConnectionKey(active.id, revisionAtStart),
      });
      if (this.store.getStateSync().activeRevision !== revisionAtStart) {
        return false;
      }
      this.connectionAttemptCount = 0;
      this.setConnectedFlag(true);
      this.emitStatus('connected', true);
      await this.broadcast.tools(tools);
      return true;
    } catch (error) {
      if (this.store.getStateSync().activeRevision !== revisionAtStart) {
        return false;
      }
      const classified = classifyMcpError(error);
      this.onConnectFailed?.(active.transportType, classified.safeSummary, this.connectionAttemptCount);

      if (classified.isAuthError) {
        this.cancelScheduledRetry();
        const latched: LatchedConnectionError = {
          profileId: active.id,
          revision: revisionAtStart,
          code: 'auth_failed',
          statusCode: classified.statusCode,
          summary: classified.safeSummary,
          updatedAt: Date.now(),
        };
        await this.store.setLatchedError(latched);
        await this.client.disconnect().catch(() => {});
        if (this.store.getStateSync().activeRevision !== revisionAtStart) {
          return false;
        }
        this.setConnectedFlag(false);
        this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
        this.emitStatus('error', false, latched.summary);
        return false;
      }

      if (classified.isConnectionError) {
        this.setConnectedFlag(false);
        this.emitStatus('disconnected', false);
      }

      if (options.scheduleRetry && this.connectionAttemptCount < this.MAX_CONNECTION_ATTEMPTS) {
        const delayMs = Math.min(5000 * this.connectionAttemptCount, 15000);
        this.cancelScheduledRetry();
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.tryConnectActiveProfile({ scheduleRetry: true });
        }, delayMs);
      }
      return false;
    } finally {
      if (this.connectAttemptSeq === attemptId) {
        this.isConnectingFlag = false;
      }
    }
  }

  async switchProfile(targetId: string): Promise<ConnectionOperationResult> {
    await this.ensureReady();
    return this.withSwitchLock(async () => {
      if (this.inflightToolCalls > 0) {
        return {
          success: false,
          code: 'busy',
          error: 'Cannot switch server profile while a tool call is in progress.',
        };
      }

      const target = this.store.getProfileByIdSync(targetId);
      if (!target) {
        return {
          success: false,
          code: 'invalid_config',
          error: `Profile not found: ${targetId}`,
        };
      }

      const validation = validateProfileConfig(target);
      if (!validation.ok) {
        return {
          success: false,
          code: 'invalid_config',
          error: validation.error,
        };
      }

      let checkedUri = validation.uri;
      let latestTarget = target;
      let latestValidation = validation;

      while (true) {
        const perm = await this.checkOriginPermission(checkedUri);
        if (!perm.allowed && perm.pattern) {
          return {
            success: false,
            code: 'permission_required',
            error: `Host permission required for ${perm.pattern}. Open Settings to grant access.`,
            originPattern: perm.pattern,
          };
        }

        // Re-verify inflight tool calls and target profile synchronously after permission await
        if (this.inflightToolCalls > 0) {
          return {
            success: false,
            code: 'busy',
            error: 'Cannot switch server profile while a tool call is in progress.',
          };
        }
        const refreshedTarget = this.store.getProfileByIdSync(targetId);
        if (!refreshedTarget) {
          return {
            success: false,
            code: 'invalid_config',
            error: `Profile not found: ${targetId}`,
          };
        }
        const refreshedValidation = validateProfileConfig(refreshedTarget);
        if (!refreshedValidation.ok) {
          return {
            success: false,
            code: 'invalid_config',
            error: refreshedValidation.error,
          };
        }
        latestTarget = refreshedTarget;
        latestValidation = refreshedValidation;
        if (refreshedValidation.uri === checkedUri) {
          break;
        }
        checkedUri = refreshedValidation.uri;
      }

      this.isSwitchingFlag = true;
      this.cancelScheduledRetry();
      try {
        const nextState = await this.store.setActiveProfile(latestTarget.id);
        this.emitProfilesAndConfig();

        await this.client.disconnect().catch(() => {});
        this.setConnectedFlag(false);
        await this.broadcast.tools([]);
        this.emitStatus('connecting', false);

        return await this.attemptConnectActiveProfile(latestTarget, nextState.activeRevision, latestValidation.headers);
      } finally {
        this.isSwitchingFlag = false;
      }
    });
  }

  async createProfile(input: ProfileInput): Promise<ConnectionOperationResult> {
    await this.ensureReady();
    const validation = validateProfileConfig(input);
    if (!validation.ok) {
      return { success: false, code: 'invalid_config', error: validation.error };
    }
    const { profile, state } = await this.store.createProfile({ ...input, uri: validation.uri });
    this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
    return { success: true, profile, state };
  }

  async updateProfile(
    id: string,
    patch: Partial<ProfileInput>,
    options: { reconnect?: boolean } = {},
  ): Promise<ConnectionOperationResult> {
    await this.ensureReady();
    return this.withSwitchLock(async () => {
      const existing = this.store.getProfileByIdSync(id);
      if (!existing) {
        return { success: false, code: 'invalid_config', error: `Profile not found: ${id}` };
      }

      const merged: ProfileInput = {
        name: patch.name ?? existing.name,
        transportType: patch.transportType ?? existing.transportType,
        uri: patch.uri ?? existing.uri,
        bearerToken: patch.bearerToken !== undefined ? patch.bearerToken : existing.bearerToken,
        headers: patch.headers !== undefined ? patch.headers : existing.headers,
      };
      const validation = validateProfileConfig(merged);
      if (!validation.ok) {
        return { success: false, code: 'invalid_config', error: validation.error };
      }

      const currentState = this.store.getStateSync();
      const isActive = currentState.activeProfileId === id;
      const connChanged = haveConnectionFieldsChanged(existing, { ...merged, uri: validation.uri });

      if (!isActive || !connChanged) {
        const { profile, state } = await this.store.updateProfile(id, { ...patch, uri: validation.uri });
        this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
        return { success: true, profile, state };
      }

      if (this.inflightToolCalls > 0) {
        return {
          success: false,
          code: 'busy',
          error: 'Cannot modify the active server profile while a tool call is in progress.',
        };
      }

      const reconnect = options.reconnect !== false;

      if (!reconnect) {
        this.isSwitchingFlag = true;
        this.cancelScheduledRetry();
        try {
          const nextRevision = this.store.getStateSync().activeRevision + 1;
          const latched: LatchedConnectionError = {
            profileId: id,
            revision: nextRevision,
            code: 'config_changed',
            summary: 'Configuration changed. Click Reconnect to apply the updated settings.',
            updatedAt: Date.now(),
          };
          const { profile, state } = await this.store.updateProfile(
            id,
            { ...patch, uri: validation.uri },
            { bumpRevision: true, latchedError: latched },
          );
          await this.client.disconnect().catch(() => {});
          this.setConnectedFlag(false);
          await this.broadcast.tools([]);
          this.emitProfilesAndConfig();
          this.emitStatus('error', false, latched.summary);
          return { success: true, isConnected: false, profile, state };
        } finally {
          this.isSwitchingFlag = false;
        }
      }

      const perm = await this.checkOriginPermission(validation.uri);
      if (!perm.allowed && perm.pattern) {
        return {
          success: false,
          code: 'permission_required',
          error: `Host permission required for ${perm.pattern}.`,
          originPattern: perm.pattern,
        };
      }

      // Re-verify existence, active identity, and inflight tool calls synchronously after permission await
      if (this.inflightToolCalls > 0) {
        return {
          success: false,
          code: 'busy',
          error: 'Cannot modify the active server profile while a tool call is in progress.',
        };
      }
      const refreshedExisting = this.store.getProfileByIdSync(id);
      const refreshedState = this.store.getStateSync();
      if (!refreshedExisting || refreshedState.activeProfileId !== id) {
        return {
          success: false,
          code: 'invalid_config',
          error: 'Active server profile changed during update. Please retry.',
        };
      }
      const refreshedMerged: ProfileInput = {
        name: patch.name ?? refreshedExisting.name,
        transportType: patch.transportType ?? refreshedExisting.transportType,
        uri: patch.uri ?? refreshedExisting.uri,
        bearerToken: patch.bearerToken !== undefined ? patch.bearerToken : refreshedExisting.bearerToken,
        headers: patch.headers !== undefined ? patch.headers : refreshedExisting.headers,
      };
      const refreshedValidation = validateProfileConfig(refreshedMerged);
      if (!refreshedValidation.ok || refreshedValidation.uri !== validation.uri) {
        return {
          success: false,
          code: 'invalid_config',
          error: refreshedValidation.ok ? 'Server URL changed during update. Please retry.' : refreshedValidation.error,
        };
      }

      this.isSwitchingFlag = true;
      this.cancelScheduledRetry();
      try {
        const { profile, state } = await this.store.updateProfile(
          id,
          { ...patch, uri: refreshedValidation.uri },
          { bumpRevision: true, latchedError: null },
        );
        this.emitProfilesAndConfig();
        await this.client.disconnect().catch(() => {});
        this.setConnectedFlag(false);
        await this.broadcast.tools([]);
        this.emitStatus('connecting', false);

        const connResult = await this.attemptConnectActiveProfile(profile, state.activeRevision, refreshedValidation.headers);
        return {
          ...connResult,
          profile,
          state: this.store.getStateSync(),
        };
      } finally {
        this.isSwitchingFlag = false;
      }
    });
  }

  async deleteProfile(id: string): Promise<ConnectionOperationResult> {
    await this.ensureReady();
    return this.withSwitchLock(async () => {
      const st = this.store.getStateSync();
      if (st.profiles.length <= 1) {
        return {
          success: false,
          code: 'invalid_config',
          error: 'Cannot delete the last remaining server profile.',
        };
      }
      if (!st.profiles.some(p => p.id === id)) {
        return {
          success: false,
          code: 'invalid_config',
          error: `Profile not found: ${id}`,
        };
      }

      if (st.activeProfileId !== id) {
        const { state } = await this.store.deleteProfile(id);
        this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
        return { success: true, state };
      }
      if (this.inflightToolCalls > 0) {
        return {
          success: false,
          code: 'busy',
          error: 'Cannot delete the active server profile while a tool call is in progress.',
        };
      }

      this.isSwitchingFlag = true;
      this.cancelScheduledRetry();
      try {
        await this.client.disconnect().catch(() => {});
        this.setConnectedFlag(false);
        await this.broadcast.tools([]);

        const { state } = await this.store.deleteProfile(id);
        this.emitProfilesAndConfig();

        const nextActive = this.store.getActiveProfileSync();
        const validation = validateProfileConfig(nextActive);
        if (!validation.ok) {
          const latched: LatchedConnectionError = {
            profileId: nextActive.id,
            revision: state.activeRevision,
            code: 'invalid_config',
            summary: validation.error,
            updatedAt: Date.now(),
          };
          await this.store.setLatchedError(latched);
          this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
          this.emitStatus('error', false, latched.summary);
          return { success: true, isConnected: false, state: this.store.getStateSync() };
        }

        const perm = await this.checkOriginPermission(validation.uri);
        if (!perm.allowed && perm.pattern) {
          const latched: LatchedConnectionError = {
            profileId: nextActive.id,
            revision: state.activeRevision,
            code: 'permission_required',
            summary: `Host permission required for ${perm.pattern}. Open Settings to grant access.`,
            updatedAt: Date.now(),
          };
          await this.store.setLatchedError(latched);
          this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
          this.emitStatus('error', false, latched.summary);
          return { success: true, isConnected: false, state: this.store.getStateSync() };
        }

        this.emitStatus('connecting', false);
        const connRes = await this.attemptConnectActiveProfile(nextActive, state.activeRevision, validation.headers);
        return {
          success: true,
          isConnected: connRes.isConnected,
          error: connRes.error,
          state: this.store.getStateSync(),
        };
      } finally {
        this.isSwitchingFlag = false;
      }
    });
  }

  async forceReconnect(): Promise<{ isConnected: boolean; message?: string; error?: string; code?: string }> {
    await this.ensureReady();
    return this.withSwitchLock(async () => {
      if (this.inflightToolCalls > 0) {
        return {
          isConnected: this.isConnectedFlag,
          code: 'busy',
          error: 'Cannot reconnect while a tool call is in progress.',
        };
      }

      const active = this.store.getActiveProfileSync();
      const st = this.store.getStateSync();
      const validation = validateProfileConfig(active);
      if (!validation.ok) {
        const latched: LatchedConnectionError = {
          profileId: active.id,
          revision: st.activeRevision,
          code: 'invalid_config',
          summary: validation.error,
          updatedAt: Date.now(),
        };
        await this.store.setLatchedError(latched);
        this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
        this.emitStatus('error', false, latched.summary);
        return { isConnected: false, code: 'invalid_config', error: latched.summary };
      }

      const perm = await this.checkOriginPermission(validation.uri);
      if (!perm.allowed && perm.pattern) {
        const latched: LatchedConnectionError = {
          profileId: active.id,
          revision: st.activeRevision,
          code: 'permission_required',
          summary: `Host permission required for ${perm.pattern}. Open Settings to grant access.`,
          updatedAt: Date.now(),
        };
        await this.store.setLatchedError(latched);
        this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
        this.emitStatus('error', false, latched.summary);
        return { isConnected: false, code: 'permission_required', error: latched.summary };
      }

      if (this.inflightToolCalls > 0) {
        return {
          isConnected: this.isConnectedFlag,
          code: 'busy',
          error: 'Cannot reconnect while a tool call is in progress.',
        };
      }
      const latestActive = this.store.getActiveProfileSync();
      const latestSt = this.store.getStateSync();
      const latestValidation = validateProfileConfig(latestActive);
      if (!latestValidation.ok || latestActive.id !== active.id || latestValidation.uri !== validation.uri) {
        return {
          isConnected: this.isConnectedFlag,
          code: 'config_changed',
          error: 'Active server profile changed during reconnect. Please retry.',
        };
      }

      this.isSwitchingFlag = true;
      this.cancelScheduledRetry();
      try {
        await this.store.setLatchedError(null);
        this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
        this.emitStatus('connecting', false);
        await this.client.disconnect().catch(() => {});
        this.setConnectedFlag(false);

        const res = await this.attemptConnectActiveProfile(latestActive, latestSt.activeRevision, latestValidation.headers);
        return {
          isConnected: Boolean(res.isConnected),
          message: res.isConnected ? 'Reconnection completed' : undefined,
          error: res.error,
          code: res.code,
        };
      } finally {
        this.isSwitchingFlag = false;
      }
    });
  }

  async callRemoteTool(params: {
    toolName: string;
    args: Record<string, unknown>;
    adapterName?: string;
    expectedProfileId?: string;
    expectedRevision?: number;
  }): Promise<any> {
    await this.ensureReady();

    const assertCanStart = () => {
      const st = this.store.getStateSync();
      if (this.isSwitchingFlag) {
        const err = new Error('MCP server profile switch is in progress. Retry after reconnection.') as Error & { code?: string };
        err.code = 'BUSY';
        throw err;
      }
      if (st.latchedError !== null) {
        const err = new Error(st.latchedError.summary) as Error & { code?: string };
        err.code = 'STALE_CONNECTION';
        throw err;
      }
      if (params.expectedProfileId !== undefined && params.expectedProfileId !== st.activeProfileId) {
        const err = new Error('Active MCP server profile has changed. Refresh and retry.') as Error & { code?: string };
        err.code = 'STALE_CONNECTION';
        throw err;
      }
      if (params.expectedRevision !== undefined && params.expectedRevision !== st.activeRevision) {
        const err = new Error('MCP server configuration has changed. Refresh and retry.') as Error & { code?: string };
        err.code = 'STALE_CONNECTION';
        throw err;
      }
      const active = this.store.getActiveProfileSync();
      const validation = validateProfileConfig(active);
      if (!validation.ok) {
        const err = new Error(validation.error) as Error & { code?: string };
        err.code = 'INVALID_CONFIG';
        throw err;
      }
      return { st, active, validation };
    };

    let current = assertCanStart();

    // Gate fallback auto-connect behind host permission check before entering inflight critical section.
    if (!this.isConnectedFlag || !this.client.isConnected()) {
      const perm = await this.checkOriginPermission(current.validation.uri);
      if (!perm.allowed && perm.pattern) {
        const latest = this.store.getStateSync();
        const summary = `Host permission required for ${perm.pattern}. Open Settings to grant access.`;
        if (
          latest.latchedError === null &&
          latest.activeProfileId === current.active.id &&
          latest.activeRevision === current.st.activeRevision
        ) {
          const latched: LatchedConnectionError = {
            profileId: current.active.id,
            revision: current.st.activeRevision,
            code: 'permission_required',
            summary,
            updatedAt: Date.now(),
          };
          await this.store.setLatchedError(latched);
          this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
          this.emitStatus('error', false, latched.summary);
        }
        const err = new Error(summary) as Error & { code?: string };
        err.code = 'PERMISSION_REQUIRED';
        throw err;
      }
      // Re-run synchronous critical section checks after permission await
      const rechecked = assertCanStart();
      if (rechecked.validation.uri !== current.validation.uri) {
        const err = new Error('MCP server configuration has changed. Refresh and retry.') as Error & { code?: string };
        err.code = 'STALE_CONNECTION';
        throw err;
      }
      current = rechecked;
    }

    const { st, active, validation } = current;
    this.inflightToolCalls += 1;
    const revisionAtStart = st.activeRevision;
    try {
      return await this.client.callTool({
        uri: validation.uri,
        type: active.transportType,
        headers: validation.headers,
        connectionKey: this.makeConnectionKey(active.id, revisionAtStart),
        toolName: params.toolName,
        args: params.args,
        adapterName: params.adapterName,
      });
    } catch (error) {
      const classified = classifyMcpError(error);
      if (classified.isAuthError) {
        this.cancelScheduledRetry();
        const latched: LatchedConnectionError = {
          profileId: active.id,
          revision: revisionAtStart,
          code: 'auth_failed',
          statusCode: classified.statusCode,
          summary: classified.safeSummary,
          updatedAt: Date.now(),
        };
        await this.store.setLatchedError(latched);
        await this.client.disconnect().catch(() => {});
        this.setConnectedFlag(false);
        this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
        this.emitStatus('error', false, latched.summary);
        const safeErr = new Error(classified.safeSummary) as Error & { code?: string; statusCode?: number };
        safeErr.code = 'AUTH_FAILED';
        safeErr.statusCode = classified.statusCode;
        throw safeErr;
      }
      throw error;
    } finally {
      this.inflightToolCalls = Math.max(0, this.inflightToolCalls - 1);
    }
  }

  async getActiveTools(forceRefresh = false): Promise<any[]> {
    await this.ensureReady();
    const st = this.store.getStateSync();
    if (st.latchedError !== null || this.isSwitchingFlag) {
      return [];
    }
    const active = this.store.getActiveProfileSync();
    const validation = validateProfileConfig(active);
    if (!validation.ok) return [];
    const perm = await this.checkOriginPermission(validation.uri);
    if (!perm.allowed) return [];

    const latest = this.store.getStateSync();
    if (
      latest.latchedError !== null ||
      this.isSwitchingFlag ||
      latest.activeProfileId !== st.activeProfileId ||
      latest.activeRevision !== st.activeRevision
    ) {
      return [];
    }

    return await this.client.getPrimitives({
      uri: validation.uri,
      type: active.transportType,
      headers: validation.headers,
      connectionKey: this.makeConnectionKey(active.id, latest.activeRevision),
      forceRefresh,
    });
  }

  async checkHealth(): Promise<boolean> {
    await this.ensureReady();
    const st = this.store.getStateSync();
    if (st.latchedError !== null) {
      return false;
    }
    this.healthCheckInFlight ??= this.client
      .isHealthy()
      .then(ok => {
        this.lastHealthCheckAt = Date.now();
        if (ok !== this.isConnectedFlag && this.store.getStateSync().latchedError === null) {
          this.setConnectedFlag(ok);
          this.emitStatus(ok ? 'connected' : 'disconnected', ok);
          if (!ok && !this.isConnectingFlag && !this.isSwitchingFlag) {
            this.connectionAttemptCount = 0;
            void this.tryConnectActiveProfile({ scheduleRetry: true });
          }
        }
        return ok;
      })
      .finally(() => {
        this.healthCheckInFlight = null;
      });
    return this.healthCheckInFlight;
  }

  async getFreshConnectionStatus(maxAgeMs = 10000, waitMs = 4000): Promise<boolean> {
    await this.ensureReady();
    const st = this.store.getStateSync();
    if (st.latchedError !== null) return false;
    if (this.isConnectingFlag || this.isSwitchingFlag || Date.now() - this.lastHealthCheckAt < maxAgeMs) {
      return this.isConnectedFlag;
    }
    const wait = new Promise<boolean>(resolve => setTimeout(() => resolve(this.isConnectedFlag), waitMs));
    return Promise.race([this.checkHealth(), wait]);
  }

  async runPeriodicCheck(): Promise<void> {
    await this.ensureReady();
    if (this.isConnectingFlag || this.isSwitchingFlag) return;

    const st = this.store.getStateSync();
    if (st.latchedError !== null) {
      return;
    }

    const wasConnected = this.isConnectedFlag;
    const healthy = await this.checkHealth();

    if (this.store.getStateSync().latchedError !== null) return;

    if (healthy && !wasConnected) {
      try {
        const tools = await this.getActiveTools(true);
        await this.broadcast.tools(tools);
      } catch {
        // Non-fatal
      }
    } else if (wasConnected === healthy) {
      this.emitStatus(healthy ? 'connected' : 'disconnected', healthy);
    }

    if (!healthy && !this.isConnectingFlag && !this.isSwitchingFlag) {
      this.connectionAttemptCount = 0;
      this.client.resetForRecovery?.();
      await this.tryConnectActiveProfile({ scheduleRetry: false });
    }
  }

  async handlePermissionsAdded(): Promise<void> {
    await this.ensureReady();
    let shouldReconnect = false;
    await this.withSwitchLock(async () => {
      const st = this.store.getStateSync();
      const latched = st.latchedError;
      if (
        !latched ||
        latched.code !== 'permission_required' ||
        latched.profileId !== st.activeProfileId ||
        latched.revision !== st.activeRevision
      ) {
        return;
      }
      const active = this.store.getActiveProfileSync();
      if (isLoopbackUrl(active.uri)) return;
      const perm = await this.checkOriginPermission(active.uri);
      if (!perm.allowed) return;

      const latest = this.store.getStateSync();
      if (
        !latest.latchedError ||
        latest.latchedError.code !== 'permission_required' ||
        latest.activeProfileId !== st.activeProfileId ||
        latest.activeRevision !== st.activeRevision
      ) {
        return;
      }

      await this.store.setLatchedError(null);
      this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
      shouldReconnect = true;
    });
    if (shouldReconnect) {
      await this.tryConnectActiveProfile({ scheduleRetry: false });
    }
  }

  async handlePermissionsRemoved(): Promise<void> {
    await this.ensureReady();
    await this.withSwitchLock(async () => {
      const stBefore = this.store.getStateSync();
      const activeBefore = this.store.getActiveProfileSync();
      if (isLoopbackUrl(activeBefore.uri)) return;
      const perm = await this.checkOriginPermission(activeBefore.uri);
      if (perm.allowed || !perm.pattern) return;

      const stAfterPerm = this.store.getStateSync();
      if (stAfterPerm.activeProfileId !== stBefore.activeProfileId || stAfterPerm.activeRevision !== stBefore.activeRevision) {
        return;
      }

      this.cancelScheduledRetry();
      await this.client.disconnect().catch(() => {});
      this.setConnectedFlag(false);
      await this.broadcast.tools([]);

      const latest = this.store.getStateSync();
      if (latest.activeProfileId !== stBefore.activeProfileId || latest.activeRevision !== stBefore.activeRevision) {
        return;
      }
      if (latest.latchedError && (latest.latchedError.code === 'config_changed' || latest.latchedError.code === 'auth_failed')) {
        this.emitStatus('error', false, latest.latchedError.summary);
        return;
      }

      const latched: LatchedConnectionError = {
        profileId: activeBefore.id,
        revision: latest.activeRevision,
        code: 'permission_required',
        summary: `Host permission required for ${perm.pattern}. Open Settings to grant access.`,
        updatedAt: Date.now(),
      };
      await this.store.setLatchedError(latched);
      this.broadcast.profilesUpdated(this.store.getRedactedSummarySync());
      this.emitStatus('error', false, latched.summary);
    });
  }

  handleUnexpectedDrop(_detail?: string): void {
    if (this.isSwitchingFlag || this.inflightToolCalls > 0) return;
    const st = this.store.getStateSync();
    if (st.latchedError !== null) return;
    if (!this.isConnectedFlag) return;
    this.setConnectedFlag(false);
    this.emitStatus('disconnected', false);
    if (!this.isConnectingFlag) {
      this.connectionAttemptCount = 0;
      void this.tryConnectActiveProfile({ scheduleRetry: true });
    }
  }
}

export { sanitizeErrorSummary };
