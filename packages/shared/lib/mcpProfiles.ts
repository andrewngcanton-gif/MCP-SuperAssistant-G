// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

export type McpTransportType = 'sse' | 'streamable-http' | 'websocket';

export interface HttpHeaderEntry {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
}

export interface McpServerProfile {
  id: string;
  name: string;
  transportType: McpTransportType;
  uri: string;
  bearerToken?: string;
  headers?: HttpHeaderEntry[];
  createdAt: number;
  updatedAt: number;
}

export type LatchedErrorCode =
  | 'auth_failed'
  | 'permission_required'
  | 'invalid_config'
  | 'config_changed';

export interface LatchedConnectionError {
  profileId: string;
  revision: number;
  code: LatchedErrorCode;
  statusCode?: number;
  summary: string;
  updatedAt: number;
}

export interface McpProfilesStorageV2 {
  schemaVersion: 2;
  activeProfileId: string;
  activeRevision: number;
  profiles: McpServerProfile[];
  latchedError?: LatchedConnectionError | null;
}

/** Safe redacted view sent to Content Script / logs. */
export interface RedactedMcpServerProfile {
  id: string;
  name: string;
  transportType: McpTransportType;
  uri: string;
  hasBearerToken: boolean;
  customHeaderCount: number;
  hasAuth: boolean;
  updatedAt: number;
}

export interface McpProfilesSummary {
  activeProfileId: string;
  activeRevision: number;
  profiles: RedactedMcpServerProfile[];
  latchedError: LatchedConnectionError | null;
}

export interface McpProfilesFullState {
  schemaVersion: 2;
  activeProfileId: string;
  activeRevision: number;
  profiles: McpServerProfile[];
  latchedError: LatchedConnectionError | null;
}

export interface ProfileInput {
  name: string;
  transportType: McpTransportType;
  uri: string;
  bearerToken?: string;
  headers?: HttpHeaderEntry[];
}

export const DEFAULT_MCP_URLS: Record<McpTransportType, string> = {
  sse: 'http://localhost:3006/sse',
  'streamable-http': 'http://localhost:3006',
  websocket: 'ws://localhost:3006/message',
};

/**
 * Browser-forbidden request headers and MCP SDK reserved headers
 * (all lowercase for case-insensitive matching).
 */
const FORBIDDEN_OR_RESERVED_HEADERS = new Set<string>([
  // Browser-forbidden headers
  'host',
  'content-length',
  'connection',
  'origin',
  'referer',
  'cookie',
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'date',
  'dnt',
  'expect',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'via',
  // MCP SDK reserved headers
  'accept',
  'content-type',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

const FORBIDDEN_HEADER_PREFIXES = ['proxy-', 'sec-'];
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CRLF_RE = /[\r\n]/;

export function isForbiddenOrReservedHeader(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (FORBIDDEN_OR_RESERVED_HEADERS.has(lower)) return true;
  return FORBIDDEN_HEADER_PREFIXES.some(prefix => lower.startsWith(prefix));
}

export function normalizeBearerToken(raw?: string): string {
  if (typeof raw !== 'string') return '';
  let trimmed = raw.trim();
  if (!trimmed) return '';
  // Strip accidental leading "Bearer " prefix (case-insensitive)
  while (/^Bearer\s+/i.test(trimmed)) {
    trimmed = trimmed.replace(/^Bearer\s+/i, '').trim();
  }
  return trimmed;
}

export type BuildEffectiveHeadersResult =
  | { ok: true; headers: Record<string, string> | undefined }
  | { ok: false; error: string };

/**
 * Shared pure header merger & validator for Streamable HTTP and SSE.
 * - Fast Path: returns `undefined` (never `{}`) when no token and no enabled custom headers exist.
 * - Rejects CR/LF, invalid header names, duplicate enabled keys, forbidden/reserved headers,
 *   and Authorization conflict when bearerToken is non-empty.
 */
export function buildEffectiveHeaders(input: {
  transportType?: McpTransportType;
  bearerToken?: string;
  headers?: HttpHeaderEntry[];
}): BuildEffectiveHeadersResult {
  if (input.transportType === 'websocket') {
    return { ok: true, headers: undefined };
  }

  const rawToken = typeof input.bearerToken === 'string' ? input.bearerToken : '';
  if (CRLF_RE.test(rawToken)) {
    return { ok: false, error: 'Bearer Token must not contain newline characters (CR/LF).' };
  }
  const normalizedToken = normalizeBearerToken(rawToken);

  const entries = Array.isArray(input.headers) ? input.headers : [];
  const result: Record<string, string> = {};
  const seenLower = new Set<string>();
  let hasAny = false;

  if (normalizedToken) {
    result['Authorization'] = `Bearer ${normalizedToken}`;
    seenLower.add('authorization');
    hasAny = true;
  }

  for (const entry of entries) {
    if (!entry || !entry.enabled) continue;
    const rawKey = typeof entry.key === 'string' ? entry.key : '';
    const rawVal = typeof entry.value === 'string' ? entry.value : '';

    if (CRLF_RE.test(rawKey) || CRLF_RE.test(rawVal)) {
      return { ok: false, error: 'Header key and value must not contain newline characters (CR/LF).' };
    }

    const key = rawKey.trim();
    const value = rawVal.trim();

    // Skip completely blank enabled rows
    if (!key && !value) continue;
    if (!key) {
      return { ok: false, error: 'Enabled custom header is missing a header name.' };
    }
    if (!HEADER_NAME_RE.test(key)) {
      return { ok: false, error: `Invalid HTTP header name: "${key}".` };
    }

    const lower = key.toLowerCase();

    if (lower === 'authorization' && normalizedToken) {
      return {
        ok: false,
        error: 'Cannot enable a custom Authorization header while Bearer Token is set.',
      };
    }

    if (isForbiddenOrReservedHeader(lower)) {
      return {
        ok: false,
        error: `Header "${key}" is reserved or forbidden and cannot be overridden.`,
      };
    }

    if (seenLower.has(lower)) {
      return { ok: false, error: `Duplicate enabled header: "${key}".` };
    }

    seenLower.add(lower);
    result[key] = value;
    hasAny = true;
  }

  if (!hasAny) {
    return { ok: true, headers: undefined };
  }
  return { ok: true, headers: result };
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase();
  return lower === 'localhost' || lower === '127.0.0.1' || lower === '::1' || lower === '[::1]';
}

export function isLoopbackUrl(uri: string): boolean {
  try {
    const url = new URL(uri.trim());
    return isLoopbackHostname(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Normalize an HTTP(S) URL into a Chrome/Firefox host permission match pattern
 * without port, preserving IPv6 brackets (e.g., `https://example.com/*`, `http://[::1]/*`).
 * Returns null for non-HTTP(S) schemes (e.g., ws/wss) or invalid URLs.
 */
export function normalizeOriginPattern(uri: string): string | null {
  try {
    const url = new URL(uri.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    let host = url.hostname;
    if (!host) return null;
    if (host.includes(':') && !host.startsWith('[')) {
      host = `[${host}]`;
    }
    return `${url.protocol}//${host}/*`;
  } catch {
    return null;
  }
}

export type ValidateProfileResult =
  | { ok: true; uri: string; headers: Record<string, string> | undefined }
  | { ok: false; error: string };

export function validateProfileConfig(input: {
  uri: string;
  transportType: McpTransportType;
  bearerToken?: string;
  headers?: HttpHeaderEntry[];
}): ValidateProfileResult {
  const uri = typeof input.uri === 'string' ? input.uri.trim() : '';
  if (!uri) {
    return { ok: false, error: 'Server URL is required.' };
  }

  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return { ok: false, error: 'Invalid server URL format.' };
  }

  if (!url.hostname) {
    return { ok: false, error: 'Server URL must include a valid host.' };
  }

  if (input.transportType === 'websocket') {
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      return { ok: false, error: 'WebSocket transport requires a ws:// or wss:// URL.' };
    }
  } else if (input.transportType === 'sse' || input.transportType === 'streamable-http') {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, error: 'HTTP/SSE transport requires an http:// or https:// URL.' };
    }
  } else {
    return { ok: false, error: `Unsupported transport type: ${String(input.transportType)}.` };
  }

  const headerResult = buildEffectiveHeaders(input);
  if (!headerResult.ok) {
    return headerResult;
  }

  return { ok: true, uri, headers: headerResult.headers };
}

export function isNonLoopbackHttpWithCredentials(input: {
  uri: string;
  transportType: McpTransportType;
  bearerToken?: string;
  headers?: HttpHeaderEntry[];
}): boolean {
  if (input.transportType === 'websocket') return false;
  try {
    const url = new URL(input.uri.trim());
    if (url.protocol !== 'http:' || isLoopbackHostname(url.hostname)) return false;
  } catch {
    return false;
  }
  const hasToken = normalizeBearerToken(input.bearerToken).length > 0;
  const hasEnabledHeader = (input.headers ?? []).some(h => h && h.enabled && h.key.trim().length > 0);
  return hasToken || hasEnabledHeader;
}

export function redactProfile(profile: McpServerProfile): RedactedMcpServerProfile {
  const hasBearerToken = profile.transportType !== 'websocket' && normalizeBearerToken(profile.bearerToken).length > 0;
  const customHeaderCount =
    profile.transportType === 'websocket'
      ? 0
      : (profile.headers ?? []).filter(h => h && h.enabled && h.key.trim().length > 0).length;
  return {
    id: profile.id,
    name: profile.name,
    transportType: profile.transportType,
    uri: profile.uri,
    hasBearerToken,
    customHeaderCount,
    hasAuth: hasBearerToken || customHeaderCount > 0,
    updatedAt: profile.updatedAt,
  };
}

export function sanitizeHeadersList(headers?: HttpHeaderEntry[]): HttpHeaderEntry[] {
  if (!Array.isArray(headers)) return [];
  return headers.map((h, idx) => ({
    id: typeof h.id === 'string' && h.id.trim() ? h.id.trim() : `hdr-${idx}-${Date.now()}`,
    key: typeof h.key === 'string' ? h.key.trim() : '',
    value: typeof h.value === 'string' ? h.value.trim() : '',
    enabled: Boolean(h.enabled),
  }));
}

export function haveConnectionFieldsChanged(
  prev: Pick<McpServerProfile, 'uri' | 'transportType' | 'bearerToken' | 'headers'>,
  next: Pick<McpServerProfile, 'uri' | 'transportType' | 'bearerToken' | 'headers'>,
): boolean {
  if (prev.uri.trim() !== next.uri.trim()) return true;
  if (prev.transportType !== next.transportType) return true;
  if ((prev.bearerToken ?? '').trim() !== (next.bearerToken ?? '').trim()) return true;
  const prevHeaders = (prev.headers ?? []).map(h => `${h.enabled ? '1' : '0'}:${h.key.trim()}=${h.value.trim()}`);
  const nextHeaders = (next.headers ?? []).map(h => `${h.enabled ? '1' : '0'}:${h.key.trim()}=${h.value.trim()}`);
  if (prevHeaders.length !== nextHeaders.length) return true;
  for (let i = 0; i < prevHeaders.length; i++) {
    if (prevHeaders[i] !== nextHeaders[i]) return true;
  }
  return false;
}
