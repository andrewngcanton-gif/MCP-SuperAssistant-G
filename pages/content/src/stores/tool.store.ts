import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import { eventBus } from '../events';
import { getKnownTools, getToolEnablementState, saveKnownTools, saveToolEnablementState } from '../utils/storage';
import { resolveEnablement } from './toolEnablement';
import {
  isActiveExecutionStatus,
  isTerminalExecutionStatus,
  type Tool,
  type DetectedTool,
  type ToolExecution,
  type ToolExecutionStatus,
} from '../types/stores';
import type { ToolExecutionProgress } from '@extension/shared';
import { createLogger } from '@extension/shared/lib/logger';


const logger = createLogger('useToolStore');

export interface ToolState {
  availableTools: Tool[];
  detectedTools: DetectedTool[];
  toolExecutions: Record<string, ToolExecution>; // Store executions by ID
  isExecuting: boolean;
  lastExecutionId: string | null;
  // New: Tool enablement state
  enabledTools: Set<string>; // Set of enabled tool names
  isLoadingEnablement: boolean; // Loading state for tool enablement
  
  // Actions
  setAvailableTools: (tools: Tool[]) => void;
  addDetectedTool: (tool: DetectedTool) => void;
  clearDetectedTools: () => void;
  enqueueToolExecution: (toolName: string, parameters: Record<string, any>, options?: { id?: string; callId?: string }) => string;
  startToolExecution: (toolName: string, parameters: Record<string, any>, options?: { id?: string; callId?: string }) => string; // Returns execution ID
  markToolExecutionRunning: (id: string) => void;
  updateToolExecutionProgress: (id: string, progress: ToolExecutionProgress) => void;
  updateToolExecution: (execution: Partial<ToolExecution> & { id: string }) => void;
  completeToolExecution: (
    id: string,
    result: any,
    status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'success' | 'error',
    error?: string,
  ) => void;
  cancelToolExecution: (id: string, error?: string) => void;
  getToolExecution: (id: string) => ToolExecution | undefined;
  // New: Tool enablement actions
  enableTool: (toolName: string) => void;
  disableTool: (toolName: string) => void;
  enableAllTools: () => void;
  disableAllTools: () => void;
  isToolEnabled: (toolName: string) => boolean;
  loadToolEnablementState: () => Promise<void>;
}

const MAX_TOOL_EXECUTIONS = 100;

function computeIsExecuting(executions: Record<string, ToolExecution>): boolean {
  return Object.values(executions).some(ex => isActiveExecutionStatus(ex.status));
}

function pruneExecutions(executions: Record<string, ToolExecution>): Record<string, ToolExecution> {
  const entries = Object.entries(executions);
  if (entries.length <= MAX_TOOL_EXECUTIONS) return executions;
  const terminal = entries
    .filter(([, ex]) => isTerminalExecutionStatus(ex.status))
    .sort((a, b) => (a[1].endedAt ?? a[1].timestamp) - (b[1].endedAt ?? b[1].timestamp));
  const toDrop = new Set(terminal.slice(0, entries.length - MAX_TOOL_EXECUTIONS).map(([id]) => id));
  if (toDrop.size === 0) return executions;
  const next: Record<string, ToolExecution> = {};
  for (const [id, ex] of entries) {
    if (!toDrop.has(id)) next[id] = ex;
  }
  return next;
}

function normalizeTerminalStatus(
  status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'success' | 'error',
): Exclude<ToolExecutionStatus, 'queued' | 'running'> {
  if (status === 'success') return 'succeeded';
  if (status === 'error') return 'failed';
  return status;
}

function generateExecutionId(toolName: string): string {
  return `exec_${toolName}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
}

const initialState: Omit<ToolState, 'setAvailableTools' | 'addDetectedTool' | 'clearDetectedTools' | 'enqueueToolExecution' | 'startToolExecution' | 'markToolExecutionRunning' | 'updateToolExecutionProgress' | 'updateToolExecution' | 'completeToolExecution' | 'cancelToolExecution' | 'getToolExecution' | 'enableTool' | 'disableTool' | 'enableAllTools' | 'disableAllTools' | 'isToolEnabled' | 'loadToolEnablementState'> = {
  availableTools: [],
  detectedTools: [],
  toolExecutions: {},
  isExecuting: false,
  lastExecutionId: null,
  enabledTools: new Set(), // Initially empty, will be populated when tools are set
  isLoadingEnablement: false, // Initially not loading
};

export const useToolStore = create<ToolState>()(
  devtools(
    (set, get) => ({
      ...initialState,

      setAvailableTools: (tools: Tool[]) => {
        set({ availableTools: tools });
        logger.debug('[ToolStore] Available tools updated:', tools);
        eventBus.emit('tool:list-updated', { tools });
        
        // Load tool enablement state from storage
        get().loadToolEnablementState();
      },

      addDetectedTool: (tool: DetectedTool) => {
        set(state => ({ detectedTools: [...state.detectedTools, tool] }));
        logger.debug('[ToolStore] Tool detected:', tool);
        eventBus.emit('tool:detected', { tools: [tool], source: tool.source || 'unknown' });
      },

      clearDetectedTools: () => {
        set({ detectedTools: [] });
        logger.debug('[ToolStore] Detected tools cleared.');
      },

      enqueueToolExecution: (
        toolName: string,
        parameters: Record<string, any>,
        options?: { id?: string; callId?: string },
      ): string => {
        const executionId = options?.id || generateExecutionId(toolName);
        const now = Date.now();
        const newExecution: ToolExecution = {
          id: executionId,
          callId: options?.callId,
          toolName,
          parameters,
          status: 'queued',
          queuedAt: now,
          timestamp: now,
          result: null,
        };
        set(state => {
          const next = pruneExecutions({ ...state.toolExecutions, [executionId]: newExecution });
          return {
            toolExecutions: next,
            isExecuting: computeIsExecuting(next),
            lastExecutionId: executionId,
          };
        });
        logger.debug(`Queued execution for ${toolName} (ID: ${executionId})`, parameters);
        eventBus.emit('tool:execution-updated', { execution: newExecution });
        return executionId;
      },

      startToolExecution: (
        toolName: string,
        parameters: Record<string, any>,
        options?: { id?: string; callId?: string },
      ): string => {
        const executionId = options?.id || generateExecutionId(toolName);
        const existing = get().toolExecutions[executionId];
        if (existing && isTerminalExecutionStatus(existing.status)) {
          logger.debug(`Skipping start for terminal execution (ID: ${executionId}, status: ${existing.status})`);
          return executionId;
        }
        if (existing && existing.status === 'running') {
          return executionId;
        }
        const now = Date.now();
        const runningExecution: ToolExecution = existing
          ? {
              ...existing,
              toolName,
              parameters,
              callId: options?.callId ?? existing.callId,
              status: 'running',
              startedAt: existing.startedAt ?? now,
              timestamp: now,
            }
          : {
              id: executionId,
              callId: options?.callId,
              toolName,
              parameters,
              status: 'running',
              queuedAt: now,
              startedAt: now,
              timestamp: now,
              result: null,
            };
        set(state => {
          const next = pruneExecutions({ ...state.toolExecutions, [executionId]: runningExecution });
          return {
            toolExecutions: next,
            isExecuting: computeIsExecuting(next),
            lastExecutionId: executionId,
          };
        });
        logger.debug(`Starting execution for ${toolName} (ID: ${executionId})`, parameters);
        eventBus.emit('tool:execution-started', { toolName, callId: executionId });
        eventBus.emit('tool:execution-updated', { execution: runningExecution });
        return executionId;
      },

      markToolExecutionRunning: (id: string) => {
        const existing = get().toolExecutions[id];
        if (!existing || isTerminalExecutionStatus(existing.status) || existing.status === 'running') return;
        const now = Date.now();
        const updated: ToolExecution = {
          ...existing,
          status: 'running',
          startedAt: existing.startedAt ?? now,
          timestamp: now,
        };
        set(state => {
          const next = { ...state.toolExecutions, [id]: updated };
          return { toolExecutions: next, isExecuting: computeIsExecuting(next) };
        });
        eventBus.emit('tool:execution-updated', { execution: updated });
      },

      updateToolExecutionProgress: (id: string, progress: ToolExecutionProgress) => {
        const existing = get().toolExecutions[id];
        if (!existing || isTerminalExecutionStatus(existing.status)) return;
        const now = Date.now();
        const updated: ToolExecution = {
          ...existing,
          status: 'running',
          startedAt: existing.startedAt ?? now,
          progress,
          timestamp: now,
        };
        set(state => {
          const next = { ...state.toolExecutions, [id]: updated };
          return { toolExecutions: next, isExecuting: computeIsExecuting(next) };
        });
        eventBus.emit('tool:execution-updated', { execution: updated });
      },

      updateToolExecution: (executionUpdate: Partial<ToolExecution> & { id: string }) => {
        const { id, ...updateData } = executionUpdate;
        const existingExecution = get().toolExecutions[id];
        if (!existingExecution) {
          logger.warn(`Attempted to update non-existent execution (ID: ${id})`);
          return;
        }
        // One-way terminal lock: ignore late updates once settled
        if (isTerminalExecutionStatus(existingExecution.status)) {
          logger.debug(`Ignoring late update for terminal execution (ID: ${id}, status: ${existingExecution.status})`);
          return;
        }
        const now = Date.now();
        const updatedExecution: ToolExecution = {
          ...existingExecution,
          ...updateData,
          timestamp: now,
          ...(updateData.status && isTerminalExecutionStatus(updateData.status)
            ? { endedAt: updateData.endedAt ?? now }
            : {}),
        };
        set(state => {
          const next = pruneExecutions({ ...state.toolExecutions, [id]: updatedExecution });
          return {
            toolExecutions: next,
            isExecuting: computeIsExecuting(next),
          };
        });
        logger.debug(`Execution updated (ID: ${id}):`, updatedExecution);
        eventBus.emit('tool:execution-updated', { execution: updatedExecution });
        if (isTerminalExecutionStatus(updatedExecution.status)) {
          eventBus.emit('tool:execution-completed', { execution: updatedExecution });
          if (updatedExecution.status === 'failed' || updatedExecution.status === 'timed_out' || updatedExecution.status === 'error') {
            eventBus.emit('tool:execution-failed', {
              toolName: updatedExecution.toolName,
              error: updatedExecution.error || 'Unknown execution error',
              callId: id,
            });
          }
        }
      },

      completeToolExecution: (
        id: string,
        result: any,
        status: 'succeeded' | 'failed' | 'timed_out' | 'cancelled' | 'success' | 'error',
        error?: string,
      ) => {
        const execution = get().toolExecutions[id];
        if (!execution) {
          logger.warn(`Attempted to complete non-existent execution (ID: ${id})`);
          return;
        }
        // One-way terminal lock: ignore late completions once settled
        if (isTerminalExecutionStatus(execution.status)) {
          logger.debug(`Ignoring late completion for terminal execution (ID: ${id}, status: ${execution.status})`);
          return;
        }
        const normalizedStatus = normalizeTerminalStatus(status);
        const now = Date.now();
        const completedExecution: ToolExecution = {
          ...execution,
          result,
          status: normalizedStatus,
          error,
          endedAt: now,
          timestamp: now,
        };
        set(state => {
          const next = pruneExecutions({ ...state.toolExecutions, [id]: completedExecution });
          return {
            toolExecutions: next,
            isExecuting: computeIsExecuting(next),
          };
        });
        logger.debug(`Execution ${normalizedStatus} (ID: ${id}):`, completedExecution);
        eventBus.emit('tool:execution-updated', { execution: completedExecution });
        eventBus.emit('tool:execution-completed', { execution: completedExecution });
        if (normalizedStatus === 'failed' || normalizedStatus === 'timed_out') {
          eventBus.emit('tool:execution-failed', {
            toolName: execution.toolName,
            error: error || 'Unknown execution error',
            callId: id,
          });
        }
      },

      cancelToolExecution: (id: string, error = 'Cancelled by user') => {
        get().completeToolExecution(id, null, 'cancelled', error);
      },

      getToolExecution: (id: string): ToolExecution | undefined => {
        return get().toolExecutions[id];
      },

      // New: Tool enablement methods
      enableTool: (toolName: string) => {
        set(state => {
          const newEnabledTools = new Set([...state.enabledTools, toolName]);
          // Save to storage asynchronously
          saveToolEnablementState(newEnabledTools).catch(error => 
            logger.error('[ToolStore] Failed to save tool enablement state:', error)
          );
          return { enabledTools: newEnabledTools };
        });
        logger.debug(`Tool enabled: ${toolName}`);
      },

      disableTool: (toolName: string) => {
        set(state => {
          const newEnabledTools = new Set(state.enabledTools);
          newEnabledTools.delete(toolName);
          // Save to storage asynchronously
          saveToolEnablementState(newEnabledTools).catch(error => 
            logger.error('[ToolStore] Failed to save tool enablement state:', error)
          );
          return { enabledTools: newEnabledTools };
        });
        logger.debug(`Tool disabled: ${toolName}`);
      },

      enableAllTools: () => {
        set(state => {
          const newEnabledTools = new Set(state.availableTools.map(tool => tool.name));
          // Save to storage asynchronously
          saveToolEnablementState(newEnabledTools).catch(error => 
            logger.error('[ToolStore] Failed to save tool enablement state:', error)
          );
          return { enabledTools: newEnabledTools };
        });
        logger.debug('[ToolStore] All tools enabled');
      },

      disableAllTools: () => {
        const newEnabledTools = new Set<string>();
        set({ enabledTools: newEnabledTools });
        // Save to storage asynchronously
        saveToolEnablementState(newEnabledTools).catch(error => 
          logger.error('[ToolStore] Failed to save tool enablement state:', error)
        );
        logger.debug('[ToolStore] All tools disabled');
      },

      isToolEnabled: (toolName: string): boolean => {
        return get().enabledTools.has(toolName);
      },

      loadToolEnablementState: async () => {
        set({ isLoadingEnablement: true });
        try {
          const [stored, known] = await Promise.all([getToolEnablementState(), getKnownTools()]);
          const current = get().availableTools.map(tool => tool.name);
          if (!current.length) {
            set({ enabledTools: stored, isLoadingEnablement: false });
            return;
          }
          const { enabled, known: nextKnown } = resolveEnablement(stored, known, current);
          set({ enabledTools: enabled, isLoadingEnablement: false });
          if (enabled.size !== stored.size) await saveToolEnablementState(enabled);
          if (!known || nextKnown.size !== known.size) await saveKnownTools(nextKnown);
          logger.debug(`Tool enablement state loaded: ${enabled.size} names enabled`);
        } catch (error) {
          logger.error('[ToolStore] Failed to load tool enablement state:', error);
          set({ isLoadingEnablement: false });
        }
      },
    }),
    { name: 'ToolStore', store: 'tool' }
  )
);
