import { CONFIG } from '../core/config';
import { rememberAistudioRenderedChunk } from '../provenance/aistudioTurnGate';
import {
  GEMINI_USER_PROMPT_CONTENT_SELECTOR,
  isGeminiNonDestructiveUserPromptContent,
} from '../provenance/geminiDom';
import { isGeminiHost } from '../provenance/geminiTurnGate';
import { applyThemeClass } from '../utils/themeDetector';
import { createLogger } from '@extension/shared/lib/logger';
import { bindI18nDomSync, setI18nAttr, setI18nText, type MessageKey } from '@extension/shared';

// State management for rendered elements

const logger = createLogger('FunctionResultRenderer');
if (typeof document !== 'undefined') {
  bindI18nDomSync(document);
}

export const processedResultElements = new WeakSet<HTMLElement>();
export const renderedFunctionResults = new Map<string, HTMLDivElement>();
export const FOLDED_MOUNT_ATTR = 'data-mcp-folded-mount';

interface MountedFoldRecord {
  blockId: string;
  mountNode: HTMLElement;
  card: HTMLDivElement;
  signature: string;
  nonDestructive: boolean;
  savedDisplay: string;
  savedDisplayPriority: string;
}

const mountedResultFolds = new WeakMap<HTMLElement, MountedFoldRecord>();
const mountNodeOwners = new WeakMap<HTMLElement, HTMLElement>();

const FUNCTION_RESULT_PAIR_RE = /<function_result\b[^>]*>[\s\S]*?<\/function_result>/;
const FUNCTION_RESULT_OPEN_RE = /<function_result\b[^>]*>/;
const FUNCTION_RESULT_BLOCK_OPEN_RE = /(?:^|\r?\n|---|<\/function_result>[ \t]*)<function_result\b([^>]*)>/g;
const FUNCTION_RESULT_CLOSE_TAG = '</function_result>';

// Genuine MCP SuperAssistant instruction / context headers. Plain `<system>` tags in
// ordinary user prompts or inside `<function_result>` outputs must not trigger folding.
const SUPERASSISTANT_SYSTEM_CONTEXT_RE =
  /\[SuperAssistant tools\b[^\]]*\]|\[SuperAssistant Operational Instructions\]|\[Start Fresh Session from here\]|\[(?:MCP )?SuperAssistant browser tools\b[^\]]*\]|<system>\s*You (?:have real tools via MCP SuperAssistant|are SuperAssistant)\b/i;

const SUPERASSISTANT_REMINDER_RE = /\[MCP SuperAssistant reminder\]/;

const SYSTEM_MESSAGE_SPLIT_RE =
  /\[SuperAssistant tools\b[^\]]*\]|\[SuperAssistant Operational Instructions\]|\[Start Fresh Session from here\]|\[MCP SuperAssistant reminder\]|\[(?:MCP )?SuperAssistant browser tools\b[^\]]*\]|<system>\s*You (?:have real tools via MCP SuperAssistant|are SuperAssistant)\b/i;

/**
 * Strip everything from the first `<function_result ...>` through the last `</function_result>`
 * so system/reminder markers quoted inside tool outputs never misclassify a tool-result bubble
 * as an MCP SuperAssistant system message. Real recovery payloads place instructions BEFORE the
 * first `<function_result>` (outside this span) and continue to match.
 */
const stripFunctionResultSpan = (text: string): string => {
  const openMatch = FUNCTION_RESULT_OPEN_RE.exec(text);
  if (!openMatch) return text;
  const closeIdx = text.lastIndexOf(FUNCTION_RESULT_CLOSE_TAG);
  if (closeIdx < openMatch.index + openMatch[0].length) return text;
  return `${text.slice(0, openMatch.index)}\n${text.slice(closeIdx + FUNCTION_RESULT_CLOSE_TAG.length)}`;
};

/**
 * Extract `<function_result>` blocks by closing each block at the last `</function_result>` before
 * the next top-level block opener (or end of message), so a literal `</function_result>` quoted in
 * searched source code does not truncate the trailing output.
 */
interface ParsedFunctionResult {
  callId?: string;
  body: string;
  tagStart: number;
  tagEnd: number;
}

const parseFunctionResults = (text: string): ParsedFunctionResult[] => {
  const openers: Array<{ tagStart: number; bodyStart: number; attributes: string }> = [];
  for (const match of text.matchAll(FUNCTION_RESULT_BLOCK_OPEN_RE)) {
    const tagOffset = match[0].indexOf('<function_result');
    openers.push({
      tagStart: match.index! + tagOffset,
      bodyStart: match.index! + match[0].length,
      attributes: match[1] ?? '',
    });
  }
  const first = FUNCTION_RESULT_OPEN_RE.exec(text);
  if (first && (openers.length === 0 || first.index < openers[0].tagStart)) {
    const firstBodyStart = first.index + first[0].length;
    const closedBeforeNext =
      openers.length === 0 ||
      text.lastIndexOf(
        FUNCTION_RESULT_CLOSE_TAG,
        openers[0].tagStart - FUNCTION_RESULT_CLOSE_TAG.length,
      ) >= firstBodyStart;
    if (closedBeforeNext) {
      openers.unshift({
        tagStart: first.index,
        bodyStart: firstBodyStart,
        attributes: first[0].slice('<function_result'.length, -1),
      });
    }
  }
  if (openers.length === 0) return [];

  const results: ParsedFunctionResult[] = [];
  let i = 0;
  while (i < openers.length) {
    const current = openers[i];
    let next = i + 1;
    let closeIdx = -1;
    while (next < openers.length) {
      const candidateClose = text.lastIndexOf(
        FUNCTION_RESULT_CLOSE_TAG,
        openers[next].tagStart - FUNCTION_RESULT_CLOSE_TAG.length,
      );
      if (candidateClose >= current.bodyStart) {
        closeIdx = candidateClose;
        break;
      }
      next++;
    }
    if (next === openers.length) {
      const lastClose = text.lastIndexOf(FUNCTION_RESULT_CLOSE_TAG);
      if (lastClose >= current.bodyStart) closeIdx = lastClose;
    }
    if (closeIdx < current.bodyStart) {
      i++;
      continue;
    }
    results.push({
      callId: /\bcall_id="([^"]*)"/.exec(current.attributes)?.[1],
      body: text.slice(current.bodyStart, closeIdx).trim(),
      tagStart: current.tagStart,
      tagEnd: closeIdx + FUNCTION_RESULT_CLOSE_TAG.length,
    });
    i = next;
  }
  return results;
};

const extractLeadingUserText = (content: string, payloadStartIdx: number): string => {
  if (payloadStartIdx <= 0) return '';
  const beforePayload = content.slice(0, payloadStartIdx);
  let sepStart = -1;
  for (const match of beforePayload.matchAll(/(?:^|\r?\n)[ \t]*---+[ \t]*(?:\r?\n|$)/g)) {
    sepStart = match.index!;
  }
  const splitIdx = sepStart >= 0 ? sepStart : payloadStartIdx;
  const rawUserText = splitIdx > 0 ? content.slice(0, splitIdx).trim() : '';
  return /^---+$/.test(rawUserText) ? '' : rawUserText;
};

const hasInterleavedUserText = (content: string, results: ParsedFunctionResult[]): boolean => {
  for (let i = 0; i < results.length - 1; i++) {
    const gap = content.slice(results[i].tagEnd, results[i + 1].tagStart);
    const cleanedGap = gap.replace(/(?:^|\r?\n)[ \t]*---+[ \t]*(?:\r?\n|$)/g, '\n').trim();
    if (cleanedGap && !/^---+$/.test(cleanedGap)) {
      return true;
    }
  }
  return false;
};

const extractTrailingUserText = (content: string, payloadEndIdx: number): string => {
  if (payloadEndIdx >= content.length) return '';
  const afterPayload = content.slice(payloadEndIdx).replace(/^\s*---+[ \t]*(?:\r?\n|$)/, '');
  const trimmed = afterPayload.trim();
  return /^---+$/.test(trimmed) ? '' : trimmed;
};

/**
 * Common interface for expandable content configuration
 */
interface ExpandableConfig {
  blockId: string;
  className: string;
  headerKey: MessageKey;
  expandTitleKey: MessageKey;
  collapseTitleKey: MessageKey;
  callId?: string;
}

/**
 * Creates a themed content area with consistent styling
 */
const createThemedContentArea = (className: string): HTMLDivElement => {
  const contentArea = document.createElement('div');
  contentArea.className = className;
  contentArea.style.width = '100%';
  contentArea.style.boxSizing = 'border-box';
  contentArea.style.whiteSpace = 'pre-wrap';
  contentArea.style.wordBreak = 'break-word';

  return contentArea;
};

/**
 * Creates an expandable content wrapper with consistent styling
 */
const createExpandableContent = (): HTMLDivElement => {
  const expandableContent = document.createElement('div');
  expandableContent.className = 'expandable-content';
  expandableContent.style.overflow = 'hidden';
  expandableContent.style.maxHeight = '0px';
  expandableContent.style.opacity = '0';
  expandableContent.style.padding = '0 12px';
  expandableContent.style.width = '100%';
  expandableContent.style.boxSizing = 'border-box';
  expandableContent.style.transition = 'all 0.25s cubic-bezier(0.4, 0, 0.2, 1)';
  return expandableContent;
};

/**
 * Creates a header with expand/collapse functionality
 */
const createExpandableHeader = (
  config: ExpandableConfig,
): { header: HTMLDivElement; expandButton: HTMLButtonElement } => {
  const header = document.createElement('div');
  header.className = config.className.includes('system') ? 'function-name system-header' : 'function-name';

  // Create left section
  const leftSection = document.createElement('div');
  leftSection.className = 'function-name-left';

  const nameText = document.createElement('div');
  nameText.className = 'function-name-text';
  setI18nText(nameText, config.headerKey);
  leftSection.appendChild(nameText);

  // Create right section
  const rightSection = document.createElement('div');
  rightSection.className = 'function-name-right';

  // Add call ID if available (for function results)
  if (config.callId) {
    const callIdElement = document.createElement('div');
    callIdElement.className = 'call-id';
    callIdElement.textContent = config.callId;
    rightSection.appendChild(callIdElement);
  }

  // Create expand button
  const expandButton = document.createElement('button');
  expandButton.className = 'expand-button';
  expandButton.innerHTML = `
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path d="M8 10l4 4 4-4" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
    </svg>
  `;
  setI18nAttr(expandButton, 'title', config.expandTitleKey);
  rightSection.appendChild(expandButton);

  header.appendChild(leftSection);
  header.appendChild(rightSection);

  return { header, expandButton };
};

/**
 * Sets up expand/collapse functionality for a container
 */
const setupExpandCollapse = (
  container: HTMLDivElement,
  expandableContent: HTMLDivElement,
  expandButton: HTMLButtonElement,
  config: ExpandableConfig,
): void => {
  expandButton.onclick = e => {
    e.preventDefault();
    e.stopPropagation();

    const isCurrentlyExpanded = container.classList.contains('expanded');
    const expandIcon = expandButton.querySelector('svg path');

    if (isCurrentlyExpanded) {
      // Collapse
      container.classList.remove('expanded');

      // Get current computed height including padding
      const currentHeight = expandableContent.scrollHeight;
      expandableContent.style.maxHeight = currentHeight + 'px';
      expandableContent.offsetHeight; // Force reflow

      requestAnimationFrame(() => {
        expandableContent.style.maxHeight = '0px';
        expandableContent.style.opacity = '0';
        expandableContent.style.paddingTop = '0';
        expandableContent.style.paddingBottom = '0';

        if (expandIcon) {
          expandIcon.setAttribute('d', 'M8 10l4 4 4-4');
        }
        setI18nAttr(expandButton, 'title', config.expandTitleKey);
      });
    } else {
      // Expand
      container.classList.add('expanded');
      expandableContent.style.display = 'block';
      expandableContent.style.maxHeight = '0px';
      expandableContent.style.opacity = '0';
      expandableContent.style.paddingTop = '0';
      expandableContent.style.paddingBottom = '0';

      // Calculate target height with padding
      const targetHeight = expandableContent.scrollHeight + 24; // 12px top + 12px bottom padding

      requestAnimationFrame(() => {
        expandableContent.style.maxHeight = targetHeight + 'px';
        expandableContent.style.opacity = '1';
        expandableContent.style.paddingTop = '12px';
        expandableContent.style.paddingBottom = '12px';

        if (expandIcon) {
          expandIcon.setAttribute('d', 'M16 14l-4-4-4 4');
        }
        setI18nAttr(expandButton, 'title', config.collapseTitleKey);
      });
    }
  };
};

/**
 * Creates the container for a result or system message card.
 */
const createCardContainer = (className: string, blockId: string): HTMLDivElement => {
  const container = document.createElement('div');
  container.className = className;
  container.setAttribute('data-block-id', blockId);
  container.style.width = '100%';
  container.style.boxSizing = 'border-box';
  return container;
};

/**
 * Replaces the content of a block with new content
 */
const replaceBlockContent = (block: HTMLElement, newContent: HTMLElement): void => {
  rememberAistudioRenderedChunk(block, newContent);
  while (block.firstChild) {
    block.removeChild(block.firstChild);
  }
  block.appendChild(newContent);
};

const isNonDestructiveHost = (block: HTMLElement): boolean =>
  isGeminiHost() && isGeminiNonDestructiveUserPromptContent(block);

const deleteRenderedCardIdsIn = (root: Element): void => {
  const directId = root.getAttribute('data-block-id');
  if (directId) renderedFunctionResults.delete(directId);
  root.querySelectorAll('[data-block-id]').forEach(el => {
    const id = el.getAttribute('data-block-id');
    if (id) renderedFunctionResults.delete(id);
  });
};

const unmountNonDestructiveFold = (block: HTMLElement): void => {
  const existing = mountedResultFolds.get(block);
  if (!existing || !existing.nonDestructive) return;
  if (existing.mountNode.isConnected) {
    existing.mountNode.remove();
  }
  renderedFunctionResults.delete(existing.blockId);
  mountNodeOwners.delete(existing.mountNode);
  if (existing.savedDisplay) {
    block.style.setProperty('display', existing.savedDisplay, existing.savedDisplayPriority);
  } else {
    block.style.removeProperty('display');
  }
  mountedResultFolds.delete(block);
  processedResultElements.delete(block);
};

const cleanupOrphanedMountsInParent = (parent: ParentNode | null): void => {
  if (!parent || !('children' in parent)) return;
  for (const child of Array.from(parent.children)) {
    if (!(child instanceof HTMLElement) || child.getAttribute(FOLDED_MOUNT_ATTR) !== '1') continue;
    const owner = mountNodeOwners.get(child);
    const active = owner ? mountedResultFolds.get(owner) : undefined;
    if (!owner || !owner.isConnected || owner.parentNode !== parent || active?.mountNode !== child) {
      deleteRenderedCardIdsIn(child);
      mountNodeOwners.delete(child);
      child.remove();
    }
  }
};

/**
 * Remove any orphaned non-destructive sibling cards whose React-managed host
 * container was unmounted or moved.
 */
export const cleanupOrphanedFoldedMounts = (root: ParentNode = document): void => {
  if (typeof document === 'undefined') return;
  root.querySelectorAll<HTMLElement>(`[${FOLDED_MOUNT_ATTR}="1"]`).forEach(mount => {
    const owner = mountNodeOwners.get(mount);
    const active = owner ? mountedResultFolds.get(owner) : undefined;
    if (!owner || !owner.isConnected || owner.parentNode !== mount.parentNode || active?.mountNode !== mount) {
      deleteRenderedCardIdsIn(mount);
      mountNodeOwners.delete(mount);
      mount.remove();
    }
  });
};

/**
 * Clean up non-destructive fold records and orphaned sibling cards when the host
 * removes a user-prompt-content container (or an enclosing conversation turn).
 */
export const releaseRemovedFoldedHost = (removedRoot: Element): void => {
  const releaseSingle = (host: HTMLElement): void => {
    const rec = mountedResultFolds.get(host);
    if (!rec) return;
    if (rec.nonDestructive) {
      if (rec.mountNode.isConnected) {
        rec.mountNode.remove();
      }
      if (rec.savedDisplay) {
        host.style.setProperty('display', rec.savedDisplay, rec.savedDisplayPriority);
      } else {
        host.style.removeProperty('display');
      }
    }
    renderedFunctionResults.delete(rec.blockId);
    mountNodeOwners.delete(rec.mountNode);
    mountedResultFolds.delete(host);
    processedResultElements.delete(host);
  };

  if (removedRoot instanceof HTMLElement) {
    if (mountedResultFolds.has(removedRoot)) {
      releaseSingle(removedRoot);
    }
    if (removedRoot.getAttribute(FOLDED_MOUNT_ATTR) === '1') {
      deleteRenderedCardIdsIn(removedRoot);
    }
  }
  removedRoot.querySelectorAll<HTMLElement>(GEMINI_USER_PROMPT_CONTENT_SELECTOR).forEach(host => {
    if (mountedResultFolds.has(host)) {
      releaseSingle(host);
    }
  });
  removedRoot.querySelectorAll<HTMLElement>(`[${FOLDED_MOUNT_ATTR}="1"]`).forEach(mount => {
    deleteRenderedCardIdsIn(mount);
  });
};


const NATIVE_ATTACHMENT_CONTAINER_SELECTOR = [
  '.file-preview',
  '.xap-filed-upload-preview',
  '.attachment-preview',
  'uploader-file-preview',
  'file-preview-container',
  'ms-prompt-media',
  'ms-image-chunk',
  'ms-media-chip',
  'ms-uploaded-file',
  '[data-test-id*="attachment"]',
  '[data-testid*="attachment"]',
  '[data-test-id*="file-preview"]',
  '[data-testid*="file-preview"]',
  '[data-test-id*="image-preview"]',
  '[data-testid*="image-preview"]',
  '[data-test-id*="uploaded-image"]',
  '[data-testid*="uploaded-image"]',
].join(', ');

const AVATAR_OR_ICON_HINT_RE = /\b(avatar|profile|user-icon|user-avatar|account-icon|emoji|favicon|badge-icon|toolbar-icon|button-icon)\b/i;

function isLikelyAvatarOrSmallIcon(img: HTMLImageElement): boolean {
  const hints = [
    img.className,
    img.getAttribute('alt') || '',
    img.getAttribute('aria-label') || '',
    img.getAttribute('data-testid') || '',
    img.getAttribute('data-test-id') || '',
    img.closest('[data-testid], [data-test-id], [aria-label]')?.getAttribute('data-testid') || '',
    img.closest('[data-testid], [data-test-id], [aria-label]')?.getAttribute('data-test-id') || '',
    img.closest('[aria-label]')?.getAttribute('aria-label') || '',
  ].join(' ');
  if (AVATAR_OR_ICON_HINT_RE.test(hints)) {
    return true;
  }
  const wAttr = Number(img.getAttribute('width') || 0);
  const hAttr = Number(img.getAttribute('height') || 0);
  const explicitSmall = (wAttr > 0 && wAttr <= 32) || (hAttr > 0 && hAttr <= 32);
  if (explicitSmall && img.closest('button, .avatar, .profile, [role="button"]')) {
    return true;
  }
  return false;
}

/**
 * Returns true when a user bubble contains native attachments or images that must never be
 * hidden, moved, or replaced by folding. Covers blob:, data:image/, and remote http(s): images
 * (e.g. lh3.googleusercontent.com after page reload). Excludes extension-created images
 * ([data-mcp-extension-image="1"]) and reliably identifiable avatars/small icons.
 * Defaults conservatively to true (protect) when an image cannot be reliably classified.
 */
export const hasNativeAttachmentInsideHost = (block: HTMLElement): boolean => {
  if (!block) return false;

  const containers = block.querySelectorAll<HTMLElement>(NATIVE_ATTACHMENT_CONTAINER_SELECTOR);
  for (const el of containers) {
    if (el.closest(`[${FOLDED_MOUNT_ATTR}]`)) continue;
    if (el.matches('[data-mcp-extension-image="1"]') || el.closest('[data-mcp-extension-image="1"]')) continue;
    return true;
  }

  const images = block.querySelectorAll<HTMLImageElement>('img');
  for (const img of images) {
    if (img.getAttribute('data-mcp-extension-image') === '1') continue;
    if (img.closest('[data-mcp-extension-image="1"]')) continue;
    if (img.closest(`[${FOLDED_MOUNT_ATTR}]`)) continue;

    const src = (img.getAttribute('src') || img.src || '').trim().toLowerCase();
    if (isLikelyAvatarOrSmallIcon(img)) {
      continue;
    }
    if (
      src.startsWith('blob:') ||
      src.startsWith('data:image/') ||
      src.startsWith('https://') ||
      src.startsWith('http://')
    ) {
      return true;
    }
    // Unclassifiable img element -> conservative protection (skip folding).
    return true;
  }

  return false;
};

const mountFoldedBlock = (
  block: HTMLElement,
  mountNode: HTMLElement,
  card: HTMLDivElement,
  blockId: string,
  signature: string,
  trackInRenderedMap: boolean,
): boolean => {
  if (hasNativeAttachmentInsideHost(block)) {
    return false;
  }
  const nonDestructive = isNonDestructiveHost(block);
  if (nonDestructive) {
    const parent = block.parentNode;
    if (!parent) return false;
    cleanupOrphanedMountsInParent(parent);

    const existing = mountedResultFolds.get(block);
    const savedDisplay = existing ? existing.savedDisplay : block.style.getPropertyValue('display');
    const savedDisplayPriority = existing
      ? existing.savedDisplayPriority
      : block.style.getPropertyPriority('display');

    if (existing) {
      if (existing.mountNode.isConnected) {
        existing.mountNode.remove();
      }
      renderedFunctionResults.delete(existing.blockId);
      mountNodeOwners.delete(existing.mountNode);
    }

    if (CONFIG.useHostTheme) {
      applyThemeClass(card, block);
    }

    block.style.setProperty('display', 'none', 'important');
    mountNode.setAttribute(FOLDED_MOUNT_ATTR, '1');
    mountNodeOwners.set(mountNode, block);
    parent.insertBefore(mountNode, block.nextSibling);

    mountedResultFolds.set(block, {
      blockId,
      mountNode,
      card,
      signature,
      nonDestructive: true,
      savedDisplay,
      savedDisplayPriority,
    });
    processedResultElements.add(block);
    if (trackInRenderedMap) {
      renderedFunctionResults.set(blockId, card);
    }
    return true;
  }

  block.setAttribute('data-block-id', blockId);
  if (CONFIG.useHostTheme) {
    applyThemeClass(card, block);
  }
  replaceBlockContent(block, mountNode);
  mountedResultFolds.set(block, {
    blockId,
    mountNode,
    card,
    signature,
    nonDestructive: false,
    savedDisplay: '',
    savedDisplayPriority: '',
  });
  processedResultElements.add(block);
  if (trackInRenderedMap) {
    renderedFunctionResults.set(blockId, card);
  }
  return true;
};

/**
 * Builds a system or reminder card along with optional leading user prompt text.
 */
const buildSystemMessageMount = (
  userText: string,
  systemBody: string,
  isReminder: boolean,
): { blockId: string; card: HTMLDivElement; mountNode: HTMLElement } => {
  const blockId = `system-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  const systemContainer = createCardContainer('function-block system-message-container', blockId);

  const config: ExpandableConfig = {
    blockId,
    className: 'system-message-container',
    headerKey: isReminder ? 'chips.mcpReminder' : 'card.systemContextTitle',
    expandTitleKey: 'card.expandSystemMsg',
    collapseTitleKey: 'card.collapseSystemMsg',
  };

  const { header, expandButton } = createExpandableHeader(config);
  const expandableContent = createExpandableContent();
  const contentArea = createThemedContentArea('param-value system-message-content');

  contentArea.style.whiteSpace = 'pre-wrap';
  contentArea.style.wordBreak = 'break-word';
  contentArea.style.overflowWrap = 'break-word';
  contentArea.style.fontFamily =
    'var(--font-system), -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  contentArea.textContent = systemBody;
  expandableContent.appendChild(contentArea);

  setupExpandCollapse(systemContainer, expandableContent, expandButton, config);
  header.onclick = expandButton.onclick;

  systemContainer.appendChild(header);
  systemContainer.appendChild(expandableContent);

  if (userText) {
    const wrapper = document.createElement('div');
    const text = document.createElement('div');
    text.className = 'system-message-user-text';
    text.textContent = userText;
    wrapper.append(text, systemContainer);
    return { blockId, card: systemContainer, mountNode: wrapper };
  }
  return { blockId, card: systemContainer, mountNode: systemContainer };
};

/**
 * Builds a tool result card along with optional leading and/or trailing user prompt text.
 */
const buildFunctionResultMount = (
  leadingUserText: string,
  trailingUserText: string,
  results: ParsedFunctionResult[],
): { blockId: string; card: HTMLDivElement; mountNode: HTMLElement } => {
  const blockId = `result-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  const config: ExpandableConfig = {
    blockId,
    className: 'function-result-container',
    headerKey: 'card.toolResultTitle',
    expandTitleKey: 'card.expandToolResult',
    collapseTitleKey: 'card.collapseToolResult',
    callId: results.length === 1 ? results[0].callId : undefined,
  };

  const contentArea = createThemedContentArea('param-value function-result-content');
  if (results.length === 1) {
    renderFunctionResultContent(results[0].body, contentArea);
  } else {
    for (const { callId, body } of results) {
      const section = document.createElement('div');
      if (contentArea.childElementCount > 0) section.style.marginTop = '12px';
      renderFunctionResultContent(body, section);
      if (callId) {
        const label = document.createElement('div');
        label.className = 'call-id';
        label.textContent = callId;
        section.prepend(label);
      }
      contentArea.appendChild(section);
    }
  }

  const resultContainer = createExpandableBlock(config, contentArea);
  if (leadingUserText || trailingUserText) {
    const wrapper = document.createElement('div');
    if (leadingUserText) {
      const leadingEl = document.createElement('div');
      leadingEl.className = 'function-result-user-text';
      leadingEl.textContent = leadingUserText;
      wrapper.appendChild(leadingEl);
    }
    wrapper.appendChild(resultContainer);
    if (trailingUserText) {
      const trailingEl = document.createElement('div');
      trailingEl.className = 'function-result-user-text';
      trailingEl.textContent = trailingUserText;
      wrapper.appendChild(trailingEl);
    }
    return { blockId, card: resultContainer, mountNode: wrapper };
  }
  return { blockId, card: resultContainer, mountNode: resultContainer };
};

/**
 * Renders different content types in the function result
 */
const renderFunctionResultContent = (resultContent: string, contentArea: HTMLDivElement): void => {
  try {
    const jsonResult = JSON.parse(resultContent);

    // If it's JSON and has content array, render it properly
    if (jsonResult && jsonResult.content && Array.isArray(jsonResult.content)) {
      // Render each content item
      jsonResult.content.forEach((item: any) => {
        if (item.type === 'text') {
          const textDiv = document.createElement('div');
          textDiv.className = 'function-result-text';
          textDiv.style.margin = '0 0 10px 0';
          textDiv.style.whiteSpace = 'pre-wrap';
          textDiv.style.wordBreak = 'break-word';
          textDiv.textContent = item.text;
          contentArea.appendChild(textDiv);
        } else if (item.type === 'image' && item.url) {
          const imgContainer = document.createElement('div');
          imgContainer.className = 'function-result-image';
          imgContainer.style.margin = '10px 0';

          const img = document.createElement('img');
          img.src = item.url;
          img.alt = item.alt || 'Image';
          img.style.maxWidth = '100%';
          img.style.borderRadius = '4px';

          imgContainer.appendChild(img);
          contentArea.appendChild(imgContainer);
        } else if (item.type === 'code' && item.code) {
          const codeContainer = document.createElement('div');
          codeContainer.className = 'function-result-code';
          codeContainer.style.margin = '10px 0';
          codeContainer.style.backgroundColor = 'rgba(0, 0, 0, 0.05)';
          codeContainer.style.borderRadius = '4px';
          codeContainer.style.padding = '10px';

          const pre = document.createElement('pre');
          pre.style.margin = '0';
          pre.style.whiteSpace = 'pre-wrap';
          pre.style.wordBreak = 'break-word';
          pre.style.fontFamily = 'monospace';
          pre.textContent = item.code;

          codeContainer.appendChild(pre);
          contentArea.appendChild(codeContainer);
        } else {
          // For unknown types, just render as JSON
          const unknownDiv = document.createElement('div');
          unknownDiv.className = 'function-result-unknown';
          unknownDiv.style.margin = '5px 0';
          unknownDiv.style.fontFamily = 'monospace';
          unknownDiv.style.fontSize = '12px';
          unknownDiv.textContent = JSON.stringify(item, null, 2);
          contentArea.appendChild(unknownDiv);
        }
      });
    } else {
      // If it's JSON but not in the expected format, format it nicely
      const pre = document.createElement('pre');
      pre.style.margin = '0';
      pre.style.whiteSpace = 'pre-wrap';
      pre.style.wordBreak = 'break-word';
      pre.style.fontFamily = 'monospace';
      pre.textContent = JSON.stringify(jsonResult, null, 2);
      contentArea.appendChild(pre);
    }
  } catch (e) {
    // If not JSON, just display as text with proper line breaks
    contentArea.style.whiteSpace = 'pre-wrap';
    contentArea.style.wordBreak = 'break-word';
    contentArea.textContent = resultContent;
  }
};

/**
 * Creates a complete expandable block with header and content
 */
const createExpandableBlock = (config: ExpandableConfig, contentArea: HTMLDivElement): HTMLDivElement => {
  const container = createCardContainer('function-block ' + config.className, config.blockId);
  const { header, expandButton } = createExpandableHeader(config);
  const expandableContent = createExpandableContent();

  expandableContent.appendChild(contentArea);
  setupExpandCollapse(container, expandableContent, expandButton, config);
  header.onclick = expandButton.onclick;

  container.appendChild(header);
  container.appendChild(expandableContent);

  return container;
};

/**
 * Only explicit hiding counts: `hidden`, `aria-hidden="true"`, `display:none`,
 * `visibility:hidden|collapse`, `opacity:0`. Layout size is not used because an
 * element may simply not be laid out yet, and dropping it would lose text.
 */
const isExplicitlyHidden = (element: HTMLElement, boundary: HTMLElement): boolean => {
  const view = element.ownerDocument?.defaultView ?? null;

  for (let node: HTMLElement | null = element; node && node !== boundary; node = node.parentElement) {
    if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return true;
    if (!view) continue;
    const style = view.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') return true;
    if (style.opacity !== '' && Number(style.opacity) === 0) return true;
  }

  return false;
};

// Compare complete sibling result bodies at their original location. Preserve all
// other text nodes and whitespace, including results elsewhere in the bubble.
const readGeminiResultText = (node: Node, bubble: HTMLElement): string => {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? '';
  if (!(node instanceof Element)) return '';
  if (node.tagName === 'BR') return '\n';
  if (node.childElementCount === 0) return node.textContent ?? '';

  const children = Array.from(node.childNodes, child => ({ child, text: readGeminiResultText(child, bubble) }));
  const groups = new Map<string, HTMLElement[]>();
  for (const { child, text } of children) {
    if (!(child instanceof HTMLElement) || !FUNCTION_RESULT_PAIR_RE.test(text)) continue;
    const key = text.trim();
    const group = groups.get(key);
    if (group) group.push(child);
    else groups.set(key, [child]);
  }

  const mirrors = new Set<Node>();
  // Gemini's accessibility heading repeats the whole message (with a localized speaker
  // prefix). Its visible counterpart is split across paragraphs, not a single sibling.
  const readerLabel = node.matches('.query-text')
    ? node.querySelector(':scope > .screen-reader-user-query-label')
    : null;
  if (readerLabel) {
    const lines = children.filter(({ child }) => child instanceof Element && child.matches('.query-text-line'));
    const body = lines.map(({ text }) => text === '\n' ? '' : text).join('\n').trim();
    const labelText = readerLabel.textContent?.trimEnd() ?? '';
    const labelResults = labelText.match(/<function_result\b[\s\S]*/)?.[0];
    const visibleResults = body.match(/<function_result\b[\s\S]*/)?.[0];
    const bodyHasSystemOrReminder =
      SUPERASSISTANT_SYSTEM_CONTEXT_RE.test(body) || SUPERASSISTANT_REMINDER_RE.test(body);
    // During rendering the visible lines may still be a prefix of the complete message.
    if (labelResults && visibleResults && visibleResults.length < labelResults.length
        && labelResults.startsWith(visibleResults) && FUNCTION_RESULT_PAIR_RE.test(labelResults)) {
      for (const { child } of lines) mirrors.add(child);
    } else if (FUNCTION_RESULT_PAIR_RE.test(body) || bodyHasSystemOrReminder) {
      mirrors.add(readerLabel);
    }
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const hidden = group.filter(child => isExplicitlyHidden(child, bubble));
    if (hidden.length < group.length) hidden.forEach(child => mirrors.add(child));
  }

  let result = '';
  let previousWasLine = false;
  for (const { child, text } of children) {
    if (mirrors.has(child)) continue;
    const isLine = child instanceof Element && child.matches('p, .query-text-line');
    if (isLine && previousWasLine && !result.endsWith('\n')) result += '\n';
    result += text;
    if (child instanceof Element || text.trim()) previousWasLine = isLine;
  }
  return result;
};

type ClassifiedFoldableContent =
  | { kind: 'system' | 'reminder'; userText: string; systemBody: string; signature: string }
  | {
      kind: 'result';
      leadingUserText: string;
      trailingUserText: string;
      results: ParsedFunctionResult[];
      signature: string;
    };

const classifyFoldableContent = (block: HTMLElement): ClassifiedFoldableContent | null => {
  let content = block.textContent || '';
  if (!content.trim()) return null;

  // One submitted message can contain results from several calls, in delivery order.
  // Deduplicate Gemini's accessibility mirror and restore paragraph line breaks before checking
  // for system/reminder headers so tool-result, instructions, reminder, and recovery bubbles all
  // render clean text without duplicated "You said ..." prefixes or dangling `---` dividers.
  if (
    isGeminiHost() &&
    block.matches(GEMINI_USER_PROMPT_CONTENT_SELECTOR) &&
    (FUNCTION_RESULT_PAIR_RE.test(content) ||
      SUPERASSISTANT_SYSTEM_CONTEXT_RE.test(content) ||
      SUPERASSISTANT_REMINDER_RE.test(content))
  ) {
    content = readGeminiResultText(block, block);
  }

  // Check only text outside `<function_result>...</function_result>` spans for genuine MCP
  // SuperAssistant system context or reminder headers.
  const outsideResults = stripFunctionResultSpan(content);
  const isSystemContext = SUPERASSISTANT_SYSTEM_CONTEXT_RE.test(outsideResults);
  const isReminder = SUPERASSISTANT_REMINDER_RE.test(outsideResults);
  if (isSystemContext || isReminder) {
    const systemContent = content.trim();
    // Chip flush sends "<user text>\n\n---\n<instructions/context>"; Markdown hosts may turn `---` into <hr>
    // (absent from textContent), so fall back to splitting directly at the instructions/reminder header.
    const sysIdx = systemContent.search(SYSTEM_MESSAGE_SPLIT_RE);
    const searchEnd = sysIdx < 0 ? systemContent.length : sysIdx;
    let sepStart = -1;
    let sepEnd = -1;
    for (const match of systemContent.slice(0, searchEnd).matchAll(/(?:^|\r?\n)[ \t]*---+[ \t]*(?:\r?\n|$)/g)) {
      sepStart = match.index!;
      sepEnd = sepStart + match[0].length;
    }
    const splitIdx = sepStart >= 0 ? sepStart : sysIdx;
    const rawUserText = splitIdx > 0 ? systemContent.slice(0, splitIdx).trim() : '';
    const userText = /^---+$/.test(rawUserText) ? '' : rawUserText;
    const systemBody =
      sepStart >= 0
        ? systemContent.slice(sepEnd).trim()
        : sysIdx > 0
          ? systemContent.slice(sysIdx).trim()
          : systemContent;
    const kind = !isSystemContext && isReminder ? 'reminder' : 'system';
    return {
      kind,
      userText,
      systemBody,
      signature: JSON.stringify([kind, userText, systemBody]),
    };
  }

  const results = parseFunctionResults(content);
  if (results.length === 0) {
    return null;
  }
  // If ordinary user prose sits between two <function_result> blocks, folding all results into a
  // single card would move that prose past the second result. Keep the native bubble intact.
  if (hasInterleavedUserText(content, results)) {
    return null;
  }
  const leadingUserText = extractLeadingUserText(content, results[0].tagStart);
  const trailingUserText = extractTrailingUserText(content, results[results.length - 1].tagEnd);
  return {
    kind: 'result',
    leadingUserText,
    trailingUserText,
    results,
    signature: JSON.stringify([
      'result',
      leadingUserText,
      trailingUserText,
      results.map(r => [r.callId ?? '', r.body]),
    ]),
  };
};

const mountClassifiedFold = (block: HTMLElement, classified: ClassifiedFoldableContent): boolean => {
  if (classified.kind === 'result') {
    const { blockId, card, mountNode } = buildFunctionResultMount(
      classified.leadingUserText,
      classified.trailingUserText,
      classified.results,
    );
    return mountFoldedBlock(block, mountNode, card, blockId, classified.signature, true);
  }
  const { blockId, card, mountNode } = buildSystemMessageMount(
    classified.userText,
    classified.systemBody,
    classified.kind === 'reminder',
  );
  return mountFoldedBlock(block, mountNode, card, blockId, classified.signature, false);
};

/**
 * Main function to render or reconcile a function result / system message block.
 *
 * - Empty shells and ordinary messages are NOT added to `processedResultElements`,
 *   allowing late-arriving content to fold once populated.
 * - Gemini capsule `div[data-testid="user-prompt-content"]` uses React-safe
 *   non-destructive sibling mounting so host nodes stay connected in-place, and
 *   updates/reverts cleanly when host text changes or remounts.
 */
export const renderFunctionResult = (block: HTMLElement, isProcessingRef: { current: boolean }): boolean => {
  try {
    if (hasNativeAttachmentInsideHost(block)) {
      if (mountedResultFolds.get(block)?.nonDestructive) {
        unmountNonDestructiveFold(block);
      }
      return false;
    }
    const nonDestructive = isNonDestructiveHost(block);
    const existing = mountedResultFolds.get(block);

    if (nonDestructive) {
      cleanupOrphanedMountsInParent(block.parentNode);
      const classified = classifyFoldableContent(block);
      if (!classified) {
        if (existing) {
          unmountNonDestructiveFold(block);
        }
        return false;
      }
      if (
        existing &&
        existing.signature === classified.signature &&
        existing.mountNode.isConnected &&
        existing.mountNode.parentNode === block.parentNode &&
        existing.mountNode.previousElementSibling === block
      ) {
        if (block.style.getPropertyValue('display') !== 'none') {
          block.style.setProperty('display', 'none', 'important');
        }
        return false;
      }

      return mountClassifiedFold(block, classified);
    }

    // Destructive mode (legacy Angular Gemini, AI Studio, ChatGPT, etc.)
    if (existing) {
      if (existing.mountNode.isConnected && block.contains(existing.mountNode)) {
        return false;
      }
      // Host replaced the bubble's children, detaching our old card; clear stale tracking and re-evaluate.
      renderedFunctionResults.delete(existing.blockId);
      mountedResultFolds.delete(block);
      processedResultElements.delete(block);
    } else if (processedResultElements.has(block)) {
      return false;
    }

    const classified = classifyFoldableContent(block);
    if (!classified) {
      return false;
    }

    return mountClassifiedFold(block, classified);
  } catch (e) {
    logger.error('Error rendering function result:', e);
    return false;
  } finally {
    // Reset processing state
    isProcessingRef.current = false;
  }
};
