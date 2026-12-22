import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_BATCH_IMAGES,
  ImageAttachmentBatchState,
  MAX_BATCH_IMAGE_BYTES,
  matchesAttachmentNameToken,
} from './imageAttachmentBatch';

test('ImageAttachmentBatchState disambiguates duplicate names across retryKeys and deducts baseline multiset', () => {
  const batch = new ImageAttachmentBatchState({ originHref: 'https://gemini.google.com/app/c1', sessionId: 1 });
  batch.recordBaseline(1, ['loss.png', 'extra.png']);
  const r1 = batch.registerFiles('k1', [
    { index: 0, originalName: 'loss.png', byteSize: 100 },
    { index: 1, originalName: 'loss.png', byteSize: 150 },
  ]);
  const r2 = batch.registerFiles('k2', [{ index: 0, originalName: 'loss.png', byteSize: 200 }]);

  assert.deepEqual(r1.items.map(i => i.targetName), ['loss.png', 'loss-2.png']);
  assert.deepEqual(r2.items.map(i => i.targetName), ['loss-3.png']);
  assert.equal(batch.expectedAddedCount, 3);
  assert.equal(batch.effectiveBytes, 450);

  // Only baseline loss.png + new loss-2.png present; disambiguated loss-2.png matches, loss.png and loss-3.png missing
  const rec = batch.reconcileWithHost(3, ['loss.png', 'extra.png', 'loss-2.png']);
  assert.equal(rec.mode, 'named');
  assert.equal(rec.allConfirmed, false);
  assert.equal(batch.getItem(r1.itemIds[1])?.status, 'attached');
  assert.equal(batch.getItem(r1.itemIds[0])?.status, 'failed');
  assert.equal(batch.getItem(r2.itemIds[0])?.status, 'failed');
  assert.equal(batch.attachmentsReleaseAllowed, false);
});

test('matchesAttachmentNameToken enforces exact or token boundary matching', () => {
  assert.equal(matchesAttachmentNameToken('a.png', 'a.png'), true);
  assert.equal(matchesAttachmentNameToken('preview: a.png (ready)', 'a.png'), true);
  assert.equal(matchesAttachmentNameToken('extra.png', 'a.png'), false);
  assert.equal(matchesAttachmentNameToken('loss-2.png', 'loss.png'), false);
});

test('partial attach success keeps prefix active in count/bytes and maps suffix failures by itemId', () => {
  const batch = new ImageAttachmentBatchState();
  const planned = batch.registerFiles('k1', [
    { index: 0, originalName: 'a.png', byteSize: 1024 },
    { index: 1, originalName: 'b.png', byteSize: 2048 },
    { index: 2, originalName: 'c.png', byteSize: 4096 },
  ]);
  const applied = batch.applyAttachResult(planned.itemIds, {
    success: false,
    baselineCount: 0,
    attachedCount: 1,
    error: 'partial_fail',
  });
  assert.deepEqual(applied.attachedItemIds, [planned.itemIds[0]]);
  assert.deepEqual(applied.failedItems.map(i => i.itemId), [planned.itemIds[1], planned.itemIds[2]]);
  assert.equal(batch.expectedAddedCount, 1);
  assert.equal(batch.effectiveBytes, 1024);
  assert.equal(batch.attachmentsReleaseAllowed, false);
});

test('repeated retry on failed items reuses itemIds without inflating expectedAddedCount or bytes', () => {
  const batch = new ImageAttachmentBatchState();
  const planned = batch.registerFiles('k1', [
    { index: 0, originalName: 'a.png', byteSize: 500 },
    { index: 1, originalName: 'b.png', byteSize: 700 },
  ]);
  batch.applyAttachResult(planned.itemIds, { success: false, baselineCount: 0, attachedCount: 1 });

  // Retry failed item twice
  for (let attempt = 0; attempt < 2; attempt++) {
    const prep = batch.prepareRetry('k1', [{ index: 1, originalName: 'b.png', byteSize: 700 }], 8, MAX_BATCH_IMAGE_BYTES);
    assert.equal(prep.ok, true);
    assert.deepEqual(prep.itemIds, [planned.itemIds[1]]);
    const res = batch.applyAttachResult(prep.itemIds, { success: false, baselineCount: 1, attachedCount: 0 });
    assert.equal(res.failedItems.length, 1);
    assert.equal(batch.expectedAddedCount, 1);
    assert.equal(batch.effectiveBytes, 500);
  }

  // Third retry succeeds -> pending (total 2 items, 1200 bytes)
  const prepOk = batch.prepareRetry('k1', [{ index: 1, originalName: 'b.png', byteSize: 700 }], 8, MAX_BATCH_IMAGE_BYTES);
  assert.equal(prepOk.ok, true);
  batch.applyAttachResult(prepOk.itemIds, { success: true, baselineCount: 1, attachedCount: 1 });
  assert.equal(batch.expectedAddedCount, 2);
  assert.equal(batch.effectiveBytes, 1200);
  assert.equal(batch.attachmentsReleaseAllowed, true);
});

test('retry enforces shared 8-image count and 12-MiB byte limits', () => {
  const batchCount = new ImageAttachmentBatchState();
  batchCount.registerFiles('k1', Array.from({ length: DEFAULT_MAX_BATCH_IMAGES }, (_, i) => ({
    index: i, originalName: `i${i}.png`, byteSize: 10,
  })));
  const overCount = batchCount.prepareRetry('k2', [{ index: 0, originalName: 'extra.png', byteSize: 10 }], DEFAULT_MAX_BATCH_IMAGES, MAX_BATCH_IMAGE_BYTES);
  assert.equal(overCount.ok, false);
  assert.equal(overCount.limitCheck.reason, 'batch_image_count_exceeded');

  const batchBytes = new ImageAttachmentBatchState();
  batchBytes.registerFiles('k1', [{ index: 0, originalName: 'big.png', byteSize: MAX_BATCH_IMAGE_BYTES - 10 }]);
  const overBytes = batchBytes.prepareRetry('k2', [{ index: 0, originalName: 'too-big.png', byteSize: 20 }], DEFAULT_MAX_BATCH_IMAGES, MAX_BATCH_IMAGE_BYTES);
  assert.equal(overBytes.ok, false);
  assert.equal(overBytes.limitCheck.reason, 'batch_image_bytes_exceeded');
});

test('reconcileWithHost enforces named vs anonymous rules strictly', () => {
  // Named host with unrelated manual image: must NOT confirm or allow submit/skip
  const namedBatch = new ImageAttachmentBatchState();
  namedBatch.recordBaseline(0, []);
  namedBatch.registerFiles('k1', [{ index: 0, originalName: 'target.png', byteSize: 100 }]);
  const namedRec = namedBatch.reconcileWithHost(1, ['manual.jpg']);
  assert.equal(namedRec.mode, 'named');
  assert.equal(namedRec.allConfirmed, false);
  assert.equal(namedRec.skipRetryAttach, false);
  assert.equal(namedBatch.attachmentsReleaseAllowed, false);

  // Anonymous host with existing failure: NO single-file count inference, NO skip
  const anonFail = new ImageAttachmentBatchState();
  anonFail.recordBaseline(0, []);
  const p = anonFail.registerFiles('k1', [{ index: 0, originalName: 'a.png', byteSize: 100 }]);
  anonFail.applyAttachResult(p.itemIds, { success: false, baselineCount: 0, attachedCount: 0 });
  const anonFailRec = anonFail.reconcileWithHost(1, []);
  assert.equal(anonFailRec.mode, 'anonymous-with-failures');
  assert.equal(anonFailRec.shouldRetryReadiness, false);
  assert.equal(anonFailRec.skipRetryAttach, false);

  // Anonymous host with pending only: count signals bounded retry, does NOT mark attached
  const anonPend = new ImageAttachmentBatchState();
  anonPend.recordBaseline(0, []);
  const p2 = anonPend.registerFiles('k1', [{ index: 0, originalName: 'a.png', byteSize: 100 }]);
  const anonPendRec = anonPend.reconcileWithHost(1, []);
  assert.equal(anonPendRec.mode, 'anonymous-pending');
  assert.equal(anonPendRec.shouldRetryReadiness, true);
  assert.equal(anonPendRec.allConfirmed, false);
  assert.equal(anonPend.getItem(p2.itemIds[0])?.status, 'pending');
});

test('close() marks closed BEFORE aborting signal and blocks stale writes', () => {
  const batch = new ImageAttachmentBatchState();
  const id = batch.batchId;
  const planned = batch.registerFiles('k1', [{ index: 0, originalName: 'a.png', byteSize: 100 }]);
  const signal = batch.ensureAbortSignal();
  let closedAtAbort: boolean | null = null;
  signal.addEventListener('abort', () => {
    closedAtAbort = batch.closed;
  });
  batch.close();
  assert.equal(closedAtAbort, true);
  assert.equal(batch.isCurrentAndOpen(id), false);
  assert.equal(batch.attachmentsReleaseAllowed, false);

  // Stale callback, registerFiles, and prepareRetry cannot mutate closed batch
  const res = batch.applyAttachResult(planned.itemIds, { success: true, baselineCount: 0, attachedCount: 1 });
  assert.deepEqual(res.attachedItemIds, []);
  const regClosed = batch.registerFiles('k2', [{ index: 0, originalName: 'b.png', byteSize: 50 }]);
  assert.deepEqual(regClosed.items, []);
  assert.deepEqual(regClosed.itemIds, []);
  assert.equal(batch.getItemsForRetryKey('k2').length, 0);
  const prepClosed = batch.prepareRetry('k1', [{ index: 0, originalName: 'a.png', byteSize: 100 }], 8, MAX_BATCH_IMAGE_BYTES);
  assert.equal(prepClosed.ok, false);
  assert.deepEqual(prepClosed.items, []);
  assert.deepEqual(prepClosed.itemIds, []);
  assert.equal(batch.expectedAddedCount, 1);
  const nextBatch = new ImageAttachmentBatchState();
  assert.ok(nextBatch.batchId > id);
  assert.equal(nextBatch.isCurrentAndOpen(id), false);
  assert.equal(nextBatch.isCurrentAndOpen(nextBatch.batchId), true);
});

test('named host reconcileWithHost skips retry for single late-arriving card via retryItemIds while keeping allConfirmed false', () => {
  const batch = new ImageAttachmentBatchState();
  batch.recordBaseline(0, []);
  const p1 = batch.registerFiles('k1', [{ index: 0, originalName: 'card1.png', byteSize: 100 }]);
  const p2 = batch.registerFiles('k2', [{ index: 0, originalName: 'card2.png', byteSize: 200 }]);
  batch.applyAttachResult(p1.itemIds, { success: false, baselineCount: 0, attachedCount: 0, error: 'fail1' });
  batch.applyAttachResult(p2.itemIds, { success: false, baselineCount: 0, attachedCount: 0, error: 'fail2' });

  // Only card1.png arrived late on host; retrying card1 should skip duplicate attach while batch remains unconfirmed
  const recCard1 = batch.reconcileWithHost(1, ['card1.png'], { markUnmatchedFailed: false, retryItemIds: p1.itemIds });
  assert.equal(recCard1.mode, 'named');
  assert.equal(recCard1.allConfirmed, false);
  assert.equal(recCard1.skipRetryAttach, true);
  assert.equal(batch.getItem(p1.itemIds[0])?.status, 'attached');
  assert.equal(batch.getItem(p2.itemIds[0])?.status, 'failed');
  assert.equal(batch.attachmentsReleaseAllowed, false);

  // Retrying card2 must NOT skip attach because card2.png is still missing
  const recCard2 = batch.reconcileWithHost(1, ['card1.png'], { markUnmatchedFailed: false, retryItemIds: p2.itemIds });
  assert.equal(recCard2.allConfirmed, false);
  assert.equal(recCard2.skipRetryAttach, false);
});
