import {
  MAX_IMAGES_PER_TOOL_RESULT,
  MAX_SINGLE_RESULT_IMAGE_BYTES,
  validateImageContentBlock,
  type AllowedImageMimeType,
  type ImageSanitizationError,
} from '@extension/shared';

export interface ExtractedImageAttachment {
  file: File;
  name: string;
  mimeType: AllowedImageMimeType;
  sizeBytes: number;
  sourceIndex: number;
}

export interface ExtractedResultAttachments {
  text: string;
  attachments: ExtractedImageAttachment[];
  files: File[];
  errors: ImageSanitizationError[];
  hasImageContent: boolean;
  totalDecodedBytes: number;
}

export interface ExtractResultAttachmentsOptions {
  /** Optional shared set of already-allocated filenames in the current batch for disambiguation. */
  usedNames?: Set<string>;
}

const BASE64_CHUNK_CHARS = 32768; // Multiple of 4 (32 KiB chars -> 24 KiB bytes)
const PATH_LINE_RE = /^path:\s*(.+)$/gim;

function extensionForMimeType(mimeType: AllowedImageMimeType): string {
  switch (mimeType) {
    case 'image/png':
      return '.png';
    case 'image/jpeg':
      return '.jpg';
    case 'image/webp':
      return '.webp';
  }
}

function sanitizeFileSegment(segment: string): string {
  return segment
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/^\.+$/, '')
    .trim();
}

interface CandidatePathInfo {
  basename: string;
  parentDir?: string;
}

function parsePathInfo(rawPath: string): CandidatePathInfo | null {
  const trimmed = rawPath.trim().replace(/^['"]+|['"]+$/g, '');
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return null;
  const basename = sanitizeFileSegment(parts[parts.length - 1]);
  if (!basename) return null;
  const rawParent = parts.length >= 2 ? sanitizeFileSegment(parts[parts.length - 2]) : '';
  const parentDir = rawParent && rawParent !== '.' && rawParent !== '..' ? rawParent : undefined;
  return { basename, parentDir };
}

function collectJsonPaths(value: unknown, out: CandidatePathInfo[], depth = 0): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) {
      collectJsonPaths(item, out, depth + 1);
    }
    return;
  }
  if (typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (typeof obj.path === 'string') {
    const parsed = parsePathInfo(obj.path);
    if (parsed) out.push(parsed);
  }
  for (const key of ['paths', 'artifacts', 'files', 'images', 'items', 'result', 'data']) {
    if (key in obj && obj[key] && typeof obj[key] === 'object') {
      collectJsonPaths(obj[key], out, depth + 1);
    }
  }
}

function extractCandidatePathsFromTexts(textParts: string[]): CandidatePathInfo[] {
  const results: CandidatePathInfo[] = [];
  for (const text of textParts) {
    if (!text) continue;
    PATH_LINE_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    let matchedLine = false;
    while ((match = PATH_LINE_RE.exec(text)) !== null) {
      const parsed = parsePathInfo(match[1]);
      if (parsed) {
        results.push(parsed);
        matchedLine = true;
      }
    }
    if (!matchedLine) {
      const trimmed = text.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          const parsedJson = JSON.parse(trimmed);
          collectJsonPaths(parsedJson, results);
        } catch {
          // Ignore non-JSON text blocks.
        }
      }
    }
  }
  return results;
}

function calibrateFilenameExtension(basename: string, mimeType: AllowedImageMimeType): { stem: string; ext: string } {
  const expectedExt = extensionForMimeType(mimeType);
  const lastDot = basename.lastIndexOf('.');
  if (lastDot > 0 && lastDot < basename.length - 1) {
    const existingExt = basename.slice(lastDot).toLowerCase();
    const stem = basename.slice(0, lastDot);
    if (mimeType === 'image/jpeg' && (existingExt === '.jpg' || existingExt === '.jpeg')) {
      return { stem, ext: existingExt };
    }
    if (existingExt === expectedExt) {
      return { stem, ext: expectedExt };
    }
    // Replace mismatched extension with calibrated MIME extension
    if (/^\.[a-z0-9]{1,8}$/i.test(existingExt)) {
      return { stem, ext: expectedExt };
    }
  }
  return { stem: basename, ext: expectedExt };
}

function resolveUniqueFilename(
  candidate: CandidatePathInfo | undefined,
  ordinal: number,
  mimeType: AllowedImageMimeType,
  usedNames: Set<string>,
): string {
  const fallbackBase = `mcp-image-${ordinal + 1}${extensionForMimeType(mimeType)}`;
  const baseName = candidate?.basename || fallbackBase;
  const { stem, ext } = calibrateFilenameExtension(baseName, mimeType);
  const initial = `${stem}${ext}`;
  if (!usedNames.has(initial.toLowerCase())) {
    usedNames.add(initial.toLowerCase());
    return initial;
  }

  if (candidate?.parentDir) {
    const withParent = `${candidate.parentDir}_${stem}${ext}`;
    if (!usedNames.has(withParent.toLowerCase())) {
      usedNames.add(withParent.toLowerCase());
      return withParent;
    }
  }

  let counter = 2;
  while (counter < 10000) {
    const numbered = `${stem}-${counter}${ext}`;
    if (!usedNames.has(numbered.toLowerCase())) {
      usedNames.add(numbered.toLowerCase());
      return numbered;
    }
    counter++;
  }
  const fallbackUnique = `${stem}-${Date.now()}${ext}`;
  usedNames.add(fallbackUnique.toLowerCase());
  return fallbackUnique;
}

/**
 * Decode validated Base64 into a File using atob -> chunked Uint8Array -> new File.
 * Strictly avoids fetch(dataUrl).
 */
export function decodeBase64ToFile(cleanBase64: string, fileName: string, mimeType: AllowedImageMimeType): File {
  const chunks: Uint8Array[] = [];
  let totalLength = 0;

  for (let offset = 0; offset < cleanBase64.length; offset += BASE64_CHUNK_CHARS) {
    const slice = cleanBase64.slice(offset, offset + BASE64_CHUNK_CHARS);
    const binary = globalThis.atob(slice);
    const chunk = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      chunk[i] = binary.charCodeAt(i);
    }
    chunks.push(chunk);
    totalLength += chunk.length;
  }

  const combined = new Uint8Array(totalLength);
  let writeOffset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, writeOffset);
    writeOffset += chunk.length;
  }

  return new File([combined], fileName, { type: mimeType });
}

/**
 * Unpack an MCP CallToolResult into safe text + validated File[] attachments.
 * Never calls JSON.stringify() on any result containing image blocks.
 */
export function extractResultAttachments(
  rawResult: unknown,
  options: ExtractResultAttachmentsOptions = {},
): ExtractedResultAttachments {
  if (typeof rawResult === 'string') {
    return {
      text: rawResult,
      attachments: [],
      files: [],
      errors: [],
      hasImageContent: false,
      totalDecodedBytes: 0,
    };
  }

  if (!rawResult || typeof rawResult !== 'object') {
    return {
      text: rawResult === null || rawResult === undefined ? '' : String(rawResult),
      attachments: [],
      files: [],
      errors: [],
      hasImageContent: false,
      totalDecodedBytes: 0,
    };
  }

  const resultObj = rawResult as Record<string, any>;
  const upstreamErrors: ImageSanitizationError[] = Array.isArray(resultObj.imageSanitizationErrors)
    ? resultObj.imageSanitizationErrors.filter(
        (e: any): e is ImageSanitizationError =>
          Boolean(e && typeof e === 'object' && typeof e.reason === 'string' && typeof e.index === 'number'),
      )
    : [];

  if (!Array.isArray(resultObj.content)) {
    const hasErrors = upstreamErrors.length > 0;
    if (hasErrors) {
      return {
        text: '[Image attachments: 0]',
        attachments: [],
        files: [],
        errors: [...upstreamErrors],
        hasImageContent: true,
        totalDecodedBytes: 0,
      };
    }
    return {
      text: JSON.stringify(rawResult, null, 2),
      attachments: [],
      files: [],
      errors: [],
      hasImageContent: false,
      totalDecodedBytes: 0,
    };
  }

  const content = resultObj.content as unknown[];
  const textParts: string[] = [];
  const imageEntries: Array<{ index: number; item: Record<string, unknown> }> = [];

  for (let i = 0; i < content.length; i++) {
    const item = content[i] as any;
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'text' && typeof item.text === 'string') {
      textParts.push(item.text);
    } else if (item.type === 'image') {
      imageEntries.push({ index: i, item });
    }
  }

  const hasImageContent = imageEntries.length > 0 || upstreamErrors.length > 0;
  if (!hasImageContent) {
    const text = textParts.length > 0 ? textParts.join('\n') : JSON.stringify(rawResult, null, 2);
    return {
      text,
      attachments: [],
      files: [],
      errors: [],
      hasImageContent: false,
      totalDecodedBytes: 0,
    };
  }

  const candidatePaths = extractCandidatePathsFromTexts(textParts);
  const usedNames = options.usedNames ?? new Set<string>();
  const errors: ImageSanitizationError[] = [...upstreamErrors];
  const attachments: ExtractedImageAttachment[] = [];
  let totalDecodedBytes = 0;

  for (let ordinal = 0; ordinal < imageEntries.length; ordinal++) {
    const { index, item } = imageEntries[ordinal];
    const validation = validateImageContentBlock(item, index);
    if (!validation.ok) {
      errors.push(validation.error);
      continue;
    }

    const { mimeType, cleanBase64, decodedBytes } = validation.value;
    if (attachments.length >= MAX_IMAGES_PER_TOOL_RESULT) {
      errors.push({
        index,
        reason: 'too_many_images',
        mimeType,
        decodedBytes,
      });
      continue;
    }

    if (totalDecodedBytes + decodedBytes > MAX_SINGLE_RESULT_IMAGE_BYTES) {
      errors.push({
        index,
        reason: 'result_image_bytes_exceeded',
        mimeType,
        decodedBytes,
      });
      continue;
    }

    const candidate = candidatePaths[ordinal];
    const fileName = resolveUniqueFilename(candidate, ordinal, mimeType, usedNames);
    const file = decodeBase64ToFile(cleanBase64, fileName, mimeType);
    totalDecodedBytes += decodedBytes;
    attachments.push({
      file,
      name: fileName,
      mimeType,
      sizeBytes: decodedBytes,
      sourceIndex: index,
    });
  }

  const joinedText = textParts.join('\n');
  const text =
    joinedText.trim().length > 0
      ? joinedText
      : `[Image attachments: ${attachments.length}]`;

  return {
    text,
    attachments,
    files: attachments.map(a => a.file),
    errors,
    hasImageContent: true,
    totalDecodedBytes,
  };
}
