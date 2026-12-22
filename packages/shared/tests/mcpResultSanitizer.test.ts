import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SINGLE_IMAGE_BYTES } from '../lib/imageResultLimits.js';
import {
  sanitizeCallToolResultImages,
  sanitizeMcpResultForLogging,
  summarizeBridgeMessageForLogging,
  summarizeMcpResultForDiagnostics,
} from '../lib/mcpResultSanitizer.js';

function makePngBase64(extraBytes = 16): string {
  const buf = Buffer.alloc(8 + extraBytes, 0x42);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  return buf.toString('base64');
}

function makeJpegBase64(extraBytes = 16): string {
  const buf = Buffer.alloc(3 + extraBytes, 0x11);
  Buffer.from([0xff, 0xd8, 0xff]).copy(buf, 0);
  return buf.toString('base64');
}

function makeWebpBase64(extraBytes = 16): string {
  const buf = Buffer.alloc(12 + extraBytes, 0x22);
  Buffer.from('RIFF', 'ascii').copy(buf, 0);
  Buffer.from('WEBP', 'ascii').copy(buf, 8);
  return buf.toString('base64');
}

test('sanitizeCallToolResultImages preserves valid PNG/JPEG/WebP and non-image metadata', () => {
  const png = makePngBase64();
  const jpg = makeJpegBase64();
  const webp = makeWebpBase64();
  const input = {
    isError: false,
    meta: { traceId: 'abc' },
    content: [
      { type: 'text', text: 'path: plots/loss.png' },
      { type: 'image', mimeType: 'image/png', data: png },
      { type: 'image', mimeType: 'image/jpeg', data: jpg },
      { type: 'image', mimeType: 'image/webp', data: webp },
    ],
  };

  const sanitized = sanitizeCallToolResultImages(input);
  assert.equal(sanitized.imageSanitizationErrors.length, 0);
  assert.equal(sanitized.validImageCount, 3);
  assert.equal(sanitized.result.meta.traceId, 'abc');
  assert.equal(sanitized.result.content.length, 4);
  assert.equal(sanitized.result.imageSanitizationErrors, undefined);
});

test('sanitizeCallToolResultImages strips disallowed MIME, bad header, invalid Base64, and over-limit images with structured errors', () => {
  const validPng = makePngBase64();
  const oversizedPng = makePngBase64(MAX_SINGLE_IMAGE_BYTES + 100);
  const fakePng = Buffer.from('NOT_A_PNG_HEADER_AT_ALL').toString('base64');

  const input = {
    isError: true,
    content: [
      { type: 'text', text: 'summary text stays intact' },
      { type: 'image', mimeType: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
      { type: 'image', mimeType: 'image/png', data: 'data:image/png;base64,' + validPng },
      { type: 'image', mimeType: 'image/png', data: fakePng },
      { type: 'image', mimeType: 'image/png', data: oversizedPng },
      { type: 'image', mimeType: 'image/png', data: validPng },
    ],
  };

  const sanitized = sanitizeCallToolResultImages(input);
  assert.equal(sanitized.result.isError, true);
  assert.equal(sanitized.validImageCount, 1);
  assert.equal(sanitized.result.content.length, 2);
  assert.equal(sanitized.result.content[0].text, 'summary text stays intact');
  assert.equal(sanitized.imageSanitizationErrors.length, 4);
  assert.deepEqual(
    sanitized.imageSanitizationErrors.map(e => e.reason),
    ['unsupported_mime_type', 'invalid_base64', 'invalid_image_header', 'single_image_too_large'],
  );
  const serialized = JSON.stringify(sanitized.result);
  assert.ok(!serialized.includes(oversizedPng));
  assert.ok(!serialized.includes(fakePng));
  assert.ok(Array.isArray(sanitized.result.imageSanitizationErrors));
});

test('sanitizeCallToolResultImages enforces max 4 images and 12 MiB total decoded limit', () => {
  const smallPng = makePngBase64(64);
  const fiveImages = {
    content: Array.from({ length: 5 }, () => ({ type: 'image', mimeType: 'image/png', data: smallPng })),
  };
  const res5 = sanitizeCallToolResultImages(fiveImages);
  assert.equal(res5.validImageCount, 4);
  assert.equal(res5.imageSanitizationErrors.length, 1);
  assert.equal(res5.imageSanitizationErrors[0].reason, 'too_many_images');

  // 4 images of 3.5 MiB each -> first 3 = 10.5 MiB ok, 4th pushes over 12 MiB
  const bigPng = makePngBase64(Math.floor(3.5 * 1024 * 1024));
  const fourBig = {
    content: Array.from({ length: 4 }, () => ({ type: 'image', mimeType: 'image/png', data: bigPng })),
  };
  const resBig = sanitizeCallToolResultImages(fourBig);
  assert.equal(resBig.validImageCount, 3);
  assert.equal(resBig.imageSanitizationErrors.length, 1);
  assert.equal(resBig.imageSanitizationErrors[0].reason, 'result_image_bytes_exceeded');
});

test('logging sanitizers redact raw Base64 completely and preserve diagnostic metadata', () => {
  const png = makePngBase64(128);
  const toolResult = {
    isError: false,
    content: [
      { type: 'text', text: 'a'.repeat(800) },
      { type: 'image', mimeType: 'image/png', data: png },
    ],
  };

  const logged = sanitizeMcpResultForLogging(toolResult, 100);
  const loggedStr = JSON.stringify(logged);
  assert.ok(!loggedStr.includes(png));
  assert.equal(logged.imageCount, 1);
  assert.ok(logged.decodedBytes > 128);
  assert.equal(logged.content[1].data, '[redacted]');
  assert.equal(logged.content[1].mimeType, 'image/png');
  assert.ok(logged.content[0].text.includes('[truncated 800 chars]'));

  const diag = summarizeMcpResultForDiagnostics(toolResult);
  assert.equal(diag.imageCount, 1);
  assert.deepEqual(diag.mimeTypes, ['image/png']);
  assert.equal(diag.textLength, 800);

  const bridgeSummary = summarizeBridgeMessageForLogging({
    type: 'mcp:call-tool:response',
    origin: 'background',
    id: 'msg_1',
    payload: toolResult,
  });
  const bridgeStr = JSON.stringify(bridgeSummary);
  assert.ok(!bridgeStr.includes(png));
  assert.equal((bridgeSummary.resultSummary as any).imageCount, 1);
});

test('sanitizeCallToolResultImages merges and deduplicates upstream imageSanitizationErrors', () => {
  const validPng = makePngBase64();
  const input = {
    imageSanitizationErrors: [
      { index: 0, reason: 'upstream_limit', mimeType: 'image/png', decodedBytes: 123 },
      { index: 0, reason: 'upstream_limit', mimeType: 'image/png', decodedBytes: 123 },
      { index: 1, reason: 'unsupported_mime_type', mimeType: 'image/svg+xml', decodedBytes: 5 },
    ],
    content: [
      { type: 'image', mimeType: 'image/png', data: validPng },
      { type: 'image', mimeType: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') },
    ],
  };
  const sanitized = sanitizeCallToolResultImages(input);
  assert.equal(sanitized.validImageCount, 1);
  assert.equal(sanitized.imageSanitizationErrors.length, 2);
  assert.deepEqual(
    sanitized.imageSanitizationErrors.map(e => e.reason),
    ['upstream_limit', 'unsupported_mime_type'],
  );
  assert.equal(sanitized.result.imageSanitizationErrors.length, 2);
});
