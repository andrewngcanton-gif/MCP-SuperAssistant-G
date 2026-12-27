// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import {
  DEFAULT_MCP_URLS,
  redactProfile,
  sanitizeHeadersList,
  type LatchedConnectionError,
  type McpProfilesFullState,
  type McpProfilesStorageV2,
  type McpProfilesSummary,
  type McpServerProfile,
  type McpTransportType,
  type ProfileInput,
} from '@extension/shared';

export const MCP_PROFILES_STORAGE_KEY = 'mcpProfilesV2';
export const LEGACY_SERVER_URL_KEY = 'mcpServerUrl';
export const LEGACY_CONNECTION_TYPE_KEY = 'mcpConnectionType';

export interface StorageAreaLike {
  get(keys: string | string[]): Promise<Record<string, any>>;
  set(items: Record<string, any>): Promise<void>;
  remove?(keys: string | string[]): Promise<void>;
}

const IDB_NAME = 'mcp-superassistant-profiles-secure';
const IDB_STORE = 'kv';

/**
 * Extension-origin IndexedDB storage area.
 * Service Worker and Options share the chrome-extension:// origin, while
 * content scripts run in host-page origins and cannot access this store.
 */
export function createIndexedDbProfileStorage(): StorageAreaLike {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const openDb = (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(IDB_STORE)) {
            db.createObjectStore(IDB_STORE);
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onclose = () => { dbPromise = null; };
          db.onversionchange = () => { db.close(); dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          reject(req.error ?? new Error('Failed to open profile IndexedDB'));
        };
      });
    }
    return dbPromise;
  };

  return {
    async get(keys: string | string[]): Promise<Record<string, any>> {
      const db = await openDb();
      const list = Array.isArray(keys) ? keys : [keys];
      return await new Promise<Record<string, any>>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const out: Record<string, any> = {};
        let pending = list.length;
        if (pending === 0) {
          resolve(out);
          return;
        }
        for (const k of list) {
          const req = store.get(k);
          req.onsuccess = () => {
            if (req.result !== undefined) out[k] = req.result;
            pending -= 1;
            if (pending === 0) resolve(out);
          };
          req.onerror = () => reject(req.error ?? new Error(`IndexedDB get failed for ${k}`));
        }
      });
    },
    async set(items: Record<string, any>): Promise<void> {
      const db = await openDb();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        for (const [k, v] of Object.entries(items)) {
          store.put(v, k);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB set failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB set aborted'));
      });
    },
    async remove(keys: string | string[]): Promise<void> {
      const db = await openDb();
      const list = Array.isArray(keys) ? keys : [keys];
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        for (const k of list) {
          store.delete(k);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB remove failed'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB remove aborted'));
      });
    },
  };
}

function getDefaultPrimaryStorage(): StorageAreaLike {
  if (typeof indexedDB !== 'undefined') {
    return createIndexedDbProfileStorage();
  }
  return chrome.storage.local;
}

function cloneState(state: McpProfilesStorageV2): McpProfilesFullState {
  return {
    schemaVersion: 2,
    activeProfileId: state.activeProfileId,
    activeRevision: state.activeRevision,
    profiles: state.profiles.map(p => ({
      ...p,
      headers: p.headers ? p.headers.map(h => ({ ...h })) : undefined,
    })),
    latchedError: state.latchedError ? { ...state.latchedError } : null,
  };
}

function isValidTransportType(v: unknown): v is McpTransportType {
  return v === 'sse' || v === 'streamable-http' || v === 'websocket';
}

function generateProfileId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `profile-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export class McpProfileStore {
  private primaryStorage: StorageAreaLike;
  private legacyStorage: StorageAreaLike;
  private state: McpProfilesStorageV2 | null = null;
  private readyPromise: Promise<McpProfilesFullState> | null = null;

  constructor(primaryStorage?: StorageAreaLike, legacyStorage?: StorageAreaLike) {
    if (primaryStorage) {
      this.primaryStorage = primaryStorage;
      this.legacyStorage = legacyStorage ?? primaryStorage;
    } else {
      this.primaryStorage = getDefaultPrimaryStorage();
      this.legacyStorage = legacyStorage ?? chrome.storage.local;
    }
  }

  async ensureReady(): Promise<McpProfilesFullState> {
    if (this.state) {
      return cloneState(this.state);
    }
    if (!this.readyPromise) {
      this.readyPromise = this.loadOrMigrate().finally(() => {
        this.readyPromise = null;
      });
    }
    return this.readyPromise;
  }

  private async loadOrMigrate(): Promise<McpProfilesFullState> {
    const primaryRaw = await this.primaryStorage.get([MCP_PROFILES_STORAGE_KEY]);
    const separateLegacy = this.legacyStorage !== this.primaryStorage;
    const legacyRaw = separateLegacy
      ? await this.legacyStorage.get([MCP_PROFILES_STORAGE_KEY, LEGACY_SERVER_URL_KEY, LEGACY_CONNECTION_TYPE_KEY])
      : await this.primaryStorage.get([LEGACY_SERVER_URL_KEY, LEGACY_CONNECTION_TYPE_KEY]);

    const primaryExisting = primaryRaw[MCP_PROFILES_STORAGE_KEY] as McpProfilesStorageV2 | undefined;
    const legacyV2Existing = separateLegacy
      ? (legacyRaw[MCP_PROFILES_STORAGE_KEY] as McpProfilesStorageV2 | undefined)
      : undefined;
    const existing = primaryExisting ?? legacyV2Existing;
    const migratedFromLegacyV2 = !primaryExisting && Boolean(legacyV2Existing);

    if (
      existing &&
      existing.schemaVersion === 2 &&
      Array.isArray(existing.profiles) &&
      existing.profiles.length > 0
    ) {
      const activeExists = existing.profiles.some(p => p.id === existing.activeProfileId);
      const activeProfileId = activeExists ? existing.activeProfileId : existing.profiles[0].id;
      const activeRevision =
        typeof existing.activeRevision === 'number' && Number.isInteger(existing.activeRevision) && existing.activeRevision >= 1
          ? existing.activeRevision
          : 1;

      this.state = {
        schemaVersion: 2,
        activeProfileId,
        activeRevision,
        profiles: existing.profiles.map(p => ({
          id: p.id,
          name: p.name || 'MCP Server',
          transportType: isValidTransportType(p.transportType) ? p.transportType : 'sse',
          uri: typeof p.uri === 'string' && p.uri ? p.uri : DEFAULT_MCP_URLS.sse,
          ...(typeof p.bearerToken === 'string' && p.bearerToken ? { bearerToken: p.bearerToken } : {}),
          ...(Array.isArray(p.headers) && p.headers.length > 0 ? { headers: sanitizeHeadersList(p.headers) } : {}),
          createdAt: typeof p.createdAt === 'number' ? p.createdAt : Date.now(),
          updatedAt: typeof p.updatedAt === 'number' ? p.updatedAt : Date.now(),
        })),
        latchedError: existing.latchedError ? { ...existing.latchedError } : null,
      };
      if (migratedFromLegacyV2) {
        await this.persist(true);
        await this.legacyStorage.remove?.(MCP_PROFILES_STORAGE_KEY).catch(() => {});
      } else if (separateLegacy && legacyV2Existing) {
        await this.legacyStorage.remove?.(MCP_PROFILES_STORAGE_KEY).catch(() => {});
      }
      // Do NOT increment activeRevision on normal load / SW cold start.
      return cloneState(this.state);
    }

    // V1 -> V2 idempotent migration
    const legacyType: McpTransportType = isValidTransportType(legacyRaw[LEGACY_CONNECTION_TYPE_KEY])
      ? legacyRaw[LEGACY_CONNECTION_TYPE_KEY]
      : 'sse';
    const legacyUrl =
      typeof legacyRaw[LEGACY_SERVER_URL_KEY] === 'string' && legacyRaw[LEGACY_SERVER_URL_KEY].trim()
        ? legacyRaw[LEGACY_SERVER_URL_KEY].trim()
        : DEFAULT_MCP_URLS[legacyType];

    const now = Date.now();
    const defaultProfile: McpServerProfile = {
      id: 'default',
      name: 'Default',
      transportType: legacyType,
      uri: legacyUrl,
      createdAt: now,
      updatedAt: now,
    };

    this.state = {
      schemaVersion: 2,
      activeProfileId: 'default',
      activeRevision: 1,
      profiles: [defaultProfile],
      latchedError: null,
    };

    await this.persist(true);
    return cloneState(this.state);
  }

  private async persist(mirrorLegacy: boolean): Promise<void> {
    if (!this.state) return;
    await this.primaryStorage.set({
      [MCP_PROFILES_STORAGE_KEY]: cloneState(this.state),
    });
    if (mirrorLegacy) {
      const active = this.getActiveProfileSync();
      // One-way read-only mirror of non-secret fields ONLY (never tokens or headers).
      await this.legacyStorage.set({
        [LEGACY_SERVER_URL_KEY]: active.uri,
        [LEGACY_CONNECTION_TYPE_KEY]: active.transportType,
      });
    }
  }

  private assertLoaded(): McpProfilesStorageV2 {
    if (!this.state) {
      throw new Error('ProfileStore not initialized. Call ensureReady() first.');
    }
    return this.state;
  }

  getStateSync(): McpProfilesFullState {
    return cloneState(this.assertLoaded());
  }

  getActiveProfileSync(): McpServerProfile {
    const st = this.assertLoaded();
    const found = st.profiles.find(p => p.id === st.activeProfileId) ?? st.profiles[0];
    return {
      ...found,
      headers: found.headers ? found.headers.map(h => ({ ...h })) : undefined,
    };
  }

  getProfileByIdSync(id: string): McpServerProfile | undefined {
    const st = this.assertLoaded();
    const found = st.profiles.find(p => p.id === id);
    if (!found) return undefined;
    return {
      ...found,
      headers: found.headers ? found.headers.map(h => ({ ...h })) : undefined,
    };
  }

  getRedactedSummarySync(): McpProfilesSummary {
    const st = this.assertLoaded();
    return {
      activeProfileId: st.activeProfileId,
      activeRevision: st.activeRevision,
      profiles: st.profiles.map(redactProfile),
      latchedError: st.latchedError ? { ...st.latchedError } : null,
    };
  }

  async setLatchedError(latchedError: LatchedConnectionError | null): Promise<McpProfilesFullState> {
    const st = this.assertLoaded();
    st.latchedError = latchedError ? { ...latchedError } : null;
    await this.persist(false);
    return cloneState(st);
  }

  async createProfile(input: ProfileInput): Promise<{ profile: McpServerProfile; state: McpProfilesFullState }> {
    const st = this.assertLoaded();
    const now = Date.now();
    const headers = input.transportType === 'websocket' ? undefined : sanitizeHeadersList(input.headers);
    const bearerToken =
      input.transportType === 'websocket' ? undefined : (input.bearerToken?.trim() || undefined);
    const profile: McpServerProfile = {
      id: generateProfileId(),
      name: input.name.trim() || 'MCP Server',
      transportType: input.transportType,
      uri: input.uri.trim(),
      ...(bearerToken ? { bearerToken } : {}),
      ...(headers && headers.length > 0 ? { headers } : {}),
      createdAt: now,
      updatedAt: now,
    };
    st.profiles.push(profile);
    // Creating an inactive profile does NOT bump activeRevision.
    await this.persist(false);
    return { profile: { ...profile }, state: cloneState(st) };
  }

  async updateProfile(
    id: string,
    patch: Partial<ProfileInput>,
    options: { bumpRevision?: boolean; latchedError?: LatchedConnectionError | null | undefined } = {},
  ): Promise<{ profile: McpServerProfile; state: McpProfilesFullState }> {
    const st = this.assertLoaded();
    const idx = st.profiles.findIndex(p => p.id === id);
    if (idx === -1) {
      throw new Error(`Profile not found: ${id}`);
    }
    const prev = st.profiles[idx];
    const nextTransport = patch.transportType ?? prev.transportType;
    const nextHeaders =
      nextTransport === 'websocket'
        ? undefined
        : patch.headers !== undefined
          ? sanitizeHeadersList(patch.headers)
          : prev.headers;
    const nextBearer =
      nextTransport === 'websocket'
        ? undefined
        : patch.bearerToken !== undefined
          ? (patch.bearerToken.trim() || undefined)
          : prev.bearerToken;

    const updated: McpServerProfile = {
      ...prev,
      name: patch.name !== undefined ? (patch.name.trim() || prev.name) : prev.name,
      transportType: nextTransport,
      uri: patch.uri !== undefined ? patch.uri.trim() : prev.uri,
      bearerToken: nextBearer,
      headers: nextHeaders && nextHeaders.length > 0 ? nextHeaders : undefined,
      updatedAt: Date.now(),
    };
    if (!updated.bearerToken) delete updated.bearerToken;
    if (!updated.headers) delete updated.headers;

    st.profiles[idx] = updated;

    const isActive = st.activeProfileId === id;
    if (options.bumpRevision) {
      st.activeRevision += 1;
    }
    if (options.latchedError !== undefined) {
      st.latchedError = options.latchedError ? { ...options.latchedError } : null;
    }

    await this.persist(isActive);
    return { profile: { ...updated }, state: cloneState(st) };
  }

  async setActiveProfile(targetId: string): Promise<McpProfilesFullState> {
    const st = this.assertLoaded();
    if (!st.profiles.some(p => p.id === targetId)) {
      throw new Error(`Profile not found: ${targetId}`);
    }
    st.activeProfileId = targetId;
    st.activeRevision += 1;
    st.latchedError = null;
    await this.persist(true);
    return cloneState(st);
  }

  async deleteProfile(id: string): Promise<{ wasActive: boolean; state: McpProfilesFullState }> {
    const st = this.assertLoaded();
    if (st.profiles.length <= 1) {
      throw new Error('Cannot delete the last remaining server profile.');
    }
    const idx = st.profiles.findIndex(p => p.id === id);
    if (idx === -1) {
      throw new Error(`Profile not found: ${id}`);
    }
    const wasActive = st.activeProfileId === id;
    st.profiles.splice(idx, 1);
    if (wasActive) {
      st.activeProfileId = st.profiles[0].id;
      st.activeRevision += 1;
      st.latchedError = null;
    }
    await this.persist(wasActive);
    return { wasActive, state: cloneState(st) };
  }
}
