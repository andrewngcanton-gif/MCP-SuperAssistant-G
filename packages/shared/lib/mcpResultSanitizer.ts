import {
  MAX_IMAGES_PER_TOOL_RESULT,
  MAX_SINGLE_IMAGE_BYTES,
  MAX_SINGLE_RESULT_IMAGE_BYTES,
  normalizeImageMimeType,
  type AllowedImageMimeType,
} from './imageResultLimits.js';

export type ImageSanitizationErrorReason =
  | 'unsupported_mime_type'
  | 'invalid_base64'
  | 'empty_image_data'
  | 'single_image_too_large'
  | 'invalid_image_header'
  | 'too_many_images'
  | 'result_image_bytes_exceeded'
  | 'batch_image_count_exceeded'
  | 'batch_image_bytes_exceeded';

export interface ImageSanitizationError {
  index: number;
  reason: ImageSanitizationErrorReason | string;
  mimeType?: string;
  decodedBytes?: number;
}

export interface ValidatedImageBlock {
  mimeType: AllowedImageMimeType;
  cleanBase64: string;
  decodedBytes: number;
}

export interface SanitizedCallToolResult {
  result: any;
  imageSanitizationErrors: ImageSanitizationError[];
  imageCount: number;
  validImageCount: number;
  totalDecodedBytes: number;
  mimeTypes: string[];
}

export interface McpResultDiagnosticSummary {
  isError: boolean;
  imageCount: number;
  mimeTypes: string[];
  decodedBytes: number;
  textLength: number;
  imageSanitizationErrorCount: number;
}

const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const DEFAULT_MAX_LOG_TEXT_CHARS = 500;

/**
 * Normalize and validate a raw Base64 payload (without data URL prefixes).
 * Returns null when the input is not valid Base64.
 */
export function normalizeAndValidateBase64(raw: unknown): { clean: string; decodedBytes: number } | null {
  if (typeof raw !== 'string') {
    return null;
  }
  // Strip ASCII whitespace/newlines that some encoders insert.
  const clean = raw.replace(/[\r\n\t ]+/g, '');
  if (clean.length === 0 || clean.length % 4 !== 0) {
    return null;
  }
  if (!STRICT_BASE64_RE.test(clean)) {
    return null;
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const decodedBytes = (clean.length / 4) * 3 - padding;
  if (decodedBytes <= 0) {
    return null;
  }
  return { clean, decodedBytes };
}

/**
 * Best-effort byte-size estimate for diagnostic logs without throwing.
 */
export function estimateBase64DecodedBytes(raw: unknown): number {
  if (typeof raw !== 'string') {
    return 0;
  }
  const clean = raw.replace(/[\r\n\t ]+/g, '');
  if (clean.length === 0) {
    return 0;
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/**
 * Decode only the leading header bytes (up to 12 bytes) from valid Base64
 * to verify image magic numbers without allocating the full buffer.
 */
function decodeHeaderBytes(cleanBase64: string): Uint8Array | null {
  try {
    const prefixLen = Math.min(cleanBase64.length, 16);
    const alignedLen = prefixLen - (prefixLen % 4);
    if (alignedLen < 4) {
      return null;
    }
    const prefix = cleanBase64.slice(0, alignedLen);
    const binary = globalThis.atob(prefix);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Verify magic header bytes match the declared MIME type.
 * - PNG:  89 50 4E 47 0D 0A 1A 0A
 * - JPEG: FF D8 FF
 * - WebP: 52 49 46 46 ?? ?? ?? ?? 57 45 42 50 (RIFF....WEBP)
 */
export function matchesImageMagicHeader(bytes: Uint8Array, mimeType: AllowedImageMimeType): boolean {
  if (mimeType === 'image/png') {
    return (
      bytes.length >= 8 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[4] === 0x0d &&
      bytes[5] === 0x0a &&
      bytes[6] === 0x1a &&
      bytes[7] === 0x0a
    );
  }
  if (mimeType === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mimeType === 'image/webp') {
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    );
  }
  return false;
}

export function validateImageContentBlock(
  block: { mimeType?: unknown; data?: unknown },
  index: number,
): { ok: true; value: ValidatedImageBlock } | { ok: false; error: ImageSanitizationError } {
  const rawMime = typeof block.mimeType === 'string' ? block.mimeType : undefined;
  const mimeType = normalizeImageMimeType(block.mimeType);
  if (!mimeType) {
    return {
      ok: false,
      error: {
        index,
        reason: 'unsupported_mime_type',
        ...(rawMime !== undefined ? { mimeType: rawMime } : {}),
      },
    };
  }

  if (typeof block.data !== 'string' || block.data.trim().length === 0) {
    return {
      ok: false,
      error: {
        index,
        reason: 'empty_image_data',
        mimeType,
      },
    };
  }

  const parsed = normalizeAndValidateBase64(block.data);
  if (!parsed) {
    return {
      ok: false,
      error: {
        index,
        reason: 'invalid_base64',
        mimeType,
      },
    };
  }

  if (parsed.decodedBytes > MAX_SINGLE_IMAGE_BYTES) {
    return {
      ok: false,
      error: {
        index,
        reason: 'single_image_too_large',
        mimeType,
        decodedBytes: parsed.decodedBytes,
      },
    };
  }

  const headerBytes = decodeHeaderBytes(parsed.clean);
  if (!headerBytes || !matchesImageMagicHeader(headerBytes, mimeType)) {
    return {
      ok: false,
      error: {
        index,
        reason: 'invalid_image_header',
        mimeType,
        decodedBytes: parsed.decodedBytes,
      },
    };
  }

  return {
    ok: true,
    value: {
      mimeType,
      cleanBase64: parsed.clean,
      decodedBytes: parsed.decodedBytes,
    },
  };
}

/**
 * Single-call image sanitizer used at the background mcp:call-tool boundary.
 * Preserves valid images, strips invalid/over-limit images completely (no raw Base64 retained),
 * preserves all non-image content, isError, and metadata, and returns structured errors.
 */
export function sanitizeCallToolResultImages(rawResult: unknown): SanitizedCallToolResult {
  if (!rawResult || typeof rawResult !== 'object' || !Array.isArray((rawResult as any).content)) {
    return {
      result: rawResult,
      imageSanitizationErrors: [],
      imageCount: 0,
      validImageCount: 0,
      totalDecodedBytes: 0,
      mimeTypes: [],
    };
  }

  const resultObj = rawResult as Record<string, any>;
  const originalContent = resultObj.content as unknown[];
  const sanitizedContent: unknown[] = [];
  const imageSanitizationErrors: ImageSanitizationError[] = [];
  const seenErrorKeys = new Set<string>();
  const pushUniqueError = (err: ImageSanitizationError): void => {
    const key = `${err.index}|${err.reason}|${err.mimeType ?? ''}`;
    if (seenErrorKeys.has(key)) return;
    seenErrorKeys.add(key);
    imageSanitizationErrors.push(err);
  };
  if (Array.isArray(resultObj.imageSanitizationErrors)) {
    for (const rawErr of resultObj.imageSanitizationErrors) {
      if (!rawErr || typeof rawErr !== 'object') continue;
      const candidate = rawErr as Record<string, unknown>;
      if (typeof candidate.reason !== 'string' || !candidate.reason.trim()) continue;
      const idx = typeof candidate.index === 'number' && Number.isFinite(candidate.index) ? candidate.index : -1;
      const normalizedErr: ImageSanitizationError = {
        index: idx,
        reason: candidate.reason,
        ...(typeof candidate.mimeType === 'string' ? { mimeType: candidate.mimeType } : {}),
        ...(typeof candidate.decodedBytes === 'number' && Number.isFinite(candidate.decodedBytes)
          ? { decodedBytes: candidate.decodedBytes }
          : {}),
      };
      pushUniqueError(normalizedErr);
    }
  }
  const mimeTypes: string[] = [];

  let imageCount = 0;
  let validImageCount = 0;
  let totalDecodedBytes = 0;

  for (let i = 0; i < originalContent.length; i++) {
    const item = originalContent[i] as any;
    if (!item || typeof item !== 'object' || item.type !== 'image') {
      sanitizedContent.push(item);
      continue;
    }

    imageCount++;
    const validation = validateImageContentBlock(item, i);
    if (!validation.ok) {
      pushUniqueError(validation.error);
      continue;
    }

    const { mimeType, cleanBase64, decodedBytes } = validation.value;
    if (validImageCount >= MAX_IMAGES_PER_TOOL_RESULT) {
      pushUniqueError({
        index: i,
        reason: 'too_many_images',
        mimeType,
        decodedBytes,
      });
      continue;
    }

    if (totalDecodedBytes + decodedBytes > MAX_SINGLE_RESULT_IMAGE_BYTES) {
      pushUniqueError({
        index: i,
        reason: 'result_image_bytes_exceeded',
        mimeType,
        decodedBytes,
      });
      continue;
    }

    validImageCount++;
    totalDecodedBytes += decodedBytes;
    mimeTypes.push(mimeType);
    sanitizedContent.push({
      ...item,
      type: 'image',
      mimeType,
      data: cleanBase64,
    });
  }

  if (imageCount === 0) {
    return {
      result: imageSanitizationErrors.length > 0 ? { ...resultObj, imageSanitizationErrors } : rawResult,
      imageSanitizationErrors,
      imageCount: 0,
      validImageCount: 0,
      totalDecodedBytes: 0,
      mimeTypes: [],
    };
  }

  const nextResult: Record<string, any> = {
    ...resultObj,
    content: sanitizedContent,
  };
  if (imageSanitizationErrors.length > 0) {
    nextResult.imageSanitizationErrors = imageSanitizationErrors;
  }

  return {
    result: nextResult,
    imageSanitizationErrors,
    imageCount,
    validImageCount,
    totalDecodedBytes,
    mimeTypes,
  };
}

/**
 * Redact image Base64 data and truncate long text blocks for diagnostic events & logs.
 */
export function sanitizeMcpResultForLogging(
  rawResult: unknown,
  maxTextChars: number = DEFAULT_MAX_LOG_TEXT_CHARS,
): any {
  if (!rawResult || typeof rawResult !== 'object') {
    if (typeof rawResult === 'string' && rawResult.length > maxTextChars) {
      return `${rawResult.slice(0, maxTextChars)}...[truncated ${rawResult.length} chars]`;
    }
    return rawResult;
  }

  const obj = rawResult as Record<string, any>;
  if (!Array.isArray(obj.content)) {
    const summary: Record<string, any> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'data' && typeof v === 'string') {
        summary[k] = '[redacted]';
        summary.decodedBytes = estimateBase64DecodedBytes(v);
      } else if (typeof v === 'string' && v.length > maxTextChars) {
        summary[k] = `${v.slice(0, maxTextChars)}...[truncated ${v.length} chars]`;
      } else {
        summary[k] = v;
      }
    }
    return summary;
  }

  let imageCount = 0;
  let totalDecodedBytes = 0;
  const content = obj.content.map((item: any) => {
    if (!item || typeof item !== 'object') {
      return item;
    }
    if (item.type === 'image') {
      imageCount++;
      const decodedBytes = estimateBase64DecodedBytes(item.data);
      totalDecodedBytes += decodedBytes;
      return {
        type: 'image',
        mimeType: typeof item.mimeType === 'string' ? item.mimeType : undefined,
        data: '[redacted]',
        decodedBytes,
      };
    }
    if (item.type === 'text' && typeof item.text === 'string') {
      return {
        type: 'text',
        text:
          item.text.length > maxTextChars
            ? `${item.text.slice(0, maxTextChars)}...[truncated ${item.text.length} chars]`
            : item.text,
      };
    }
    return { type: item.type ?? 'unknown' };
  });

  return {
    ...(obj.isError !== undefined ? { isError: obj.isError } : {}),
    content,
    imageCount,
    decodedBytes: totalDecodedBytes,
    ...(Array.isArray(obj.imageSanitizationErrors)
      ? { imageSanitizationErrors: obj.imageSanitizationErrors }
      : {}),
  };
}

/**
 * Compact scalar summary of an MCP tool result for background/bridge diagnostic logging.
 */
export function summarizeMcpResultForDiagnostics(rawResult: unknown): McpResultDiagnosticSummary {
  if (!rawResult || typeof rawResult !== 'object') {
    return {
      isError: false,
      imageCount: 0,
      mimeTypes: [],
      decodedBytes: 0,
      textLength: typeof rawResult === 'string' ? rawResult.length : 0,
      imageSanitizationErrorCount: 0,
    };
  }

  const obj = rawResult as Record<string, any>;
  const mimeTypes: string[] = [];
  let imageCount = 0;
  let decodedBytes = 0;
  let textLength = 0;

  if (Array.isArray(obj.content)) {
    for (const item of obj.content) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'image') {
        imageCount++;
        if (typeof item.mimeType === 'string') mimeTypes.push(item.mimeType);
        decodedBytes += estimateBase64DecodedBytes(item.data);
      } else if (item.type === 'text' && typeof item.text === 'string') {
        textLength += item.text.length;
      }
    }
  }

  return {
    isError: obj.isError === true,
    imageCount,
    mimeTypes,
    decodedBytes,
    textLength,
    imageSanitizationErrorCount: Array.isArray(obj.imageSanitizationErrors)
      ? obj.imageSanitizationErrors.length
      : 0,
  };
}

/**
 * Safe summary object for ContextBridge debug logs.
 * Never serializes raw message.payload or Base64 image data.
 */
export function summarizeBridgeMessageForLogging(message: unknown): Record<string, unknown> {
  if (!message || typeof message !== 'object') {
    return { kind: typeof message };
  }
  const msg = message as Record<string, any>;
  const payload = msg.payload;
  const summary: Record<string, unknown> = {
    type: msg.type ?? msg.command ?? 'unknown',
    origin: msg.origin,
    id: msg.id,
    timestamp: msg.timestamp,
    hasPayload: payload !== undefined && payload !== null,
  };

  if (payload && typeof payload === 'object') {
    if (Array.isArray(payload)) {
      summary.payloadArrayLength = payload.length;
    } else {
      summary.payloadKeys = Object.keys(payload);
      if (typeof payload.toolName === 'string') {
        summary.toolName = payload.toolName;
      }
      if (Array.isArray(payload.content)) {
        summary.resultSummary = summarizeMcpResultForDiagnostics(payload);
      } else if (payload.result && typeof payload.result === 'object' && Array.isArray(payload.result.content)) {
        summary.resultSummary = summarizeMcpResultForDiagnostics(payload.result);
      }
    }
  } else if (typeof payload === 'string') {
    summary.payloadTextLength = payload.length;
  }

  if (typeof msg.error === 'string') {
    summary.hasError = true;
  }

  return summary;
}
