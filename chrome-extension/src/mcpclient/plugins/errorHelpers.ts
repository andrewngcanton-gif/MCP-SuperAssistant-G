import { ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';

/**
 * Returns true only for JSON-RPC -32601 (Method not found).
 * HTTP 401/403, network failures, and other protocol errors must NOT be swallowed.
 */
export function isMethodNotFoundError(error: unknown): boolean {
  if (error instanceof McpError) {
    return error.code === ErrorCode.MethodNotFound;
  }
  if (error && typeof error === 'object' && 'code' in error) {
    return (error as { code?: unknown }).code === ErrorCode.MethodNotFound || (error as { code?: unknown }).code === -32601;
  }
  return false;
}

/**
 * Extract an HTTP status code (e.g. 401/403) from SDK / transport / fetch errors.
 * Shared by plugins, McpClient, and background error classifier so classification never drifts.
 */
export function extractHttpStatus(error: unknown): number | undefined {
  if (error && typeof error === 'object') {
    const rec = error as Record<string, unknown>;
    for (const key of ['code', 'statusCode', 'status']) {
      const v = rec[key];
      if (typeof v === 'number' && Number.isInteger(v) && v >= 100 && v <= 599) {
        return v;
      }
    }
    if (rec.response && typeof rec.response === 'object') {
      const s = (rec.response as Record<string, unknown>).status;
      if (typeof s === 'number' && Number.isInteger(s) && s >= 100 && s <= 599) {
        return s;
      }
    }
    if (rec.cause && rec.cause !== error) {
      const nested = extractHttpStatus(rec.cause);
      if (nested !== undefined) return nested;
    }
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const statusMatch = msg.match(/(?:HTTP|status(?:\s+code)?|error)\s*(?::|=|\()?\s*(401|403)\b/i);
  if (statusMatch) {
    return Number(statusMatch[1]);
  }
  const wordMatch = msg.match(/\b(401|403)\b[^\n]{0,40}(?:unauthorized|forbidden)/i);
  if (wordMatch) {
    return Number(wordMatch[1]);
  }
  return undefined;
}

/**
 * Sanitize errors before logging or emitting so 401/403 response bodies echoing tokens never leak.
 */
export function sanitizeMcpLogError(error: unknown): string {
  const status = extractHttpStatus(error);
  if (status === 401 || status === 403) {
    return `Authentication failed (HTTP ${status})`;
  }
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const cleaned = raw
    .replace(/Bearer\s+[^\s,;"']+/gi, 'Bearer [REDACTED]')
    .replace(/(authorization|x-api-key|api-key|token)\s*[:=]\s*[^\s,;"']+/gi, '$1: [REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (!cleaned) return 'MCP error';
  return cleaned.length > 220 ? `${cleaned.slice(0, 217)}...` : cleaned;
}