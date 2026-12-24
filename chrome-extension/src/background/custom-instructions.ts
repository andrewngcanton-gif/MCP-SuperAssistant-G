/**
 * Extension-wide owner for custom-instruction mutations.
 *
 * Every content context sends its migration or semantic preset operation here.
 * Reads, validation, capacity checks, and conditional writes are serialized
 * through one queue with a monotonic revision number.
 */
import { createLogger } from '@extension/shared/lib/logger';
import {
  CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE,
  CUSTOM_INSTRUCTIONS_STORAGE_KEY,
  applyCustomInstructionsOperation,
  resolveInitialCustomInstructions,
  sanitizeCustomInstructionsRecord,
  sanitizeCustomInstructionsValue,
  type CustomInstructionsMutationRequest,
  type CustomInstructionsMutationResponse,
  type CustomInstructionsRecord,
} from '@extension/shared/lib/custom-instructions';

const logger = createLogger('CustomInstructions');

const SUPPORTED_MODES = new Set([
  'migrate',
  'set-enabled',
  'select-preset',
  'create-preset',
  'update-preset',
  'delete-preset',
  'import-presets',
]);

let mutationQueue: Promise<void> = Promise.resolve();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const pending = mutationQueue.then(operation);
  mutationQueue = pending.then(
    () => undefined,
    () => undefined,
  );
  return pending;
}

async function readAuthoritativeRecord(): Promise<CustomInstructionsRecord | null> {
  const result = await chrome.storage.local.get(CUSTOM_INSTRUCTIONS_STORAGE_KEY);
  const raw = result?.[CUSTOM_INSTRUCTIONS_STORAGE_KEY];
  return sanitizeCustomInstructionsRecord(raw);
}

async function mutate(request: CustomInstructionsMutationRequest): Promise<CustomInstructionsMutationResponse> {
  const now = Date.now();
  const existing = await readAuthoritativeRecord();

  if (request.mode === 'migrate') {
    const legacyValue = sanitizeCustomInstructionsValue(request.value);
    if (!legacyValue) {
      return { ok: false, error: 'invalid_request', record: existing };
    }

    // Read and conditionally write in the same serialized operation. If
    // another tab already saved, its record is authoritative and is returned
    // to the migrating context instead of being overwritten.
    const resolution = resolveInitialCustomInstructions(existing, legacyValue, now);

    if (resolution.source === 'chrome') {
      return { ok: true, record: resolution.record, written: false };
    }

    if (!resolution.shouldPersistToChrome || !resolution.record) {
      return { ok: true, record: null, written: false };
    }

    // Migration write intentionally bypasses new capacity limits so historical
    // legacy content is never dropped on upgrade.
    await chrome.storage.local.set({ [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: resolution.record });
    return { ok: true, record: resolution.record, written: true };
  }

  const result = applyCustomInstructionsOperation(existing, request, now);
  if (!result.ok) {
    return { ok: false, error: result.error, record: existing };
  }

  await chrome.storage.local.set({ [CUSTOM_INSTRUCTIONS_STORAGE_KEY]: result.record });
  return {
    ok: true,
    record: result.record,
    written: true,
    ...(result.createdPresetId ? { createdPresetId: result.createdPresetId } : {}),
  };
}

export function handleCustomInstructionsMutation(
  message: unknown,
  sendResponse: (response: CustomInstructionsMutationResponse) => void,
): void {
  const request = message as Partial<CustomInstructionsMutationRequest> | null;
  if (
    !request ||
    typeof request !== 'object' ||
    request.type !== CUSTOM_INSTRUCTIONS_MUTATION_MESSAGE ||
    typeof request.mode !== 'string' ||
    !SUPPORTED_MODES.has(request.mode)
  ) {
    sendResponse({ ok: false, error: 'invalid_request' });
    return;
  }

  enqueue(() => mutate(request as CustomInstructionsMutationRequest))
    .then(response => sendResponse(response))
    .catch(error => {
      // Never log preset names or instruction content; only the failure itself.
      logger.warn(`[CustomInstructions] Mutation (${request.mode}) failed:`, error);
      sendResponse({ ok: false, error: 'storage_error' });
    });
}