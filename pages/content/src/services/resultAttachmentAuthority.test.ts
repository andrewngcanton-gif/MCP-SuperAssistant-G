import test from 'node:test';
import assert from 'node:assert/strict';
import { resultAttachmentAuthority } from './resultAttachmentAuthority.js';

test('resultAttachmentAuthority binds by exact detail reference and consumes once', () => {
  const detail = {
    result: '[Image attachments: 1]',
    attachmentCount: 1,
    attachmentNames: ['plot.png'],
    callId: 'c1',
  };
  const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'plot.png', { type: 'image/png' });

  resultAttachmentAuthority.bind(detail, [file]);

  // Detail keys never expose File or binary data
  assert.deepEqual(Object.keys(detail), ['result', 'attachmentCount', 'attachmentNames', 'callId']);

  // Cloned object with same values cannot consume
  const clone = { ...detail };
  assert.equal(resultAttachmentAuthority.consume(clone), null);

  // Exact detail reference consumes once
  const first = resultAttachmentAuthority.consume(detail);
  assert.ok(first);
  assert.equal(first.length, 1);
  assert.equal(first[0].name, 'plot.png');

  // Second consume returns null
  assert.equal(resultAttachmentAuthority.consume(detail), null);
});
