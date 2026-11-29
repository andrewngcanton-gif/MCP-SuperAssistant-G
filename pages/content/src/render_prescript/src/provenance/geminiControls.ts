// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

const SEND_ICON_NAMES = new Set(['send', 'arrow_upward', 'north', 'send_spark']);
const STOP_ICON_NAMES = new Set(['stop', 'stop_circle', 'pause', 'pause_circle', 'square']);
const NON_SEND_ICON_NAMES = new Set([
  'mic', 'mic_none', 'mic_off', 'keyboard_voice', 'graphic_eq',
  'add', 'add_circle', 'attach_file', 'upload', 'upload_file', 'image', 'photo',
  'tune', 'build', 'settings', 'more_vert', 'more_horiz', 'menu',
  'keyboard_arrow_down', 'expand_more', 'thumb_up', 'thumb_down',
  'content_copy', 'share', 'close', 'edit',
]);

const NON_SEND_SLOT_SELECTOR =
  '.leading-actions-wrapper, .toolbox-drawer, .model-picker, .mode-picker, [data-test-id*="model"], [data-test-id*="tool"]';
const SUBMIT_SLOT_SELECTOR =
  '.send-button-container, .input-buttons-wrapper-bottom, .trailing-actions-wrapper, .submit-button-container';

const STOP_LABEL_RE = /(?:^|[\s_-])(?:stop|pause)(?:[\s_-]|$)|停止|中止|暫停|暂停|중지/i;
const NON_SEND_LABEL_RE =
  /(?:^|[\s_-])(?:stop|pause|microphone|mic|voice|audio|dictation|attach|attachment|upload|add\s*files?|tools?|model|settings|menu|more|feedback)(?:[\s_-]|$)|停止|中止|暫停|暂停|反馈|意見回饋|麦克风|麥克風|语音|語音|音声入力|マイク|アップロード|モード|ツール/i;
const SEND_LABEL_RE =
  /^(?:send|submit)(?:[ -](?:message|prompt|button))?$|^(?:发送|傳送|送出)(?:消息|訊息|提示)?$|^提交$|^(?:(?:プロンプト|メッセージ)を)?送信$|^(?:(?:프롬프트|메시지)\s*)?보내기$/i;

export const isGeminiElementVisible = (element: HTMLElement): boolean => {
  if (!element.isConnected || element.hidden) return false;
  if (element.closest('[hidden]')) return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  const style = window.getComputedStyle(element);
  return style.display !== 'none' && style.visibility !== 'hidden' && style.visibility !== 'collapse';
};

export const isGeminiControlDisabled = (button: HTMLButtonElement): boolean =>
  button.disabled ||
  button.getAttribute('disabled') !== null ||
  button.getAttribute('aria-disabled') === 'true' ||
  button.classList.contains('disabled') ||
  button.classList.contains('mat-mdc-button-disabled');

const getSemanticAttributesText = (control: Element): string =>
  [
    control.getAttribute('aria-label'),
    control.getAttribute('title'),
    control.getAttribute('data-test-id'),
    control.getAttribute('data-testid'),
  ]
    .filter(Boolean)
    .join(' ');

export const getGeminiControlIconName = (control: Element): string | null => {
  const icons = Array.from(control.querySelectorAll<HTMLElement>('mat-icon, [fonticon], [data-mat-icon-name]'));
  if (icons.length === 0) return null;
  const iconEl = icons.find(el => isGeminiElementVisible(el)) ?? icons[0];
  const raw =
    iconEl.getAttribute('fonticon') ||
    iconEl.getAttribute('data-mat-icon-name') ||
    (iconEl.tagName.toLowerCase() === 'mat-icon' ? (iconEl.textContent || '').trim() : '');
  if (!raw) return null;
  const normalized = raw.trim().toLowerCase();
  return /^[a-z0-9_-]+$/.test(normalized) ? normalized : null;
};

const hasStopClassOrTestId = (control: Element): boolean => {
  const className = typeof control.className === 'string' ? control.className : '';
  const testId = control.getAttribute('data-test-id') ?? control.getAttribute('data-testid') ?? '';
  return /(?:^|\s)(?:stop|stop-button|stop-icon)(?:\s|$)/i.test(className) || /(?:^|[-_])stop(?:[-_]|$)/i.test(testId);
};

const hasSendClassOrTestId = (control: Element): boolean => {
  const className = typeof control.className === 'string' ? control.className : '';
  const testId = control.getAttribute('data-test-id') ?? control.getAttribute('data-testid') ?? '';
  return /(?:^|\s)send-button(?:\s|$)/.test(className) || /^(?:send|submit)[-_]?button$/i.test(testId);
};

export const isGeminiStopControl = (control: Element): boolean => {
  if (!(control instanceof HTMLButtonElement)) return false;
  const iconName = getGeminiControlIconName(control);
  if (iconName) {
    if (STOP_ICON_NAMES.has(iconName)) return true;
    if (SEND_ICON_NAMES.has(iconName)) return false;
  }
  if (hasStopClassOrTestId(control)) return true;
  const semantic = getSemanticAttributesText(control);
  if (STOP_LABEL_RE.test(semantic)) return true;
  const text = (control.textContent || '').trim();
  return text.length > 0 && text.length <= 40 && STOP_LABEL_RE.test(text);
};

export const isGeminiNonSendControl = (control: Element): boolean => {
  if (!(control instanceof HTMLButtonElement)) return true;
  if (isGeminiStopControl(control)) return true;
  if (control.closest(NON_SEND_SLOT_SELECTOR)) return true;
  const iconName = getGeminiControlIconName(control);
  if (iconName) {
    if (NON_SEND_ICON_NAMES.has(iconName)) return true;
    if (SEND_ICON_NAMES.has(iconName)) return false;
  }
  const semantic = getSemanticAttributesText(control);
  return NON_SEND_LABEL_RE.test(semantic);
};

export const looksLikeGeminiSendControl = (
  control: Element,
  customSubmitSelector?: string,
): boolean => {
  if (!(control instanceof HTMLButtonElement)) return false;
  if (isGeminiNonSendControl(control)) return false;

  const iconName = getGeminiControlIconName(control);
  if (iconName && SEND_ICON_NAMES.has(iconName)) return true;
  if (hasSendClassOrTestId(control)) return true;

  const ariaLabel = control.getAttribute('aria-label') ?? '';
  const title = control.getAttribute('title') ?? '';
  const testId = control.getAttribute('data-test-id') ?? control.getAttribute('data-testid') ?? '';
  if (SEND_LABEL_RE.test(ariaLabel) || SEND_LABEL_RE.test(title) || SEND_LABEL_RE.test(testId)) {
    return true;
  }
  if (customSubmitSelector) {
    try {
      if (control.matches(customSubmitSelector)) return true;
    } catch {
      // ignore invalid selector
    }
  }
  return false;
};

export const findVisibleGeminiStopControl = (root: ParentNode): HTMLButtonElement | null => {
  for (const control of Array.from(root.querySelectorAll<HTMLButtonElement>('button'))) {
    if (!isGeminiElementVisible(control)) continue;
    if (isGeminiStopControl(control)) return control;
  }
  return null;
};

export const captureComposerButtonReadiness = (root: Element): Map<HTMLButtonElement, boolean> => {
  const map = new Map<HTMLButtonElement, boolean>();
  for (const btn of Array.from(root.querySelectorAll<HTMLButtonElement>('button'))) {
    map.set(btn, isGeminiElementVisible(btn) && !isGeminiControlDisabled(btn));
  }
  return map;
};

export const findUsableGeminiSendControl = (
  root: Element,
  customSubmitSelector?: string,
  preFlushReadiness?: Map<HTMLButtonElement, boolean>,
): HTMLButtonElement | null => {
  const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>('button'));

  for (const control of buttons) {
    if (
      looksLikeGeminiSendControl(control, customSubmitSelector) &&
      !isGeminiControlDisabled(control) &&
      isGeminiElementVisible(control)
    ) {
      return control;
    }
  }

  if (preFlushReadiness && preFlushReadiness.size > 0) {
    const candidates = buttons.filter(
      control =>
        !isGeminiNonSendControl(control) &&
        isGeminiElementVisible(control) &&
        !isGeminiControlDisabled(control) &&
        preFlushReadiness.get(control) !== true,
    );
    const inSubmitSlot = candidates.filter(btn => !!btn.closest(SUBMIT_SLOT_SELECTOR));
    if (inSubmitSlot.length === 1) return inSubmitSlot[0];
    if (candidates.length === 1) return candidates[0];
  }

  return null;
};
