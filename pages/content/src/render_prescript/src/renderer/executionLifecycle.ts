import { useToolStore } from '../../../stores/tool.store';
import { isTerminalExecutionStatus, type ToolExecution } from '../../../types/stores';
import { setI18nText, t } from '@extension/shared';

export const ALL_EXEC_STATUS_CLASSES = [
  'exec-queued',
  'exec-running',
  'exec-success',
  'exec-error',
  'exec-timed-out',
  'exec-cancelled',
] as const;

const activeBindings = new WeakMap<HTMLElement, () => void>();

export function applyExecutionStatusClass(
  fnBlock: HTMLElement | null,
  status: ToolExecution['status'],
): void {
  if (!fnBlock) return;
  fnBlock.classList.remove(...ALL_EXEC_STATUS_CLASSES);
  switch (status) {
    case 'queued': fnBlock.classList.add('exec-queued'); break;
    case 'running':
    case 'pending': fnBlock.classList.add('exec-running'); break;
    case 'succeeded':
    case 'success': fnBlock.classList.add('exec-success'); break;
    case 'timed_out': fnBlock.classList.add('exec-timed-out'); break;
    case 'cancelled': fnBlock.classList.add('exec-cancelled'); break;
    case 'failed':
    case 'error':
    default: fnBlock.classList.add('exec-error'); break;
  }
}

function formatElapsed(ms: number, live: boolean): string {
  const clamped = Math.max(0, ms);
  if (live) return `${Math.floor(clamped / 1000)}s`;
  if (clamped < 10_000) return `${(clamped / 1000).toFixed(1)}s`;
  return `${Math.round(clamped / 1000)}s`;
}

function getOrCreateStatusBadge(fnBlock: HTMLElement): HTMLElement | null {
  let badge = fnBlock.querySelector<HTMLElement>('.exec-status-badge');
  if (badge) return badge;
  const header = fnBlock.querySelector<HTMLElement>('.function-name');
  if (!header) return null;
  badge = document.createElement('span');
  badge.className = 'exec-status-badge';
  const dot = document.createElement('span');
  dot.className = 'exec-status-dot';
  const text = document.createElement('span');
  text.className = 'exec-status-text';
  badge.appendChild(dot);
  badge.appendChild(text);
  const rightButtons = header.querySelector('.function-buttons');
  if (rightButtons && rightButtons.parentElement) rightButtons.parentElement.insertBefore(badge, rightButtons);
  else header.appendChild(badge);
  return badge;
}

function buildBadgeLabel(exec: ToolExecution): string {
  const now = Date.now();
  const sep = ' \u00b7 ';
  const start = exec.startedAt ?? exec.queuedAt ?? exec.timestamp;
  const end = exec.endedAt ?? exec.timestamp;
  switch (exec.status) {
    case 'queued': return t('card.queued');
    case 'running':
    case 'pending': {
      const base = `${t('card.runningStatus')}${sep}${formatElapsed(now - start, true)}`;
      const msg = exec.progress?.message?.trim();
      if (msg) return `${base}${sep}${msg.length > 48 ? `${msg.slice(0, 47)}\u2026` : msg}`;
      if (typeof exec.progress?.progress === 'number' && typeof exec.progress?.total === 'number' && exec.progress.total > 0) {
        return `${base}${sep}${Math.min(100, Math.round((exec.progress.progress / exec.progress.total) * 100))}%`;
      }
      return base;
    }
    case 'succeeded':
    case 'success': return `${t('card.succeeded')}${sep}${formatElapsed(end - start, false)}`;
    case 'timed_out': return `${t('card.timedOut')}${sep}${formatElapsed(end - start, false)}`;
    case 'cancelled': return `${t('card.cancelled')}${sep}${formatElapsed(end - start, false)}`;
    default: return `${t('card.failed')}${sep}${formatElapsed(end - start, false)}`;
  }
}

export interface CardLifecycleBindOptions {
  executeButton?: HTMLButtonElement | null;
  buttonText?: HTMLElement | null;
  onCancel?: () => void;
  onSettled?: (exec: ToolExecution) => void;
}

export function bindCardExecutionLifecycle(
  fnBlock: HTMLElement | null,
  executionId: string,
  opts: CardLifecycleBindOptions = {},
): () => void {
  if (!fnBlock || !executionId) return () => {};
  activeBindings.get(fnBlock)?.();
  let timerId: number | null = null;
  let unsub: (() => void) | null = null;
  let disposed = false;
  let cancelButton: HTMLButtonElement | null = null;

  const removeCancelButton = () => {
    if (cancelButton && cancelButton.parentElement) cancelButton.parentElement.removeChild(cancelButton);
    cancelButton = null;
  };

  const ensureCancelButton = () => {
    if (cancelButton && cancelButton.isConnected) return;
    const container = opts.executeButton?.parentElement || fnBlock.querySelector<HTMLElement>('.function-buttons');
    if (!container) return;
    cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'cancel-exec-button';
    setI18nText(cancelButton, 'card.cancel');
    cancelButton.onclick = e => {
      e.preventDefault();
      e.stopPropagation();
      if (opts.onCancel) { opts.onCancel(); return; }
      const client = (window as any).mcpClient;
      if (client && typeof client.cancelToolExecution === 'function') void client.cancelToolExecution(executionId);
      else useToolStore.getState().cancelToolExecution(executionId, 'Cancelled by user');
    };
    if (opts.executeButton && opts.executeButton.parentElement === container) {
      container.insertBefore(cancelButton, opts.executeButton.nextSibling);
    } else {
      container.appendChild(cancelButton);
    }
  };

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    if (timerId !== null) { window.clearInterval(timerId); timerId = null; }
    if (unsub) { unsub(); unsub = null; }
    removeCancelButton();
    if (fnBlock.dataset.mcpExecutionId === executionId) {
      delete fnBlock.dataset.mcpExecutionId;
    }
    if (activeBindings.get(fnBlock) === cleanup) activeBindings.delete(fnBlock);
  };

  const render = (exec: ToolExecution | undefined) => {
    if (disposed) return;
    if (!fnBlock.isConnected) { cleanup(); return; }
    if (!exec) return;
    applyExecutionStatusClass(fnBlock, exec.status);
    const badge = getOrCreateStatusBadge(fnBlock);
    if (badge) {
      badge.dataset.status = exec.status;
      const textEl = badge.querySelector<HTMLElement>('.exec-status-text');
      if (textEl) textEl.textContent = buildBadgeLabel(exec);
    }
    const isActive = exec.status === 'queued' || exec.status === 'running' || exec.status === 'pending';
    if (isActive) {
      if (opts.executeButton) opts.executeButton.disabled = true;
      ensureCancelButton();
      if ((exec.status === 'running' || exec.status === 'pending') && timerId === null) {
        timerId = window.setInterval(() => {
          if (!fnBlock.isConnected) { cleanup(); return; }
          const latest = useToolStore.getState().getToolExecution(executionId);
          if (!latest || isTerminalExecutionStatus(latest.status)) {
            if (latest) render(latest);
            cleanup();
            return;
          }
          const textEl = fnBlock.querySelector<HTMLElement>('.exec-status-badge .exec-status-text');
          if (textEl) textEl.textContent = buildBadgeLabel(latest);
        }, 1000);
      }
    } else {
      if (fnBlock.dataset.mcpExecutionId === executionId) {
        delete fnBlock.dataset.mcpExecutionId;
      }
      if (opts.onSettled) {
        opts.onSettled(exec);
      } else if (opts.executeButton) {
        opts.executeButton.disabled = false;
      }
      if (opts.buttonText) {
        opts.buttonText.style.display = '';
        const retryable = exec.status === 'failed' || exec.status === 'timed_out' || exec.status === 'cancelled' || exec.status === 'error';
        setI18nText(opts.buttonText, retryable ? 'card.retry' : 'card.run');
      }
      cleanup();
    }
  };

  activeBindings.set(fnBlock, cleanup);
  let lastExec = useToolStore.getState().getToolExecution(executionId);
  unsub = useToolStore.subscribe(state => {
    const nextExec = state.toolExecutions[executionId];
    if (nextExec === lastExec) return;
    lastExec = nextExec;
    render(nextExec);
  });
  render(lastExec);
  return cleanup;
}
