export const DEFAULT_MAX_BATCH_IMAGES = 8;
export const MAX_BATCH_IMAGE_BYTES = 12 * 1024 * 1024;

export type ImageItemStatus = 'pending' | 'attached' | 'failed';

export interface ImageFileDescriptor {
  index: number;
  originalName: string;
  byteSize: number;
}

export interface ImageAttachmentItem {
  itemId: string;
  retryKey: string;
  index: number;
  originalName: string;
  targetName: string;
  byteSize: number;
  status: ImageItemStatus;
}

export interface ImageRetryContext {
  retryKey: string;
  invocationId?: string | null;
  cardId?: string;
  callId?: string;
  originHref?: string;
  turnSessionId?: number | null;
  batchId: number;
  batchActive: boolean;
  generation: number;
}

export interface ImageBatchLimitCheckResult {
  ok: boolean;
  reason?: 'batch_image_count_exceeded' | 'batch_image_bytes_exceeded';
  totalCount: number;
  totalBytes: number;
  maxBatchImages: number;
  maxBatchBytes: number;
}

export interface AttachFilesCallResult {
  success: boolean;
  baselineCount: number;
  attachedCount: number;
  error?: string;
}

export interface HostReconciliationResult {
  mode: 'named' | 'anonymous-with-failures' | 'anonymous-pending';
  allConfirmed: boolean;
  confirmedItemIds: string[];
  unconfirmedByRetryKey: Map<string, ImageAttachmentItem[]>;
  shouldRetryReadiness: boolean;
  skipRetryAttach: boolean;
}

export function normalizeImageName(raw: string): string {
  return String(raw || '').trim().toLowerCase();
}

/** Exact match or token bounded by non-[a-z0-9._-] characters. */
export function matchesAttachmentNameToken(hostLabel: string, fileName: string): boolean {
  const h = normalizeImageName(hostLabel);
  const f = normalizeImageName(fileName);
  if (!h || !f) return false;
  if (h === f) return true;
  const escaped = f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9._-])${escaped}(?:$|[^a-z0-9._-])`).test(h);
}

let globalNextBatchId = 1;

export class ImageAttachmentBatchState {
  public readonly batchId: number;
  private _closed = false;
  private _originHref: string | null = null;
  private _sessionId: number | null = null;
  private abortController: AbortController | null = null;
  private _baselineCount: number | null = null;
  private _baselineNames: string[] | null = null;
  private _blocked = false;
  private _untrackedFailure = false;
  private usedNames = new Set<string>();
  private itemsById = new Map<string, ImageAttachmentItem>();
  private itemIdsByRetryKey = new Map<string, string[]>();
  private retryContexts = new Map<string, ImageRetryContext>();
  private nextItemSeq = 1;

  constructor(scope?: { originHref?: string | null; sessionId?: number | null }) {
    this.batchId = globalNextBatchId++;
    this._originHref = scope?.originHref ?? null;
    this._sessionId = scope?.sessionId ?? null;
  }

  public get closed(): boolean {
    return this._closed;
  }

  public get originHref(): string | null {
    return this._originHref;
  }

  public get sessionId(): number | null {
    return this._sessionId;
  }

  public get baselineCount(): number | null {
    return this._baselineCount;
  }

  public get baselineNames(): readonly string[] | null {
    return this._baselineNames;
  }

  public get blocked(): boolean {
    return this._blocked;
  }

  /** Derived count of active (pending or attached) unique items. */
  public get expectedAddedCount(): number {
    let count = 0;
    for (const item of this.itemsById.values()) {
      if (item.status === 'pending' || item.status === 'attached') count++;
    }
    return count;
  }

  /** Derived total byte size of active (pending or attached) unique items. */
  public get effectiveBytes(): number {
    let total = 0;
    for (const item of this.itemsById.values()) {
      if (item.status === 'pending' || item.status === 'attached') total += item.byteSize;
    }
    return total;
  }

  public get hasFailedItems(): boolean {
    if (this._blocked || this._untrackedFailure) return true;
    for (const item of this.itemsById.values()) {
      if (item.status === 'failed') return true;
    }
    return false;
  }

  /**
   * True when the image attachment gate allows releasing a submit.
   * Does NOT represent composer, settings, or session readiness.
   */
  public get attachmentsReleaseAllowed(): boolean {
    if (this._closed || this._blocked || this._untrackedFailure) return false;
    for (const item of this.itemsById.values()) {
      if (item.status === 'failed') return false;
    }
    return true;
  }

  public get size(): number {
    return this.itemsById.size;
  }

  public getItems(): ImageAttachmentItem[] {
    return Array.from(this.itemsById.values());
  }

  public getItem(itemId: string): ImageAttachmentItem | undefined {
    return this.itemsById.get(itemId);
  }

  public getItemsForRetryKey(retryKey: string): ImageAttachmentItem[] {
    const ids = this.itemIdsByRetryKey.get(retryKey);
    if (!ids) return [];
    return ids.map(id => this.itemsById.get(id)).filter((it): it is ImageAttachmentItem => !!it);
  }

  public isCurrentAndOpen(batchId: number): boolean {
    return this.batchId === batchId && !this._closed;
  }

  public setScope(originHref: string | null, sessionId: number | null): void {
    if (this._closed) return;
    this._originHref = originHref;
    this._sessionId = sessionId;
  }

  public migrateScope(nextHref: string): void {
    if (this._closed || !nextHref) return;
    this._originHref = nextHref;
  }

  public ensureAbortSignal(): AbortSignal {
    if (!this.abortController) {
      this.abortController = new AbortController();
    }
    if (this._closed && !this.abortController.signal.aborted) {
      this.abortController.abort();
    }
    return this.abortController.signal;
  }

  /** Hard lifecycle rule: mark closed FIRST, then abort signal. */
  public close(): void {
    this._closed = true;
    if (this.abortController && !this.abortController.signal.aborted) {
      this.abortController.abort();
    }
    for (const ctx of this.retryContexts.values()) {
      ctx.batchActive = false;
    }
  }

  public recordBaseline(count: number, rawNames?: readonly string[] | null): void {
    if (this._closed) return;
    if (this._baselineCount === null) {
      this._baselineCount = count;
    }
    if (this._baselineNames === null && rawNames !== undefined) {
      this._baselineNames = Array.isArray(rawNames)
        ? rawNames.map(normalizeImageName).filter(Boolean)
        : [];
    }
  }

  public setBaselineCount(count: number): void {
    if (this._closed) return;
    this._baselineCount = count;
  }

  public markBlocked(): void {
    if (this._closed) return;
    this._blocked = true;
  }

  public markUntrackedFailure(): void {
    if (this._closed) return;
    this._untrackedFailure = true;
  }

  public setRetryContext(ctx: ImageRetryContext): void {
    this.retryContexts.set(ctx.retryKey, ctx);
  }

  public getRetryContext(retryKey: string): ImageRetryContext | undefined {
    return this.retryContexts.get(retryKey);
  }

  public deleteRetryContext(retryKey: string): void {
    this.retryContexts.delete(retryKey);
  }

  public getFailedRetryKeys(): string[] {
    const keys = new Set<string>();
    for (const item of this.itemsById.values()) {
      if (item.status === 'failed') keys.add(item.retryKey);
    }
    return Array.from(keys);
  }

  public checkLimits(
    incomingCount: number,
    incomingBytes: number,
    maxBatchImages: number = DEFAULT_MAX_BATCH_IMAGES,
    maxBatchBytes: number = MAX_BATCH_IMAGE_BYTES,
  ): ImageBatchLimitCheckResult {
    const totalCount = this.expectedAddedCount + incomingCount;
    const totalBytes = this.effectiveBytes + incomingBytes;
    if (totalCount > maxBatchImages) {
      return { ok: false, reason: 'batch_image_count_exceeded', totalCount, totalBytes, maxBatchImages, maxBatchBytes };
    }
    if (totalBytes > maxBatchBytes) {
      return { ok: false, reason: 'batch_image_bytes_exceeded', totalCount, totalBytes, maxBatchImages, maxBatchBytes };
    }
    return { ok: true, totalCount, totalBytes, maxBatchImages, maxBatchBytes };
  }

  private allocateTargetName(originalName: string): string {
    const lower = originalName.toLowerCase();
    if (!this.usedNames.has(lower)) {
      this.usedNames.add(lower);
      return originalName;
    }
    const dotIdx = originalName.lastIndexOf('.');
    const stem = dotIdx > 0 ? originalName.slice(0, dotIdx) : originalName;
    const ext = dotIdx > 0 ? originalName.slice(dotIdx) : '';
    let seq = 2;
    let candidate = `${stem}-${seq}${ext}`;
    while (this.usedNames.has(candidate.toLowerCase())) {
      seq++;
      candidate = `${stem}-${seq}${ext}`;
    }
    this.usedNames.add(candidate.toLowerCase());
    return candidate;
  }

  /** Register new unique image items with disambiguated target names (no File creation). */
  public registerFiles(
    retryKey: string,
    descriptors: readonly ImageFileDescriptor[],
  ): { items: ImageAttachmentItem[]; itemIds: string[] } {
    if (this._closed) {
      return { items: [], itemIds: [] };
    }
    const items: ImageAttachmentItem[] = [];
    const itemIds: string[] = [];
    const existingIds = this.itemIdsByRetryKey.get(retryKey) ?? [];
    for (const desc of descriptors) {
      const itemId = `b${this.batchId}-i${this.nextItemSeq++}`;
      const targetName = this.allocateTargetName(desc.originalName);
      const item: ImageAttachmentItem = {
        itemId,
        retryKey,
        index: desc.index,
        originalName: desc.originalName,
        targetName,
        byteSize: desc.byteSize,
        status: 'pending',
      };
      this.itemsById.set(itemId, item);
      existingIds.push(itemId);
      items.push(item);
      itemIds.push(itemId);
    }
    this.itemIdsByRetryKey.set(retryKey, existingIds);
    return { items, itemIds };
  }

  /**
   * Resolve retry descriptors against existing stable itemIds (or register new ones if unseen).
   * Only items NOT currently active (i.e. status === 'failed' or newly registered) count as
   * incoming delta in the shared 8-image / 12-MiB limit check.
   */
  public prepareRetry(
    retryKey: string,
    descriptors: readonly ImageFileDescriptor[],
    maxBatchImages: number = DEFAULT_MAX_BATCH_IMAGES,
    maxBatchBytes: number = MAX_BATCH_IMAGE_BYTES,
  ): {
    ok: boolean;
    limitCheck: ImageBatchLimitCheckResult;
    items: ImageAttachmentItem[];
    itemIds: string[];
  } {
    if (this._closed) {
      return {
        ok: false,
        limitCheck: {
          ok: false,
          totalCount: this.expectedAddedCount,
          totalBytes: this.effectiveBytes,
          maxBatchImages,
          maxBatchBytes,
        },
        items: [],
        itemIds: [],
      };
    }
    const existing = this.getItemsForRetryKey(retryKey);
    const usedExistingIds = new Set<string>();
    const resolved: ImageAttachmentItem[] = [];
    let incomingCount = 0;
    let incomingBytes = 0;
    const toCreate: ImageFileDescriptor[] = [];
    const pendingPlan: Array<{ existing?: ImageAttachmentItem; desc: ImageFileDescriptor }> = [];

    for (const desc of descriptors) {
      const normName = normalizeImageName(desc.originalName);
      const matched =
        existing.find(it => !usedExistingIds.has(it.itemId) && it.status === 'failed' && normalizeImageName(it.targetName) === normName) ??
        existing.find(it => !usedExistingIds.has(it.itemId) && it.status === 'failed' && normalizeImageName(it.originalName) === normName) ??
        existing.find(it => !usedExistingIds.has(it.itemId) && (normalizeImageName(it.targetName) === normName || normalizeImageName(it.originalName) === normName)) ??
        (descriptors.length === existing.length
          ? existing.find(it => !usedExistingIds.has(it.itemId) && it.index === desc.index)
          : undefined);
      if (matched) {
        usedExistingIds.add(matched.itemId);
        pendingPlan.push({ existing: matched, desc });
        if (matched.status === 'failed') {
          incomingCount++;
          incomingBytes += matched.byteSize;
        }
      } else {
        pendingPlan.push({ desc });
        toCreate.push(desc);
        incomingCount++;
        incomingBytes += desc.byteSize;
      }
    }

    const limitCheck = this.checkLimits(incomingCount, incomingBytes, maxBatchImages, maxBatchBytes);
    if (!limitCheck.ok) {
      return { ok: false, limitCheck, items: [], itemIds: [] };
    }

    if (toCreate.length > 0) {
      const created = this.registerFiles(retryKey, toCreate);
      let createdCursor = 0;
      for (const entry of pendingPlan) {
        if (entry.existing) {
          resolved.push(entry.existing);
        } else {
          resolved.push(created.items[createdCursor++]);
        }
      }
    } else {
      for (const entry of pendingPlan) {
        if (entry.existing) resolved.push(entry.existing);
      }
    }

    return {
      ok: true,
      limitCheck,
      items: resolved,
      itemIds: resolved.map(it => it.itemId),
    };
  }

  /**
   * Apply the result of an attachFiles() call strictly by the ordered itemIds passed to it.
   * Never infers failures by slicing the original raw array.
   */
  public applyAttachResult(
    itemIds: readonly string[],
    result: AttachFilesCallResult,
  ): { attachedItemIds: string[]; failedItems: ImageAttachmentItem[] } {
    if (this._closed) return { attachedItemIds: [], failedItems: [] };
    if (this._baselineCount === null) {
      this._baselineCount = result.baselineCount;
    }
    const attachedItemIds: string[] = [];
    const failedItems: ImageAttachmentItem[] = [];
    const clampedAttached = Math.max(0, Math.min(result.attachedCount, itemIds.length));

    if (result.success) {
      for (const id of itemIds) {
        const item = this.itemsById.get(id);
        if (!item) continue;
        if (item.status === 'failed') item.status = 'pending';
        attachedItemIds.push(id);
      }
      return { attachedItemIds, failedItems };
    }

    for (let i = 0; i < itemIds.length; i++) {
      const item = this.itemsById.get(itemIds[i]);
      if (!item) continue;
      if (i < clampedAttached) {
        if (item.status === 'failed') item.status = 'pending';
        attachedItemIds.push(item.itemId);
      } else {
        item.status = 'failed';
        failedItems.push(item);
      }
    }
    return { attachedItemIds, failedItems };
  }

  public markAllPendingAttached(): void {
    if (this._closed) return;
    for (const item of this.itemsById.values()) {
      if (item.status === 'pending') item.status = 'attached';
    }
  }

  /**
   * Reconcile batch items against the host's current attachment count and reported names.
   * Strictly enforces the 3 rules:
   *  1) Named host (rawHostNames.length > 0): deduct baselineNames multiset, match by exact/token
   *     boundary (disambiguated targetName only). NEVER override missing names with aggregate count.
   *  2) Anonymous host (rawHostNames.length === 0) with existing failures: NO count inference,
   *     never skip retry attach.
   *  3) Anonymous host with NO failures (all pending): count only signals bounded send-readiness
   *     retry; NEVER marks items attached or skips waitForAttachmentsReady().
   */
  public reconcileWithHost(
    hostCount: number,
    rawHostNames: readonly string[],
    options?: { markUnmatchedFailed?: boolean; retryItemIds?: readonly string[] },
  ): HostReconciliationResult {
    const markUnmatchedFailed = options?.markUnmatchedFailed !== false;
    const normalizedHostNames = Array.isArray(rawHostNames)
      ? rawHostNames.map(normalizeImageName).filter(Boolean)
      : [];
    const unconfirmedByRetryKey = new Map<string, ImageAttachmentItem[]>();
    const confirmedItemIds: string[] = [];

    // Rule 1: Named host
    if (normalizedHostNames.length > 0) {
      const available = normalizedHostNames.slice();
      for (const baseName of this._baselineNames ?? []) {
        const bIdx = available.indexOf(baseName);
        if (bIdx >= 0) available.splice(bIdx, 1);
      }

      const consumeName = (targetName: string, originalName: string): boolean => {
        const t = normalizeImageName(targetName);
        const o = normalizeImageName(originalName);
        const isDisambiguated = Boolean(t && o && t !== o);
        const idx = available.findIndex(hn =>
          isDisambiguated
            ? matchesAttachmentNameToken(hn, t)
            : matchesAttachmentNameToken(hn, t) || matchesAttachmentNameToken(hn, o),
        );
        if (idx >= 0) {
          available.splice(idx, 1);
          return true;
        }
        return false;
      };

      for (const item of this.itemsById.values()) {
        if (item.status === 'attached') {
          confirmedItemIds.push(item.itemId);
          continue;
        }
        if (available.length > 0 && consumeName(item.targetName, item.originalName)) {
          item.status = 'attached';
          confirmedItemIds.push(item.itemId);
        } else {
          if (markUnmatchedFailed) item.status = 'failed';
          const list = unconfirmedByRetryKey.get(item.retryKey) ?? [];
          list.push(item);
          unconfirmedByRetryKey.set(item.retryKey, list);
        }
      }

      const allConfirmed =
        !this._blocked && !this._untrackedFailure && unconfirmedByRetryKey.size === 0 && this.itemsById.size > 0;
      const retryItemsConfirmed =
        Array.isArray(options?.retryItemIds) &&
        options.retryItemIds.length > 0 &&
        options.retryItemIds.every(id => this.itemsById.get(id)?.status === 'attached');
      return {
        mode: 'named',
        allConfirmed,
        confirmedItemIds,
        unconfirmedByRetryKey,
        shouldRetryReadiness: allConfirmed,
        skipRetryAttach: allConfirmed || retryItemsConfirmed,
      };
    }

    // Rule 2: Anonymous host with existing failures (NO count inference, NO skip)
    if (this.hasFailedItems) {
      for (const item of this.itemsById.values()) {
        if (item.status === 'attached') {
          confirmedItemIds.push(item.itemId);
          continue;
        }
        if (markUnmatchedFailed) item.status = 'failed';
        const list = unconfirmedByRetryKey.get(item.retryKey) ?? [];
        list.push(item);
        unconfirmedByRetryKey.set(item.retryKey, list);
      }
      return {
        mode: 'anonymous-with-failures',
        allConfirmed: false,
        confirmedItemIds,
        unconfirmedByRetryKey,
        shouldRetryReadiness: false,
        skipRetryAttach: false,
      };
    }

    // Rule 3: Anonymous host with NO failures (pending only)
    // Count may ONLY signal a bounded send-readiness retry; NEVER mark items attached.
    const baseline = this._baselineCount ?? 0;
    const countSatisfied = this.expectedAddedCount > 0 && hostCount >= baseline + this.expectedAddedCount;
    for (const item of this.itemsById.values()) {
      if (item.status === 'attached') {
        confirmedItemIds.push(item.itemId);
      } else {
        if (!countSatisfied && markUnmatchedFailed) {
          item.status = 'failed';
        }
        const list = unconfirmedByRetryKey.get(item.retryKey) ?? [];
        list.push(item);
        unconfirmedByRetryKey.set(item.retryKey, list);
      }
    }
    return {
      mode: 'anonymous-pending',
      allConfirmed: false,
      confirmedItemIds,
      unconfirmedByRetryKey,
      shouldRetryReadiness: countSatisfied,
      skipRetryAttach: false,
    };
  }
}
