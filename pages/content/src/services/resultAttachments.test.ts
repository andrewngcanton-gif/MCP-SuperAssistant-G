import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_SINGLE_IMAGE_BYTES } from '@extension/shared';
import { extractResultAttachments } from './resultAttachments.js';

function makePngBase64(extraBytes = 16): string {
  const buf = Buffer.alloc(8 + extraBytes, 0x33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  return buf.toString('base64');
}

function makeJpegBase64(extraBytes = 16): string {
  const buf = Buffer.alloc(3 + extraBytes, 0x44);
  Buffer.from([0xff, 0xd8, 0xff]).copy(buf, 0);
  return buf.toString('base64');
}

test('extractResultAttachments handles text-only, image-only, and mixed results without Base64 leakage', () => {
  const textOnly = extractResultAttachments({
    content: [{ type: 'text', text: 'hello world' }],
  });
  assert.equal(textOnly.hasImageContent, false);
  assert.equal(textOnly.text, 'hello world');
  assert.equal(textOnly.files.length, 0);

  const png1 = makePngBase64(32);
  const png2 = makePngBase64(48);
  const imageOnly = extractResultAttachments({
    content: [
      { type: 'image', mimeType: 'image/png', data: png1 },
      { type: 'image', mimeType: 'image/png', data: png2 },
    ],
  });
  assert.equal(imageOnly.hasImageContent, true);
  assert.equal(imageOnly.text, '[Image attachments: 2]');
  assert.equal(imageOnly.files.length, 2);
  assert.equal(imageOnly.files[0].name, 'mcp-image-1.png');
  assert.equal(imageOnly.files[1].name, 'mcp-image-2.png');
  assert.ok(!imageOnly.text.includes(png1));
  assert.ok(!imageOnly.text.includes(png2));

  const mixed = extractResultAttachments({
    content: [
      { type: 'text', text: 'status: ok\npath: artifacts/plots/loss.bmp' },
      { type: 'image', mimeType: 'image/png', data: png1 },
    ],
  });
  assert.equal(mixed.text, 'status: ok\npath: artifacts/plots/loss.bmp');
  assert.equal(mixed.files.length, 1);
  assert.equal(mixed.files[0].name, 'loss.png'); // calibrated extension from .bmp -> .png
  assert.equal(mixed.files[0].type, 'image/png');
  assert.ok(!mixed.text.includes(png1));
});

test('extractResultAttachments extracts JSON path and disambiguates duplicate names in same batch', () => {
  const png = makePngBase64(24);
  const jpg = makeJpegBase64(24);
  const usedNames = new Set<string>();

  const first = extractResultAttachments(
    {
      content: [
        { type: 'text', text: JSON.stringify({ path: 'runs/exp0/loss.png' }) },
        { type: 'image', mimeType: 'image/png', data: png },
      ],
    },
    { usedNames },
  );
  assert.equal(first.files[0].name, 'loss.png');

  const second = extractResultAttachments(
    {
      content: [
        { type: 'text', text: 'path: runs/exp1/loss.png\npath: loss.png' },
        { type: 'image', mimeType: 'image/png', data: png },
        { type: 'image', mimeType: 'image/jpeg', data: jpg },
      ],
    },
    { usedNames },
  );
  assert.equal(second.files[0].name, 'exp1_loss.png');
  assert.equal(second.files[1].name, 'loss.jpg');

  const third = extractResultAttachments(
    {
      content: [
        { type: 'text', text: 'path: loss.png' },
        { type: 'image', mimeType: 'image/png', data: png },
      ],
    },
    { usedNames },
  );
  assert.equal(third.files[0].name, 'loss-2.png');
});

test('extractResultAttachments rejects invalid Base64, MIME, magic header, and size limits', () => {
  const oversized = makePngBase64(MAX_SINGLE_IMAGE_BYTES + 64);
  const fakeHeader = Buffer.from('not-a-valid-image-header').toString('base64');
  const res = extractResultAttachments({
    content: [
      { type: 'image', mimeType: 'image/gif', data: makePngBase64() },
      { type: 'image', mimeType: 'image/png', data: '!!!invalid!!!' },
      { type: 'image', mimeType: 'image/png', data: fakeHeader },
      { type: 'image', mimeType: 'image/png', data: oversized },
    ],
    imageSanitizationErrors: [{ index: 99, reason: 'single_image_too_large', mimeType: 'image/png' }],
  });
  assert.equal(res.files.length, 0);
  assert.equal(res.text, '[Image attachments: 0]');
  assert.deepEqual(
    res.errors.map(e => e.reason),
    [
      'single_image_too_large',
      'unsupported_mime_type',
      'invalid_base64',
      'invalid_image_header',
      'single_image_too_large',
    ],
  );
  assert.ok(!res.text.includes(oversized));
});
