import test from 'node:test';
import assert from 'node:assert/strict';

const loadGuard = async () => {
  if (!(globalThis as any).window) {
    (globalThis as any).window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      location: {
        href: 'https://gemini.google.com/app/123',
        hostname: 'gemini.google.com',
        pathname: '/app/123',
      },
    };
  }
  return (await import('./functionResult')).hasNativeAttachmentInsideHost;
};

interface MockEl {
  className: string;
  src?: string;
  attrs: Record<string, string>;
  closestSelectors: string[];
  matchSelectors: string[];
  getAttribute: (name: string) => string | null;
  closest: (sel: string) => MockEl | null;
  matches: (sel: string) => boolean;
}

function makeEl(opts: {
  className?: string;
  src?: string;
  attrs?: Record<string, string>;
  closestSelectors?: string[];
  matchSelectors?: string[];
}): MockEl {
  const attrs = opts.attrs ?? {};
  const closestSelectors = opts.closestSelectors ?? [];
  const matchSelectors = opts.matchSelectors ?? [];
  const el: MockEl = {
    className: opts.className ?? '',
    src: opts.src,
    attrs,
    closestSelectors,
    matchSelectors,
    getAttribute: (name: string) => (name in attrs ? attrs[name] : null),
    closest: (sel: string) =>
      closestSelectors.some(s => sel.includes(s)) ? el : null,
    matches: (sel: string) =>
      matchSelectors.some(s => sel.includes(s)),
  };
  return el;
}

function makeHost(containers: MockEl[], images: MockEl[]): HTMLElement {
  return {
    querySelectorAll: (sel: string) => {
      if (sel === 'img') return images;
      return containers;
    },
  } as unknown as HTMLElement;
}

test('hasNativeAttachmentInsideHost protects remote https:, blob:, data:image/, native containers, and unknown img nodes', async () => {
  const hasNativeAttachmentInsideHost = await loadGuard();
  assert.equal(
    hasNativeAttachmentInsideHost(makeHost([], [makeEl({ attrs: { src: 'https://lh3.googleusercontent.com/abc123' } })])),
    true,
  );
  assert.equal(
    hasNativeAttachmentInsideHost(makeHost([], [makeEl({ attrs: { src: 'blob:https://gemini.google.com/uuid-1' } })])),
    true,
  );
  assert.equal(
    hasNativeAttachmentInsideHost(makeHost([], [makeEl({ attrs: { src: 'data:image/png;base64,iVBORw0KGgo=' } })])),
    true,
  );
  assert.equal(
    hasNativeAttachmentInsideHost(makeHost([makeEl({ attrs: { 'data-testid': 'attachment-preview' } })], [])),
    true,
  );
  // Unclassifiable img (no src, no avatar class) -> conservative protect
  assert.equal(
    hasNativeAttachmentInsideHost(makeHost([], [makeEl({ attrs: { alt: 'chart' } })])),
    true,
  );
});

test('hasNativeAttachmentInsideHost ignores extension-created images and identifiable avatars/small icons', async () => {
  const hasNativeAttachmentInsideHost = await loadGuard();
  assert.equal(
    hasNativeAttachmentInsideHost(
      makeHost([], [makeEl({ attrs: { 'data-mcp-extension-image': '1', src: 'blob:https://gemini.google.com/ext-1' } })]),
    ),
    false,
  );
  assert.equal(
    hasNativeAttachmentInsideHost(
      makeHost([], [makeEl({ className: 'user-avatar', attrs: { src: 'https://lh3.googleusercontent.com/avatar' } })]),
    ),
    false,
  );
  assert.equal(
    hasNativeAttachmentInsideHost(
      makeHost(
        [],
        [makeEl({ attrs: { width: '16', height: '16', src: 'https://example.com/icon.png' }, closestSelectors: ['button'] })],
      ),
    ),
    false,
  );
  assert.equal(hasNativeAttachmentInsideHost(makeHost([], [])), false);
});

test('hasNativeAttachmentInsideHost ignores extension image containers and folded-mount descendants', async () => {
  const hasNativeAttachmentInsideHost = await loadGuard();
  assert.equal(
    hasNativeAttachmentInsideHost(
      makeHost([makeEl({ matchSelectors: ['[data-mcp-extension-image="1"]'] })], []),
    ),
    false,
  );
  assert.equal(
    hasNativeAttachmentInsideHost(
      makeHost([makeEl({ closestSelectors: ['data-mcp-folded-mount'] })], []),
    ),
    false,
  );
  assert.equal(
    hasNativeAttachmentInsideHost(
      makeHost([], [makeEl({ attrs: { src: 'https://example.com/x.png' }, closestSelectors: ['data-mcp-folded-mount'] })]),
    ),
    false,
  );
});
