import { CONFIG } from '../core/config';
import { rememberAistudioRenderedChunk } from '../provenance/aistudioTurnGate';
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
const parseFunctionResults = (text: string): Array<{ callId?: string; body: string }> => {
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

  const results: Array<{ callId?: string; body: string }> = [];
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
    });
    i = next;
  }
  return results;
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

/**
 * Renders a system message box
 *
 * @param block HTML element to render the system message in
 * @param content The system message content
 */
const renderSystemMessageBox = (block: HTMLElement, content: string, isReminder = false): void => {
  try {
    // Generate a unique ID for this block
    const blockId = `system-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    block.setAttribute('data-block-id', blockId);

    // Create container
    const systemContainer = createCardContainer('function-block system-message-container', blockId);

    // Create header and expand button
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

    // Add the system message content with proper newline handling
    // Force proper text formatting to override any website CSS
    contentArea.style.whiteSpace = 'pre-wrap';
    contentArea.style.wordBreak = 'break-word';
    contentArea.style.overflowWrap = 'break-word';
    contentArea.style.fontFamily =
      'var(--font-system), -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    // Chip flush sends "<user text>\n\n---\n<instructions/context>"; Markdown hosts may turn `---` into <hr>
    // (absent from textContent), so fall back to splitting directly at the instructions/reminder header.
    const sysIdx = content.search(SYSTEM_MESSAGE_SPLIT_RE);
    const searchEnd = sysIdx < 0 ? content.length : sysIdx;
    let sepStart = -1;
    let sepEnd = -1;
    for (const match of content.slice(0, searchEnd).matchAll(/\r?\n[ \t]*---+[ \t]*(?:\r?\n|$)/g)) {
      sepStart = match.index!;
      sepEnd = sepStart + match[0].length;
    }
    const splitIdx = sepStart >= 0 ? sepStart : sysIdx;
    const rawUserText = splitIdx > 0 ? content.slice(0, splitIdx).trim() : '';
    const userText = /^---+$/.test(rawUserText) ? '' : rawUserText;
    contentArea.textContent =
      sepStart >= 0
        ? content.slice(sepEnd).trim()
        : sysIdx > 0
          ? content.slice(sysIdx).trim()
          : content;
    expandableContent.appendChild(contentArea);

    // Setup expand/collapse functionality
    setupExpandCollapse(systemContainer, expandableContent, expandButton, config);
    header.onclick = expandButton.onclick;

    // Add components to container
    systemContainer.appendChild(header);
    systemContainer.appendChild(expandableContent);

    if (CONFIG.useHostTheme) {
      applyThemeClass(systemContainer, block);
    }
    if (userText) {
      const wrapper = document.createElement('div');
      const text = document.createElement('div');
      text.className = 'system-message-user-text';
      text.textContent = userText;
      wrapper.append(text, systemContainer);
      replaceBlockContent(block, wrapper);
    } else {
      replaceBlockContent(block, systemContainer);
    }
  } catch (e) {
    logger.error('[renderSystemMessageBox] Error rendering system message:', e);
  }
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

/**
 * Main function to render a function result block
 *
 * @param block HTML element containing a function result
 * @param isProcessingRef Reference to processing state
 * @returns Boolean indicating whether rendering was successful
 */
export const renderFunctionResult = (block: HTMLElement, isProcessingRef: { current: boolean }): boolean => {
  try {
    // Skip if already processed
    if (processedResultElements.has(block)) {
      return false;
    }

    // Mark as processed to avoid duplicate processing
    processedResultElements.add(block);

    let content = block.textContent || '';

    // One submitted message can contain results from several calls, in delivery order.
    // Deduplicate Gemini's accessibility mirror and restore paragraph line breaks before checking
    // for system/reminder headers so tool-result, instructions, reminder, and recovery bubbles all
    // render clean text without duplicated "You said ..." prefixes or dangling `---` dividers.
    if (
      isGeminiHost() &&
      block.matches('div.query-content') &&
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
      renderSystemMessageBox(block, systemContent, !isSystemContext && isReminder);
      return true;
    }
    const results = parseFunctionResults(content);
    if (results.length === 0) {
      return false;
    }

    // Generate a unique ID for this block
    const blockId = `result-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
    block.setAttribute('data-block-id', blockId);

    try {
      // Create configuration for expandable block
      const config: ExpandableConfig = {
        blockId,
        className: 'function-result-container',
        headerKey: 'card.toolResultTitle',
        expandTitleKey: 'card.expandToolResult',
        collapseTitleKey: 'card.collapseToolResult',
        callId: results.length === 1 ? results[0].callId : undefined,
      };

      // Create content area and render content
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

      // Create the complete expandable block
      const resultContainer = createExpandableBlock(config, contentArea);

      if (CONFIG.useHostTheme) {
        applyThemeClass(resultContainer, block);
      }
      // Replace the original block with our rendered version
      replaceBlockContent(block, resultContainer);

      // Store the rendered block for future reference
      renderedFunctionResults.set(blockId, resultContainer);

      return true;
    } catch (e) {
      logger.error('Error parsing function result:', e);
      return false;
    }
  } catch (e) {
    logger.error('Error rendering function result:', e);
    return false;
  } finally {
    // Reset processing state
    isProcessingRef.current = false;
  }
};
