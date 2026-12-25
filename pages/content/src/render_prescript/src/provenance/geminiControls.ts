// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Shared, locale-agnostic Gemini composer control detection and editable draft helpers.
 * Used by both GeminiAdapter and geminiTurnGate so send/stop/non-send recognition stays
 * consistent across locales, icon-only Angular Material controls, and Quill <p> layouts.
 */

import {
  GEMINI_MODEL_RESPONSE_SELECTOR,
  GEMINI_USER_QUERY_SELECTOR,
} from './geminiDom';

export const GEMINI_COMPOSER_ROOT_SELECTOR =
  '.input-area-container, .chat-input-container, .input-area, .text-input-field, input-area-v2, input-container, form, app-composer, app-chat-input-area';

export const DEFAULT_GEMINI_CHAT_INPUT_SELECTOR =
  'div[data-test-id="prompt-input"][data-lexical-editor="true"], div.ql-editor.textarea.new-input-ui p, .ql-editor p, app-composer-input [contenteditable="true"][role="textbox"], app-composer-input [contenteditable="true"], div[contenteditable="true"]';

const GEMINI_EDITOR_SELECTOR = '[data-lexical-editor="true"], .ql-editor, [contenteditable="true"], textarea';

const EXTENSION_UI_SELECTOR =
  '.function-block, #mcp-input-chips-host, #mcp-popover-container, .mcp-sidebar';

const MESSAGE_BUBBLE_SELECTOR = `${GEMINI_MODEL_RESPONSE_SELECTOR}, ${GEMINI_USER_QUERY_SELECTOR}`;

const NON_COMPOSER_CHROME_SELECTOR = [
  GEMINI_MODEL_RESPONSE_SELECTOR,
  GEMINI_USER_QUERY_SELECTOR,
  'nav',
  'aside',
  'header',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[aria-modal="true"]',
  'dialog',
  'mat-dialog-container',
  '.cdk-overlay-container',
  'app-sidebar',
  'app-skill-details-dialog',
  'app-confirm-dialog',
  'app-environment-details-dialog',
  'app-save-routine-modal',
  'app-diagnostic-dialog',
].join(', ');

const NON_COMPOSER_BOUNDARY_SELECTOR =
  'main, [role="main"], article, .chat-web, .main-content, .conversation-container, app-chat-page, app-chat-transcript';

export interface GeminiComposerContext {
  input: HTMLElement;
  /** Nearest composer wrapper; send/stop controls are only ever searched inside this node. */
  root: Element;
}

const MIC_CONTAINER_SELECTOR =
  'speech-dictation-mic-button, .mic-button-container, [data-test-id*="mic" i], [data-testid*="mic" i]';

const ICON_ELEMENT_SELECTOR = [
  'mat-icon',
  '.mat-icon',
  '.material-icons',
  '.material-symbols-outlined',
  '.material-symbols-rounded',
  '.google-symbols',
  '[fonticon]',
  '[data-mat-icon-name]',
  '[svgicon]',
].join(', ');

const ICON_TOKEN_RE = /^[a-z0-9_ -]{1,40}$/i;

const SEND_ICON_NAMES = new Set([
  'send',
  'arrow_upward',
  'arrow_upward_alt',
  'north',
  'paper_plane',
]);

const STOP_ICON_NAMES = new Set([
  'stop',
  'stop_circle',
  'pause',
  'pause_circle',
  'pause_circle_filled',
  'pause_circle_outline',
  'square',
  'crop_square',
]);

const NON_SEND_ICON_NAMES = new Set([
  ...STOP_ICON_NAMES,
  // Voice / mic / Gemini Live
  'mic',
  'mic_none',
  'mic_off',
  'keyboard_voice',
  'settings_voice',
  'graphic_eq',
  'record_voice_over',
  'voice_chat',
  'hearing',
  'volume_up',
  // Attach / upload / add / media
  'add',
  'add_2',
  'add_circle',
  'add_circle_outline',
  'add_photo_alternate',
  'attach_file',
  'attachment',
  'upload',
  'upload_file',
  'cloud_upload',
  'image',
  'photo_camera',
  'folder',
  'drive_file_move',
  // Tools / menus / settings / misc actions
  'tune',
  'build',
  'construction',
  'extension',
  'handyman',
  'apps',
  'widgets',
  'page_info',
  'more_vert',
  'more_horiz',
  'menu',
  'expand_more',
  'expand_less',
  'keyboard_arrow_down',
  'keyboard_arrow_up',
  'arrow_drop_down',
  'settings',
  'close',
  'cancel',
  'delete',
  'edit',
  'content_copy',
  'refresh',
  'replay',
  'thumb_up',
  'thumb_down',
  'flag',
  'share',
  'help',
  'info',
  'search',
  'code',
]);

export const STOP_CONTROL_RE =
  /(?:^|[\s_-])(?:stop|pause|arr[eê]ter|stopper|interrompre|mettre\s+en\s+pause|stoppen|anhalten|pausieren|detener|parar|pausar|interrompi|ferma|pausa)(?:[\s_-]|$)|停止|中止|暫停|暂停|一時停止|중지|멈춤|일시\s*중지|остановить|прервать|пауза/i;

const NON_SEND_CONTROL_RE =
  /(?:^|[\s_-])(?:stop|pause|microphone|micro|mic|voice|audio|dictation|dict[eé]e|voix|mikrofon|sprache|micr[oó]fono|voz|attach|attachment|upload|add\s*files?|joindre|importer|ajouter\s+des\s+fichiers|anh[aä]ngen|hochladen|dateien\s+hinzuf[uü]gen|adjuntar|subir|a[nñ]adir\s+archivos|tools?|outils?|werkzeuge|herramientas|model|settings|param[eè]tres|einstellungen|ajustes|menu|more|feedback|commentaires|comentarios)(?:[\s_-]|$)|反馈|反饋|意見回饋|麦克风|麥克風|语音|語音|附件|上传|上傳|添加文件|新增檔案|工具|菜单|選單|更多|マイク|音声|添付|アップロード|ファイルを追加|ツール|メニュー|フィードバック|마이크|음성|첨부|업로드|파일\s*추가|도구|메뉴|의견/i;

const SEND_HINT_RE = new RegExp(
  [
    // English & test-ids
    '^(?:send|submit)(?:[ _-]?(?:message|prompt|button))?$',
    // Chinese (Simplified & Traditional)
    '^(?:发送|發送|傳送|传送|送出)(?:消息|訊息|提示|指令|内容|內容)?$',
    '^提交(?:提示|消息|訊息)?$',
    // Japanese
    '^(?:(?:メッセージ|プロンプト)を)?送信(?:する)?$',
    // Korean
    '^(?:(?:메시지|프롬프트)\\s*)?(?:보내기|전송)$',
    // French
    "^(?:envoyer|soumettre)(?:\\s+(?:(?:un|une|le|la|l')\\s*)?(?:message|prompt|requ[eê]te))?$",
    // German
    '^(?:(?:nachricht|prompt|eingabe|anfrage)\\s+)?(?:senden|absenden|abschicken)$',
    '^(?:senden|absenden|abschicken)(?:\\s+(?:der\\s+)?(?:nachricht|eingabe|anfrage))?$',
    // Spanish & Portuguese
    '^(?:enviar)(?:\\s+(?:(?:un|una|uma|el|la|o|a)\\s*)?(?:mensaje|mensagem|petici[oó]n|comando|prompt|consulta))?$',
    // Italian
    '^(?:invia)(?:\\s+(?:(?:un|il)\\s*)?(?:messaggio|prompt))?$',
    // Russian
    '^(?:отправить)(?:\\s+(?:сообщение|запрос))?$',
  ].join('|'),
  'i',
);

const BLOCK_ELEMENT_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TR',
  'UL',
]);

function normalizeIconName(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || !ICON_TOKEN_RE.test(trimmed)) return null;
  return trimmed.toLowerCase().replace(/[\s-]+/g, '_');
}

function isDescendantHidden(el: Element, stopAt: Element): boolean {
  let node: Element | null = el;
  while (node && node !== stopAt) {
    if ((node as HTMLElement).hidden || node.getAttribute('hidden') !== null) return true;
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      const style = window.getComputedStyle(node);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
        return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

function readVisibleControlText(control: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue?.trim();
      if (value) parts.push(value);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    // Skip hidden nodes and icon elements so ligature names like `<mat-icon>send</mat-icon>`
    // are classified strictly as icons (within composer scope), never as button label text.
    if (el !== control && (isDescendantHidden(el, control) || el.matches(ICON_ELEMENT_SELECTOR))) return;
    for (let child = el.firstChild; child; child = child.nextSibling) {
      walk(child);
    }
  };
  walk(control);
  return parts.join(' ');
}

function extractVisibleIconNames(control: Element): string[] {
  const icons = new Set<string>();
  const candidates: Element[] = [];
  if (control.matches(ICON_ELEMENT_SELECTOR)) candidates.push(control);
  control.querySelectorAll(ICON_ELEMENT_SELECTOR).forEach(el => candidates.push(el));

  for (const el of candidates) {
    if (el !== control && isDescendantHidden(el, control)) continue;
    for (const attr of ['fonticon', 'data-mat-icon-name', 'svgicon']) {
      const normalized = normalizeIconName(el.getAttribute(attr));
      if (normalized) icons.add(normalized);
    }
    const textIcon = normalizeIconName(el.textContent);
    if (textIcon) icons.add(textIcon);
  }
  return Array.from(icons);
}

function hasVisibleDescendantMatching(control: Element, selector: string): boolean {
  for (const el of Array.from(control.querySelectorAll(selector))) {
    if (!isDescendantHidden(el, control)) return true;
  }
  return false;
}

function controlVocabulary(control: Element): string {
  const className = typeof (control as HTMLElement).className === 'string'
    ? (control as HTMLElement).className
    : '';
  return [
    control.getAttribute('aria-label'),
    control.getAttribute('title'),
    control.getAttribute('data-test-id'),
    control.getAttribute('data-testid'),
    className,
    readVisibleControlText(control),
  ]
    .filter(Boolean)
    .join(' ');
}

export function isGeminiElementVisible(element: HTMLElement): boolean {
  if (!element.isConnected || element.hidden) return false;
  if (element.closest('[hidden]')) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse';
}

export function isGeminiControlDisabled(button: HTMLButtonElement): boolean {
  return (
    button.disabled ||
    button.getAttribute('disabled') !== null ||
    button.getAttribute('aria-disabled') === 'true' ||
    button.classList.contains('disabled') ||
    button.classList.contains('mat-mdc-button-disabled')
  );
}

export function findGeminiChatInputElement(
  chatInputSelector: string = DEFAULT_GEMINI_CHAT_INPUT_SELECTOR,
): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const selectors = chatInputSelector
    .split(',')
    .map(selector => selector.trim())
    .filter(Boolean);
  let firstConnected: HTMLElement | null = null;

  const isEligibleEditor = (el: HTMLElement): boolean =>
    !el.closest(EXTENSION_UI_SELECTOR) && !el.closest(NON_COMPOSER_CHROME_SELECTOR);

  for (const selector of selectors) {
    let matches: NodeListOf<HTMLElement>;
    try {
      matches = document.querySelectorAll<HTMLElement>(selector);
    } catch {
      continue;
    }
    for (const element of Array.from(matches)) {
      if (!isEligibleEditor(element)) continue;
      if (!firstConnected && element.isConnected) firstConnected = element;
      if (isGeminiElementVisible(element)) return element;
    }
  }

  if (firstConnected) return firstConnected;

  for (const fallback of Array.from(document.querySelectorAll<HTMLElement>(GEMINI_EDITOR_SELECTOR))) {
    if (isEligibleEditor(fallback)) return fallback;
  }
  return null;
}

/**
 * Nearest known composer wrapper around the editor. If that wrapper has no send-like or stop
 * control yet, keep climbing known wrappers (up to depth 10) so a nested button wrapper sharing
 * an outer composer container is still included. Never probes document/body, chrome, or bubbles.
 */
export function resolveGeminiComposerRoot(
  input: HTMLElement,
  extraSubmitSelector?: string,
): Element {
  let firstKnown: Element | null = null;
  let node: Element | null = input.parentElement;

  for (
    let depth = 0;
    node && depth < 10 && node !== document.body && node !== document.documentElement;
    depth++, node = node.parentElement
  ) {
    if (node.matches(NON_COMPOSER_CHROME_SELECTOR) || node.matches(NON_COMPOSER_BOUNDARY_SELECTOR)) break;
    if (node.querySelector(MESSAGE_BUBBLE_SELECTOR)) break;
    if (!node.matches(GEMINI_COMPOSER_ROOT_SELECTOR)) continue;
    if (!firstKnown) firstKnown = node;
    if (hasGeminiSendLikeControl(node, extraSubmitSelector) || findVisibleGeminiStopControl(node)) {
      return node;
    }
  }

  if (firstKnown) return firstKnown;
  if (
    input.parentElement &&
    input.parentElement !== document.body &&
    input.parentElement !== document.documentElement &&
    !input.parentElement.matches(NON_COMPOSER_CHROME_SELECTOR) &&
    !input.parentElement.matches(NON_COMPOSER_BOUNDARY_SELECTOR)
  ) {
    return input.parentElement;
  }
  return input;
}

export function isGeminiLexicalEditor(element: Element | null): boolean {
  if (!element) return false;
  return element.getAttribute('data-lexical-editor') === 'true' || Boolean(element.closest('[data-lexical-editor="true"]'));
}

const GEMINI_CAPSULE_EDITOR_SELECTOR =
  '[data-lexical-editor="true"][data-test-id="prompt-input"], [data-lexical-editor="true"][data-testid="prompt-input"]';

const GEMINI_CAPSULE_CONTROL_MARKER_SELECTOR =
  'button[aria-haspopup="menu"], button[data-test-id="send-button"], button[data-testid="send-button"], button[data-test-id="stop-button"], button[data-testid="stop-button"]';

export function isGeminiCapsuleComposer(element: Element | null): boolean {
  if (!element) return false;
  const form = element.matches('form') ? element : element.closest('form');
  if (!form || form.closest(NON_COMPOSER_CHROME_SELECTOR) || form.closest(EXTENSION_UI_SELECTOR)) {
    return false;
  }
  if (form.querySelector('.ql-editor')) {
    return false;
  }
  const capsuleEditor =
    (element.matches(GEMINI_CAPSULE_EDITOR_SELECTOR)
      ? element
      : element.closest(GEMINI_CAPSULE_EDITOR_SELECTOR)) ??
    form.querySelector(GEMINI_CAPSULE_EDITOR_SELECTOR);
  if (!capsuleEditor || !form.contains(capsuleEditor)) {
    return false;
  }
  return Boolean(form.querySelector(GEMINI_CAPSULE_CONTROL_MARKER_SELECTOR));
}

/**
 * Locate the leading horizontal action column next to the `+` menu trigger inside Gemini's
 * rolled-out floating capsule `<form>` without relying on hashed StyleX class names.
 */
export function findGeminiCapsuleButtonInsertionPoint(
  chatInputSelector: string = DEFAULT_GEMINI_CHAT_INPUT_SELECTOR,
): { container: Element; insertAfter: Element | null; isCapsule: true } | null {
  const found = findGeminiChatInputElement(chatInputSelector);
  if (!found) return null;
  const editor =
    (found.closest('[data-lexical-editor="true"], [data-test-id="prompt-input"], [data-testid="prompt-input"]') as HTMLElement | null) ??
    found;
  if (!isGeminiLexicalEditor(editor) && !editor.matches('[data-test-id="prompt-input"], [data-testid="prompt-input"]')) {
    return null;
  }

  const form = editor.closest('form');
  if (!form || form.closest(NON_COMPOSER_CHROME_SELECTOR) || form.closest(EXTENSION_UI_SELECTOR)) {
    return null;
  }

  const menuCandidates = Array.from(form.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')).filter(
    btn =>
      !btn.closest(EXTENSION_UI_SELECTOR) &&
      !isGeminiStopControl(btn) &&
      !looksLikeGeminiSendControl(btn, { insideComposer: true }),
  );
  const menuBtn = menuCandidates.find(btn => isGeminiElementVisible(btn)) ?? menuCandidates[0] ?? null;
  if (!menuBtn) return null;

  // Walk up from menuBtn to find the lowest common ancestor (the 3-column grid row) shared with editor.
  let lca: Element | null = menuBtn.parentElement;
  let columnEl: Element = menuBtn;
  while (lca && lca !== form.parentElement) {
    if (lca.contains(editor)) break;
    columnEl = lca;
    lca = lca.parentElement;
  }

  if (!lca || !lca.contains(editor) || columnEl === menuBtn) {
    const fallbackContainer = menuBtn.parentElement;
    if (!fallbackContainer || !form.contains(fallbackContainer)) return null;
    return { container: fallbackContainer, insertAfter: menuBtn, isCapsule: true };
  }

  // Insert directly after the top-level child wrapper inside columnEl that owns menuBtn so
  // the injected MCP button stays on the same horizontal flex row as the `+` trigger.
  let directChild: Element | null = menuBtn;
  while (directChild && directChild.parentElement !== columnEl) {
    directChild = directChild.parentElement;
  }

  return {
    container: columnEl,
    insertAfter: directChild && directChild.parentElement === columnEl ? directChild : null,
    isCapsule: true,
  };
}

const ENTERPRISE_ADD_MENU_ICON_NAMES = new Set([
  'add_2',
  'add',
  'add_circle',
  'add_circle_outline',
]);

const ENTERPRISE_MODEL_DROPDOWN_ICON_NAMES = new Set([
  'keyboard_arrow_down',
  'expand_more',
  'arrow_drop_down',
]);

/**
 * Locate the leading horizontal action strip next to the `+` (`add_2`) menu trigger inside
 * Gemini Business / Enterprise (`<app-composer>`), avoiding the model switcher dropdown.
 */
export function findGeminiEnterpriseButtonInsertionPoint(
  chatInputSelector: string = DEFAULT_GEMINI_CHAT_INPUT_SELECTOR,
): { container: Element; insertAfter: Element | null; isCapsule: true } | null {
  const found = findGeminiChatInputElement(chatInputSelector);
  if (!found) return null;
  const composerInput = found.closest('app-composer-input');
  if (!composerInput) return null;

  const composer = composerInput.closest('app-composer') as HTMLElement | null;
  if (
    !composer ||
    !isGeminiElementVisible(composer) ||
    composer.closest(NON_COMPOSER_CHROME_SELECTOR) ||
    composer.closest(EXTENSION_UI_SELECTOR)
  ) {
    return null;
  }

  const menuCandidates = Array.from(composer.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"]')).filter(
    btn => {
      if (!isGeminiElementVisible(btn)) return false;
      if (btn.closest(EXTENSION_UI_SELECTOR)) return false;
      if (btn.closest('app-composer-model-menu, app-composer-environments-menu')) return false;
      if (isGeminiStopControl(btn)) return false;
      if (looksLikeGeminiSendControl(btn, { insideComposer: true })) return false;
      const icons = extractVisibleIconNames(btn);
      if (icons.some(name => ENTERPRISE_MODEL_DROPDOWN_ICON_NAMES.has(name))) return false;
      return true;
    },
  );

  const addBtn =
    menuCandidates.find(btn => extractVisibleIconNames(btn).some(name => ENTERPRISE_ADD_MENU_ICON_NAMES.has(name))) ??
    menuCandidates[0] ??
    null;
  if (!addBtn) return null;

  const container = addBtn.parentElement;
  if (!container || !composer.contains(container)) return null;
  return { container, insertAfter: addBtn, isCapsule: true };
}

export function resolveActiveGeminiComposer(options?: {
  chatInputSelector?: string;
  extraSubmitSelector?: string;
}): GeminiComposerContext | null {
  const found = findGeminiChatInputElement(options?.chatInputSelector);
  if (!found) return null;
  const input = (found.closest('.ql-editor, [data-lexical-editor="true"]') as HTMLElement | null) ?? found;
  return {
    input,
    root: resolveGeminiComposerRoot(input, options?.extraSubmitSelector),
  };
}

export function isInsideGeminiComposer(element: Element, extraSubmitSelector?: string): boolean {
  if (element.closest(EXTENSION_UI_SELECTOR) || element.closest(NON_COMPOSER_CHROME_SELECTOR)) {
    return false;
  }
  const composer = resolveActiveGeminiComposer({ extraSubmitSelector });
  return !!composer && composer.root.contains(element);
}

export function isGeminiComposerEditorTarget(target: Element | null): boolean {
  if (!target) return false;
  if (target.closest(EXTENSION_UI_SELECTOR) || target.closest(NON_COMPOSER_CHROME_SELECTOR)) {
    return false;
  }
  const editor = target.closest(GEMINI_EDITOR_SELECTOR);
  if (!editor) return false;
  const composer = resolveActiveGeminiComposer();
  if (!composer) return true;
  return composer.input === editor || composer.input.contains(editor) || composer.root.contains(editor);
}

export function isGeminiStopControl(control: Element): boolean {
  if (control.closest(EXTENSION_UI_SELECTOR) || control.closest(NON_COMPOSER_CHROME_SELECTOR)) {
    return false;
  }
  if (hasVisibleDescendantMatching(control, '.stop-icon')) return true;
  const icons = extractVisibleIconNames(control);
  if (icons.some(name => STOP_ICON_NAMES.has(name))) return true;
  return STOP_CONTROL_RE.test(controlVocabulary(control));
}

export function isGeminiNonSendControl(control: Element): boolean {
  if (isGeminiStopControl(control)) return true;
  if (control.closest(MIC_CONTAINER_SELECTOR)) return true;
  const icons = extractVisibleIconNames(control);
  if (icons.some(name => NON_SEND_ICON_NAMES.has(name))) return true;
  return NON_SEND_CONTROL_RE.test(controlVocabulary(control));
}

export function looksLikeGeminiSendControl(
  control: Element,
  options?: { extraSelector?: string; insideComposer?: boolean },
): boolean {
  if (!(control instanceof HTMLButtonElement)) return false;
  if (control.closest(EXTENSION_UI_SELECTOR) || control.closest(NON_COMPOSER_CHROME_SELECTOR)) return false;

  // Every Gemini Send control (label, class, slot, or icon) must belong to the active composer
  // so buttons in standalone dialogs/popups can never arm the turn gate or trigger auto-execute.
  const inComposer = options?.insideComposer ?? isInsideGeminiComposer(control, options?.extraSelector);
  if (!inComposer) return false;

  if (isGeminiNonSendControl(control)) return false;

  const className = typeof control.className === 'string' ? control.className : '';
  const testId = (control.getAttribute('data-test-id') ?? control.getAttribute('data-testid') ?? '').trim();
  const ariaLabel = (control.getAttribute('aria-label') ?? '').trim();
  const title = (control.getAttribute('title') ?? '').trim();
  const visibleText = readVisibleControlText(control).trim();

  if (
    /(?:^|\s)send-button(?:\s|$)/.test(className) ||
    SEND_HINT_RE.test(testId) ||
    SEND_HINT_RE.test(ariaLabel) ||
    SEND_HINT_RE.test(title) ||
    SEND_HINT_RE.test(visibleText)
  ) {
    return true;
  }

  if (options?.extraSelector) {
    try {
      if (control.matches(options.extraSelector)) return true;
    } catch {
      // Ignore malformed remote selector configs.
    }
  }

  if (hasVisibleDescendantMatching(control, '.send-button-icon')) return true;
  if (control.closest('.send-button-container')) return true;

  const icons = extractVisibleIconNames(control);
  if (icons.some(name => SEND_ICON_NAMES.has(name))) return true;

  return false;
}

export function findVisibleGeminiStopControl(root: ParentNode): HTMLButtonElement | null {
  for (const control of Array.from(root.querySelectorAll<HTMLButtonElement>('button'))) {
    if (!isGeminiElementVisible(control)) continue;
    if (isGeminiStopControl(control)) return control;
  }
  return null;
}

export function findUsableGeminiSendControl(
  root: ParentNode,
  extraSelector?: string,
): HTMLButtonElement | null {
  for (const control of Array.from(root.querySelectorAll<HTMLButtonElement>('button'))) {
    if (
      looksLikeGeminiSendControl(control, { extraSelector, insideComposer: true }) &&
      !isGeminiControlDisabled(control) &&
      isGeminiElementVisible(control)
    ) {
      return control;
    }
  }
  return null;
}

export function hasGeminiSendLikeControl(root: ParentNode, extraSelector?: string): boolean {
  return Array.from(root.querySelectorAll('button')).some(control =>
    looksLikeGeminiSendControl(control, { extraSelector, insideComposer: true }),
  );
}

/**
 * Read text from an input/textarea or contenteditable editor while preserving line breaks
 * across block boundaries (e.g. Quill splitting `\n` into separate `<p>` paragraphs and
 * `<p><br></p>` empty lines) without inserting artificial breaks between inline nodes.
 */
export function readEditableText(root: HTMLElement): string {
  if (root.tagName === 'TEXTAREA' || root.tagName === 'INPUT') {
    return (root as HTMLTextAreaElement).value;
  }

  const lines: string[] = [];
  let current = '';
  let hasInlineContent = false;

  const flushLine = (): void => {
    lines.push(current);
    current = '';
    hasInlineContent = false;
  };

  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? '';
      if (value.length > 0) {
        current += value;
        hasInlineContent = true;
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const el = node as HTMLElement;
    const tag = el.tagName;

    if (tag === 'BR') {
      // A lone or trailing <br> directly inside a block element (such as Quill's <p><br></p>)
      // is a line placeholder rather than an extra line break.
      const parentTag = el.parentElement?.tagName;
      const isTrailingBlockBr = !!parentTag && BLOCK_ELEMENT_TAGS.has(parentTag) && !el.nextSibling;
      if (!isTrailingBlockBr) {
        flushLine();
      }
      return;
    }

    if (BLOCK_ELEMENT_TAGS.has(tag)) {
      if (hasInlineContent) {
        flushLine();
      }
      const beforeBlockLines = lines.length;
      for (let child = el.firstChild; child; child = child.nextSibling) {
        walk(child);
      }
      // Leaf blocks (including empty <p><br></p>) contribute one line; container blocks whose
      // children already emitted lines (e.g. <ul><li>...</li></ul>) do not emit an extra empty line.
      if (hasInlineContent || lines.length === beforeBlockLines) {
        flushLine();
      }
      return;
    }

    for (let child = el.firstChild; child; child = child.nextSibling) {
      walk(child);
    }
  };

  for (let child = root.firstChild; child; child = child.nextSibling) {
    walk(child);
  }
  if (hasInlineContent) {
    flushLine();
  }

  return lines.join('\n');
}
