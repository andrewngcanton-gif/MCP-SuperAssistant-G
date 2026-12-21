/**
 * Private in-bundle authority binding CustomEvent detail objects to decoded File[].
 * Keeps File objects, Base64, and Data URLs completely out of CustomEvent.detail, DOM attributes,
 * or page-visible objects.
 */

const attachmentRegistry = new WeakMap<object, File[]>();

export const resultAttachmentAuthority = {
  bind(eventDetail: object, files: File[]): void {
    if (!eventDetail || typeof eventDetail !== 'object' || !Array.isArray(files) || files.length === 0) {
      return;
    }
    attachmentRegistry.set(eventDetail, [...files]);
  },

  consume(eventDetail: object): File[] | null {
    if (!eventDetail || typeof eventDetail !== 'object') {
      return null;
    }
    const files = attachmentRegistry.get(eventDetail);
    if (!files) {
      return null;
    }
    attachmentRegistry.delete(eventDetail);
    return files;
  },
};
