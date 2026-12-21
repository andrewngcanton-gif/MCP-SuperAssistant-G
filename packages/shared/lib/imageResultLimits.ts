/**
 * Shared limits and MIME allowlist for automatic MCP ImageContent attachment handling.
 * Applies strictly to the automatic tool-result attachment pipeline; manual uploads are unaffected.
 */

export const MAX_SINGLE_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_IMAGES_PER_TOOL_RESULT = 4;
export const MAX_SINGLE_RESULT_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MiB
export const MAX_BATCH_IMAGE_BYTES = 12 * 1024 * 1024; // 12 MiB
export const DEFAULT_MAX_BATCH_IMAGES = 8;

export const ALLOWED_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

export type AllowedImageMimeType = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

const ALLOWED_MIME_SET = new Set<string>(ALLOWED_IMAGE_MIME_TYPES);

export function normalizeImageMimeType(mimeType: unknown): AllowedImageMimeType | null {
  if (typeof mimeType !== 'string') {
    return null;
  }
  const normalized = mimeType.trim().toLowerCase();
  if (ALLOWED_MIME_SET.has(normalized)) {
    return normalized as AllowedImageMimeType;
  }
  return null;
}

export function isAllowedImageMimeType(mimeType: unknown): mimeType is AllowedImageMimeType {
  return normalizeImageMimeType(mimeType) !== null;
}
