import type React from 'react';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useI18n } from '@extension/shared';
import {
  DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID,
  DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME,
  MAX_CUSTOM_INSTRUCTION_PRESETS,
  MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH,
  isInitialEmptyDefaultState,
  resolveUniquePresetName,
  validatePresetName,
  type CustomInstructionPreset,
  type CustomInstructionsBundleImportPayload,
  type CustomInstructionsMutationError,
} from '@extension/shared/lib/custom-instructions';
import { generateInstructionsForPreferences } from './instructionPipeline';
import { useUserPreferences, useCustomInstructionsPresets, useToolEnablement } from '../../../hooks';
import { useUIStore } from '../../../stores/ui.store';
import {
  CUSTOM_INSTRUCTIONS_BUNDLE_EXPORT_FILE_NAME,
  CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME,
  createCustomInstructionPreset,
  createCustomInstructionsBundleExportFile,
  createCustomInstructionsExportFile,
  deleteCustomInstructionPreset,
  getActiveCustomInstructionPreset,
  importCustomInstructionPresets,
  parseCustomInstructionsImport,
  preflightCustomInstructionsImportFile,
  selectCustomInstructionPreset,
  setCustomInstructionsEnabled,
  updateCustomInstructionPreset,
  type CustomInstructionsImportErrorCode,
} from '../../../stores/customInstructionsStorage';
import { cn } from '@src/lib/utils';
import { logMessage } from '@src/utils/helpers';
import { createLogger } from '@extension/shared/lib/logger';

// Shared instruction broadcast. Re-exported so existing importers (MCP popover, sidebar)
// keep their current import path.
import { instructionsState } from './instructionsState';
export { instructionsState } from './instructionsState';

const logger = createLogger('InstructionManager');

interface StorageFeedback {
  kind: 'success' | 'error';
  message: string;
}

type PresetActionMode = 'idle' | 'creating' | 'renaming' | 'confirm-delete';

interface InstructionManagerProps {
  adapter: any;
  tools: Array<{ name: string; schema: string; description: string }>;
}

interface ActionButtonProps {
  onClick: () => void;
  disabled?: boolean;
  loading?: boolean;
  success?: boolean;
  color: 'blue' | 'green' | 'red' | 'amber' | 'purple' | 'slate';
  label: string;
  compact?: boolean;
}

const ActionButton: React.FC<ActionButtonProps> = ({ onClick, disabled, loading, success, color, label, compact }) => {
  const isPrimary = color === 'green';
  const isDanger = color === 'red' && compact;
  const activeStyles = isPrimary
    ? 'bg-indigo-600 hover:bg-indigo-700 text-white dark:bg-indigo-500 dark:hover:bg-indigo-600'
    : isDanger
      ? 'bg-rose-600 hover:bg-rose-700 text-white dark:bg-rose-500 dark:hover:bg-rose-600'
      : 'border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800';
  const disabledStyles = 'bg-slate-200 dark:bg-slate-700 text-slate-400 dark:text-slate-500 cursor-not-allowed';

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || loading}
      className={cn(
        'h-7 px-2.5 text-xs font-medium rounded-md text-center transition-colors duration-150',
        compact ? 'px-2 min-w-0' : 'min-w-[64px]',
        disabled || loading ? disabledStyles : activeStyles,
      )}>
      {loading ? `${label}...` : success ? `${label} ✓` : label}
    </button>
  );
};

function getPresetDisplayName(preset: CustomInstructionPreset, t: (key: any, vars?: any) => string): string {
  if (preset.id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID && preset.name === DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME) {
    return t('instructions.defaultPresetName');
  }
  return preset.name;
}

function triggerJsonDownload(json: string, fileName: string): void {
  const blob = new Blob([json], { type: 'application/json' });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
}

const InstructionManager: React.FC<InstructionManagerProps> = ({ adapter, tools }) => {
  const { t } = useI18n();
  const { preferences, updatePreferences } = useUserPreferences();
  const { presets, activePresetId, customInstructions, customInstructionsEnabled } = useCustomInstructionsPresets();
  const { enabledTools: enabledToolsSet, isToolEnabled } = useToolEnablement();

  const activePreset = useMemo(
    () => getActiveCustomInstructionPreset({ presets, activePresetId }),
    [presets, activePresetId],
  );

  const [instructions, setInstructions] = useState('');
  const [isEditing, setIsEditing] = useState(false);

  // Custom instructions editing & preset UI state
  const [isEditingCustom, setIsEditingCustom] = useState(false);
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [editingPresetName, setEditingPresetName] = useState<string>(DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME);
  const [draftContent, setDraftContent] = useState('');
  const [saveDeletedRecovery, setSaveDeletedRecovery] = useState(false);
  const [isMutatingPreset, setIsMutatingPreset] = useState(false);

  const [presetActionMode, setPresetActionMode] = useState<PresetActionMode>('idle');
  const [actionTargetPresetId, setActionTargetPresetId] = useState<string | null>(null);
  const [presetNameInput, setPresetNameInput] = useState('');
  const actionTargetPreset = useMemo(
    () => (actionTargetPresetId ? presets.find(preset => preset.id === actionTargetPresetId) ?? null : null),
    [actionTargetPresetId, presets],
  );
  const [presetActionError, setPresetActionError] = useState<string | null>(null);
  const [pendingBundleImport, setPendingBundleImport] = useState<CustomInstructionsBundleImportPayload | null>(null);
  const [storageFeedback, setStorageFeedback] = useState<StorageFeedback | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const presetNameInputRef = useRef<HTMLInputElement>(null);
  const customTextareaRef = useRef<HTMLTextAreaElement>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const formatMutationError = useCallback(
    (error: CustomInstructionsMutationError): string => {
      switch (error) {
        case 'invalid_name':
          return t('instructions.errorInvalidName', { max: MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH });
        case 'duplicate_name':
          return t('instructions.errorDuplicateName');
        case 'max_presets_exceeded':
          return t('instructions.errorMaxPresets', { max: MAX_CUSTOM_INSTRUCTION_PRESETS });
        case 'preset_not_found':
          return t('instructions.errorPresetNotFound');
        case 'cannot_delete_last':
          return t('instructions.presetCannotDeleteLast');
        case 'too_large':
          return t('instructions.errorTooLarge');
        default:
          return t('instructions.errorStorage');
      }
    },
    [t],
  );

  const formatImportError = useCallback(
    (error: CustomInstructionsImportErrorCode): string => {
      switch (error) {
        case 'too_large':
          return t('instructions.importErrorTooLarge');
        case 'invalid_json':
          return t('instructions.importErrorInvalidJson');
        case 'missing_field':
          return t('instructions.importErrorMissingField');
        case 'unsupported_version':
          return t('instructions.importErrorUnsupportedVersion');
        case 'max_presets_exceeded':
          return t('instructions.importErrorMaxPresets', { max: MAX_CUSTOM_INSTRUCTION_PRESETS });
      }
    },
    [t],
  );

  const showStorageFeedback = useCallback((feedback: StorageFeedback) => {
    setStorageFeedback(feedback);
    if (feedbackTimerRef.current !== null) {
      clearTimeout(feedbackTimerRef.current);
    }
    feedbackTimerRef.current = setTimeout(
      () => {
        setStorageFeedback(null);
        feedbackTimerRef.current = null;
      },
      feedback.kind === 'success' ? 2000 : 4000,
    );
  }, []);

  useEffect(
    () => () => {
      if (feedbackTimerRef.current !== null) {
        clearTimeout(feedbackTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (presetActionMode === 'creating' || presetActionMode === 'renaming') {
      presetNameInputRef.current?.focus();
      presetNameInputRef.current?.select();
    }
  }, [presetActionMode]);

  useEffect(() => {
    if (!isMutatingPreset && (presetActionMode === 'renaming' || presetActionMode === 'confirm-delete') && !actionTargetPreset) {
      setPresetActionMode('idle');
      setActionTargetPresetId(null);
      setPresetActionError(null);
      showStorageFeedback({ kind: 'error', message: t('instructions.errorPresetNotFound') });
    }
  }, [actionTargetPreset, isMutatingPreset, presetActionMode, showStorageFeedback, t]);

  useEffect(() => {
    if (isEditingCustom) {
      customTextareaRef.current?.focus();
    }
  }, [isEditingCustom]);

  // Memoize tools to prevent unnecessary regeneration
  const toolsSignature = useMemo(() => {
    return tools
      .map(tool => `${tool.name}:${tool.description || ''}`)
      .sort()
      .join('|');
  }, [tools]);

  const enabledToolsSignature = useMemo(() => {
    return tools
      .filter(tool => isToolEnabled(tool.name))
      .map(tool => tool.name)
      .sort()
      .join('|');
  }, [tools, isToolEnabled, enabledToolsSet]);

  const enabledTools = useMemo(() => {
    return tools.filter(tool => isToolEnabled(tool.name));
  }, [tools, isToolEnabled, enabledToolsSet]);

  // Main instructions strictly consume the saved active preset from the store,
  // never unsaved draftContent.
  const customInstructionsKey = useMemo(() => {
    return `${customInstructionsEnabled}:${activePresetId}:${customInstructions}`;
  }, [customInstructions, customInstructionsEnabled, activePresetId]);

  const generateCurrentInstructions = useCallback(() => {
    return generateInstructionsForPreferences(
      {
        promptMode: preferences.promptMode,
        customInstructions,
        customInstructionsEnabled,
        useRtkWithWebCodex: preferences.useRtkWithWebCodex || false,
      },
      enabledTools,
    );
  }, [
    enabledTools,
    customInstructions,
    customInstructionsEnabled,
    preferences.promptMode,
    preferences.useRtkWithWebCodex,
  ]);

  const currentInstructions = useMemo(() => {
    return generateCurrentInstructions();
  }, [generateCurrentInstructions]);

  useEffect(() => {
    logMessage(`[InstructionManager] Regenerating instructions based on ${enabledTools.length}/${tools.length} enabled tools`);
    setInstructions(currentInstructions);
    instructionsState.setInstructions(currentInstructions);

    return () => {
      logMessage('[InstructionManager] Cleaning up instruction generator effect');
    };
  }, [toolsSignature, enabledToolsSignature, customInstructionsKey, currentInstructions, enabledTools.length, tools.length]);

  const forceInstructionUpdate = useCallback(() => {
    if (tools.length > 0) {
      const newInstructions = generateCurrentInstructions();
      logMessage(`[InstructionManager] Force updating instructions based on ${enabledTools.length}/${tools.length} enabled tools`);
      setInstructions(newInstructions);
      instructionsState.setInstructions(newInstructions);
    }
  }, [tools.length, generateCurrentInstructions, enabledTools.length]);

  const [previousEnabledCount, setPreviousEnabledCount] = useState(enabledTools.length);
  useEffect(() => {
    if (previousEnabledCount !== enabledTools.length) {
      setPreviousEnabledCount(enabledTools.length);
      setTimeout(() => {
        forceInstructionUpdate();
      }, 50);
    }
  }, [enabledTools.length, previousEnabledCount, forceInstructionUpdate]);

  useEffect(() => {
    logMessage(`[InstructionManager] Instructions updated (${instructions.length} chars)`);
  }, [instructions]);

  useEffect(() => {
    const checkAndUpdateInstructions = () => {
      if (tools.length > 0) {
        const newInstructions = generateCurrentInstructions();
        if (newInstructions !== instructions) {
          logMessage('[InstructionManager] Detected tool enablement change, updating instructions');
          setInstructions(newInstructions);
          instructionsState.setInstructions(newInstructions);
        }
      }
    };

    const timeoutId = setInterval(checkAndUpdateInstructions, 500);
    return () => {
      clearInterval(timeoutId);
    };
  }, [tools.length, generateCurrentInstructions, instructions]);

  useEffect(() => {
    if (instructionsState.updating) {
      return;
    }
    if (instructionsState.instructions !== instructions && instructions) {
      logMessage('[InstructionManager] Updating global state with new instructions');
      instructionsState.setInstructions(instructions);
    }
  }, [instructions]);

  useEffect(() => {
    const unsubscribe = instructionsState.subscribe(newInstructions => {
      if (newInstructions !== instructions) {
        logMessage('[InstructionManager] Syncing instructions from global state');
        setInstructions(newInstructions);
      }
    });
    return unsubscribe;
  }, []);

  const handleSave = useCallback(() => {
    setIsEditing(false);
    instructionsState.setInstructions(instructions);
  }, [instructions]);

  const handleCancel = useCallback(() => {
    const originalInstructions = generateCurrentInstructions();
    setInstructions(originalInstructions);
    instructionsState.setInstructions(originalInstructions);
    setIsEditing(false);
  }, [generateCurrentInstructions]);
  // Custom instructions & preset handlers
  const handleCustomInstructionsToggle = useCallback(
    async (enabled: boolean) => {
      setIsMutatingPreset(true);
      try {
        const response = await setCustomInstructionsEnabled(enabled);
        if (!response.ok) {
          showStorageFeedback({ kind: 'error', message: formatMutationError(response.error) });
          return;
        }
        logMessage(`Custom instructions ${enabled ? 'enabled' : 'disabled'}`);
      } finally {
        setIsMutatingPreset(false);
      }
    },
    [formatMutationError, showStorageFeedback],
  );

  const handleSelectPreset = useCallback(
    async (presetId: string) => {
      if (isEditingCustom || presetId === activePreset.id) return;
      setPresetActionMode('idle');
      setActionTargetPresetId(null);
      setPresetActionError(null);
      setPendingBundleImport(null);
      setIsMutatingPreset(true);
      try {
        const response = await selectCustomInstructionPreset(presetId);
        if (!response.ok) {
          showStorageFeedback({ kind: 'error', message: formatMutationError(response.error) });
        }
      } finally {
        setIsMutatingPreset(false);
      }
    },
    [activePreset.id, formatMutationError, isEditingCustom, showStorageFeedback],
  );

  const handleStartEditCustom = useCallback(() => {
    setPresetActionMode('idle');
    setActionTargetPresetId(null);
    setPresetActionError(null);
    setPendingBundleImport(null);
    setSaveDeletedRecovery(false);
    setEditingPresetId(activePreset.id);
    setEditingPresetName(activePreset.name);
    setDraftContent(activePreset.content);
    setIsEditingCustom(true);
  }, [activePreset]);

  const handleCustomInstructionsSave = useCallback(async () => {
    const targetId = editingPresetId ?? activePreset.id;
    setIsMutatingPreset(true);
    try {
      const response = await updateCustomInstructionPreset(targetId, { content: draftContent });
      if (!response.ok) {
        if (response.error === 'preset_not_found') {
          setSaveDeletedRecovery(true);
          setStorageFeedback(null);
          if (feedbackTimerRef.current !== null) {
            clearTimeout(feedbackTimerRef.current);
            feedbackTimerRef.current = null;
          }
          return;
        }
        showStorageFeedback({ kind: 'error', message: formatMutationError(response.error) });
        return;
      }
      setIsEditingCustom(false);
      setEditingPresetId(null);
      setSaveDeletedRecovery(false);
      showStorageFeedback({ kind: 'success', message: t('instructions.presetSaved') });
      logMessage('Custom instructions saved');
    } finally {
      setIsMutatingPreset(false);
    }
  }, [activePreset.id, draftContent, editingPresetId, formatMutationError, showStorageFeedback, t]);

  const handleSaveDraftAsNewPreset = useCallback(async () => {
    const fallbackName = resolveUniquePresetName(editingPresetName, presets, DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME);
    setIsMutatingPreset(true);
    try {
      const response = await createCustomInstructionPreset(fallbackName, draftContent, true);
      if (!response.ok) {
        showStorageFeedback({ kind: 'error', message: formatMutationError(response.error) });
        return;
      }
      setIsEditingCustom(false);
      setEditingPresetId(null);
      setSaveDeletedRecovery(false);
      showStorageFeedback({ kind: 'success', message: t('instructions.presetCreated') });
    } finally {
      setIsMutatingPreset(false);
    }
  }, [draftContent, editingPresetName, formatMutationError, presets, showStorageFeedback, t]);

  const handleCustomInstructionsCancel = useCallback(() => {
    setIsEditingCustom(false);
    setEditingPresetId(null);
    setSaveDeletedRecovery(false);
    setDraftContent(activePreset.content);
  }, [activePreset.content]);

  const handleOpenCreatePreset = useCallback(() => {
    if (isEditingCustom) return;
    if (presets.length >= MAX_CUSTOM_INSTRUCTION_PRESETS) {
      showStorageFeedback({
        kind: 'error',
        message: t('instructions.errorMaxPresets', { max: MAX_CUSTOM_INSTRUCTION_PRESETS }),
      });
      return;
    }
    setPendingBundleImport(null);
    setActionTargetPresetId(null);
    setPresetActionMode('creating');
    setPresetNameInput('');
    setPresetActionError(null);
  }, [isEditingCustom, presets.length, showStorageFeedback, t]);

  const handleOpenRenamePreset = useCallback(() => {
    if (isEditingCustom) return;
    setPendingBundleImport(null);
    setActionTargetPresetId(activePreset.id);
    setPresetActionMode('renaming');
    setPresetNameInput(getPresetDisplayName(activePreset, t));
    setPresetActionError(null);
  }, [activePreset, isEditingCustom, t]);

  const handleOpenDeletePreset = useCallback(() => {
    if (isEditingCustom || presets.length <= 1) return;
    setPendingBundleImport(null);
    setActionTargetPresetId(activePreset.id);
    setPresetActionMode('confirm-delete');
    setPresetActionError(null);
  }, [activePreset.id, isEditingCustom, presets.length]);

  const handleCancelPresetAction = useCallback(() => {
    setPresetActionMode('idle');
    setActionTargetPresetId(null);
    setPresetActionError(null);
  }, []);

  const handleSubmitPresetName = useCallback(async () => {
    if (presetActionMode === 'renaming' && (!actionTargetPresetId || !actionTargetPreset)) {
      setPresetActionMode('idle');
      setActionTargetPresetId(null);
      setPresetActionError(null);
      showStorageFeedback({ kind: 'error', message: t('instructions.errorPresetNotFound') });
      return;
    }

    const excludeId = presetActionMode === 'renaming' ? (actionTargetPresetId ?? undefined) : undefined;
    const validation = validatePresetName(presetNameInput, presets, excludeId);
    if (!validation.ok) {
      setPresetActionError(formatMutationError(validation.error));
      return;
    }

    const localizedDefaultName = t('instructions.defaultPresetName');
    const isUnrenamedDefault = (preset: CustomInstructionPreset) =>
      preset.id === DEFAULT_CUSTOM_INSTRUCTION_PRESET_ID && preset.name === DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME;

    if (
      presetActionMode === 'renaming' &&
      actionTargetPreset &&
      isUnrenamedDefault(actionTargetPreset) &&
      (validation.name.toLowerCase() === localizedDefaultName.toLowerCase() ||
        validation.name.toLowerCase() === DEFAULT_CUSTOM_INSTRUCTION_PRESET_NAME.toLowerCase())
    ) {
      setPresetActionMode('idle');
      setActionTargetPresetId(null);
      setPresetNameInput('');
      setPresetActionError(null);
      return;
    }

    const conflictsWithLocalizedDefault = presets.some(
      preset =>
        preset.id !== excludeId &&
        isUnrenamedDefault(preset) &&
        getPresetDisplayName(preset, t).toLowerCase() === validation.name.toLowerCase(),
    );
    if (conflictsWithLocalizedDefault) {
      setPresetActionError(formatMutationError('duplicate_name'));
      return;
    }

    setIsMutatingPreset(true);
    setPresetActionError(null);
    try {
      if (presetActionMode === 'creating') {
        const response = await createCustomInstructionPreset(validation.name, '', true);
        if (!response.ok) {
          setPresetActionError(formatMutationError(response.error));
          return;
        }
        setPresetActionMode('idle');
        setActionTargetPresetId(null);
        setPresetNameInput('');
        const createdId = response.createdPresetId ?? response.record?.activePresetId ?? null;
        setEditingPresetId(createdId);
        setEditingPresetName(validation.name);
        setDraftContent('');
        setSaveDeletedRecovery(false);
        setIsEditingCustom(true);
        showStorageFeedback({ kind: 'success', message: t('instructions.presetCreated') });
      } else if (presetActionMode === 'renaming' && actionTargetPresetId) {
        const response = await updateCustomInstructionPreset(actionTargetPresetId, { name: validation.name });
        if (!response.ok) {
          setPresetActionError(formatMutationError(response.error));
          return;
        }
        setPresetActionMode('idle');
        setActionTargetPresetId(null);
        setPresetNameInput('');
        showStorageFeedback({ kind: 'success', message: t('instructions.presetRenamed') });
      }
    } finally {
      setIsMutatingPreset(false);
    }
  }, [
    actionTargetPreset,
    actionTargetPresetId,
    formatMutationError,
    presetActionMode,
    presetNameInput,
    presets,
    showStorageFeedback,
    t,
  ]);

  const handleConfirmDeletePreset = useCallback(async () => {
    if (!actionTargetPresetId || !actionTargetPreset) {
      setPresetActionMode('idle');
      setActionTargetPresetId(null);
      showStorageFeedback({ kind: 'error', message: t('instructions.errorPresetNotFound') });
      return;
    }
    if (presets.length <= 1) {
      setPresetActionMode('idle');
      setActionTargetPresetId(null);
      showStorageFeedback({ kind: 'error', message: t('instructions.presetCannotDeleteLast') });
      return;
    }
    setIsMutatingPreset(true);
    try {
      const response = await deleteCustomInstructionPreset(actionTargetPresetId);
      setPresetActionMode('idle');
      setActionTargetPresetId(null);
      if (!response.ok) {
        showStorageFeedback({ kind: 'error', message: formatMutationError(response.error) });
        return;
      }
      showStorageFeedback({ kind: 'success', message: t('instructions.presetDeleted') });
    } finally {
      setIsMutatingPreset(false);
    }
  }, [actionTargetPreset, actionTargetPresetId, formatMutationError, presets.length, showStorageFeedback, t]);

  const handleExportCurrentPreset = useCallback(() => {
    try {
      const exportResult = createCustomInstructionsExportFile({
        name: activePreset.name,
        content: activePreset.content,
        customInstructionsEnabled,
      });
      if (!exportResult.ok) {
        showStorageFeedback({ kind: 'error', message: t('instructions.exportErrorTooLarge') });
        return;
      }
      triggerJsonDownload(exportResult.json, CUSTOM_INSTRUCTIONS_EXPORT_FILE_NAME);
      showStorageFeedback({ kind: 'success', message: t('instructions.exported') });
      logMessage('Custom instructions preset exported');
    } catch (error) {
      logger.error('Error exporting custom instructions:', error);
    }
  }, [activePreset, customInstructionsEnabled, showStorageFeedback, t]);

  const handleExportAllPresets = useCallback(() => {
    try {
      const exportResult = createCustomInstructionsBundleExportFile({
        schemaVersion: 2,
        customInstructionsEnabled,
        activePresetId: activePreset.id,
        presets,
      });
      if (!exportResult.ok) {
        showStorageFeedback({ kind: 'error', message: t('instructions.exportErrorTooLarge') });
        return;
      }
      triggerJsonDownload(exportResult.json, CUSTOM_INSTRUCTIONS_BUNDLE_EXPORT_FILE_NAME);
      showStorageFeedback({ kind: 'success', message: t('instructions.exported') });
      logMessage('All custom instruction presets exported');
    } catch (error) {
      logger.error('Error exporting all custom instruction presets:', error);
    }
  }, [activePreset.id, customInstructionsEnabled, presets, showStorageFeedback, t]);

  const executeBundleImport = useCallback(
    async (
      strategy: 'merge-bundle' | 'replace-all',
      payload: CustomInstructionsBundleImportPayload,
      options?: { requireInitialEmpty?: boolean },
    ) => {
      setIsMutatingPreset(true);
      try {
        const response = await importCustomInstructionPresets(strategy, payload, options);
        if (!response.ok) {
          if (response.error === 'not_initial_empty') {
            setPendingBundleImport(payload);
            return;
          }
          setPendingBundleImport(null);
          showStorageFeedback({ kind: 'error', message: formatMutationError(response.error) });
          return;
        }
        setPendingBundleImport(null);
        showStorageFeedback({
          kind: 'success',
          message: t('instructions.importedBundle', { count: payload.presets.length }),
        });
        logMessage(`Custom instruction bundle imported (${strategy})`);
      } finally {
        setIsMutatingPreset(false);
      }
    },
    [formatMutationError, showStorageFeedback, t],
  );

  const handleImportFileChange = useCallback(
    async (event: React.ChangeEvent<HTMLInputElement>) => {
      const input = event.target;
      const file = input.files?.[0];
      input.value = '';
      if (!file) return;

      setPresetActionMode('idle');
      setActionTargetPresetId(null);
      setPresetActionError(null);
      setPendingBundleImport(null);

      const preflight = preflightCustomInstructionsImportFile(file);
      if (!preflight.ok) {
        showStorageFeedback({ kind: 'error', message: formatImportError(preflight.error) });
        return;
      }

      try {
        const rawText = await file.text();
        const result = parseCustomInstructionsImport(rawText, file.name);
        if (!result.ok) {
          showStorageFeedback({ kind: 'error', message: formatImportError(result.error) });
          return;
        }

        if (result.payload.kind === 'single') {
          setIsMutatingPreset(true);
          try {
            const response = await importCustomInstructionPresets('add-single', result.payload);
            if (!response.ok) {
              showStorageFeedback({ kind: 'error', message: formatMutationError(response.error) });
              return;
            }
            setIsEditingCustom(false);
            setEditingPresetId(null);
            setSaveDeletedRecovery(false);
            showStorageFeedback({ kind: 'success', message: t('instructions.imported') });
            logMessage('Custom instructions imported');
          } finally {
            setIsMutatingPreset(false);
          }
          return;
        }

        const latestPresets = useUIStore.getState().customInstructionPresets;
        if (isInitialEmptyDefaultState({ presets: latestPresets })) {
          await executeBundleImport('replace-all', result.payload, { requireInitialEmpty: true });
        } else {
          setPendingBundleImport(result.payload);
        }
      } catch (error) {
        logger.error('Error importing custom instructions:', error);
        showStorageFeedback({ kind: 'error', message: t('instructions.importErrorRead') });
      }
    },
    [executeBundleImport, formatImportError, formatMutationError, showStorageFeedback, t],
  );

  const canDeletePreset = presets.length > 1;

  return (
    <div className="space-y-3 pt-1">
      {/* RTK / WebCodex opt-in */}
      <div className="rounded-lg bg-white dark:bg-slate-900 shadow-sm border border-slate-200 dark:border-slate-800 sidebar-card">
        <div className="px-3 py-2.5 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-medium text-slate-700 dark:text-slate-300">{t('instructions.useRtkTitle')}</div>
            <label className="flex items-center gap-1.5 shrink-0 cursor-pointer">
              <input
                type="checkbox"
                aria-label={t('instructions.useRtkTitle')}
                checked={preferences.useRtkWithWebCodex}
                onChange={e => updatePreferences({ useRtkWithWebCodex: e.target.checked })}
                className="h-4 w-4 rounded accent-indigo-600"
              />
              <span className="text-xs text-slate-500 dark:text-slate-400">{t('common.enable')}</span>
            </label>
          </div>
          <div className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
            {t('instructions.useRtkDesc')}
          </div>
        </div>
      </div>

      {/* Custom Instructions Panel */}
      <div className="rounded-lg bg-white dark:bg-slate-900 shadow-sm border border-slate-200 dark:border-slate-800 sidebar-card">
        <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-slate-700 dark:text-slate-300">{t('instructions.customTitle')}</span>
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={customInstructionsEnabled}
                disabled={isMutatingPreset}
                onChange={e => void handleCustomInstructionsToggle(e.target.checked)}
                className="h-4 w-4 rounded accent-indigo-600"
              />
              <span className="text-xs text-slate-500 dark:text-slate-400">{t('common.enable')}</span>
            </label>
          </div>
          <div className="flex items-center gap-1.5">
            {isEditingCustom ? (
              <>
                <ActionButton
                  onClick={() => void handleCustomInstructionsSave()}
                  disabled={isMutatingPreset}
                  color="green"
                  label={t('common.save')}
                />
                <ActionButton
                  onClick={handleCustomInstructionsCancel}
                  disabled={isMutatingPreset}
                  color="red"
                  label={t('common.cancel')}
                />
              </>
            ) : (
              <ActionButton
                onClick={handleStartEditCustom}
                disabled={isMutatingPreset}
                color="blue"
                label={t('common.edit')}
              />
            )}
          </div>
        </div>

        {/* Preset Selector & Inline Management Bar */}
        <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 bg-slate-50/60 dark:bg-slate-900/60 space-y-1.5">
          {presetActionMode === 'idle' && (
            <div className="flex items-center gap-1.5">
              <select
                aria-label={t('instructions.presetSelectAria')}
                value={activePreset.id}
                disabled={isEditingCustom || isMutatingPreset}
                onChange={e => void handleSelectPreset(e.target.value)}
                className="flex-1 min-w-0 h-7 px-2 text-xs rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed">
                {presets.map(preset => (
                  <option key={preset.id} value={preset.id}>
                    {getPresetDisplayName(preset, t)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                onClick={handleOpenCreatePreset}
                disabled={isEditingCustom || isMutatingPreset || presets.length >= MAX_CUSTOM_INSTRUCTION_PRESETS}
                aria-label={t('instructions.presetNew')}
                title={t('instructions.presetNew')}
                className="h-7 w-7 shrink-0 flex items-center justify-center text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed">
                +
              </button>
              <button
                type="button"
                onClick={handleOpenRenamePreset}
                disabled={isEditingCustom || isMutatingPreset}
                aria-label={t('instructions.presetRename')}
                title={t('instructions.presetRename')}
                className="h-7 w-7 shrink-0 flex items-center justify-center text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40 disabled:cursor-not-allowed">
                ✎
              </button>
              <button
                type="button"
                onClick={handleOpenDeletePreset}
                disabled={isEditingCustom || isMutatingPreset || !canDeletePreset}
                aria-label={t('instructions.presetDelete')}
                title={canDeletePreset ? t('instructions.presetDelete') : t('instructions.presetCannotDeleteLast')}
                className="h-7 w-7 shrink-0 flex items-center justify-center text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/40 dark:hover:text-rose-400 disabled:opacity-40 disabled:cursor-not-allowed">
                🗑
              </button>
            </div>
          )}

          {(presetActionMode === 'creating' || presetActionMode === 'renaming') && (
            <div className="space-y-1">
              <div className="flex items-center gap-1.5">
                <input
                  ref={presetNameInputRef}
                  type="text"
                  value={presetNameInput}
                  maxLength={MAX_CUSTOM_INSTRUCTION_PRESET_NAME_LENGTH}
                  placeholder={t('instructions.presetNamePlaceholder')}
                  onChange={e => {
                    setPresetNameInput(e.target.value);
                    if (presetActionError) setPresetActionError(null);
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleSubmitPresetName();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      handleCancelPresetAction();
                    }
                  }}
                  className="flex-1 min-w-0 h-7 px-2 text-xs rounded-md border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-200 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                />
                <button
                  type="button"
                  onClick={() => void handleSubmitPresetName()}
                  disabled={isMutatingPreset}
                  aria-label={t('instructions.presetConfirm')}
                  title={t('instructions.presetConfirm')}
                  className="h-7 w-7 shrink-0 flex items-center justify-center text-xs font-medium rounded-md bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-40">
                  ✓
                </button>
                <button
                  type="button"
                  onClick={handleCancelPresetAction}
                  disabled={isMutatingPreset}
                  aria-label={t('common.cancel')}
                  title={t('common.cancel')}
                  className="h-7 w-7 shrink-0 flex items-center justify-center text-xs font-medium rounded-md border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800">
                  ✕
                </button>
              </div>
              {presetActionError && (
                <div className="text-[11px] leading-snug text-rose-600 dark:text-rose-400">{presetActionError}</div>
              )}
            </div>
          )}

          {presetActionMode === 'confirm-delete' && actionTargetPreset && (
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-xs text-slate-700 dark:text-slate-300 truncate">
                {t('instructions.presetDeleteConfirm', { name: getPresetDisplayName(actionTargetPreset, t) })}
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <ActionButton
                  onClick={() => void handleConfirmDeletePreset()}
                  disabled={isMutatingPreset || !actionTargetPreset || !canDeletePreset}
                  color="red"
                  compact
                  label={t('instructions.presetDeleteAction')}
                />
                <ActionButton
                  onClick={handleCancelPresetAction}
                  disabled={isMutatingPreset}
                  color="slate"
                  compact
                  label={t('common.cancel')}
                />
              </div>
            </div>
          )}
        </div>

        <div className="p-3 bg-white dark:bg-slate-900 space-y-2">
          {isEditingCustom ? (
            <>
              <textarea
                ref={customTextareaRef}
                value={draftContent}
                onChange={e => setDraftContent(e.target.value)}
                placeholder={t('instructions.customPlaceholder')}
                className="w-full h-32 p-2 text-sm border border-slate-300 dark:border-slate-700 rounded-md focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-200"
              />
              {saveDeletedRecovery && (
                <div className="flex items-center justify-between gap-2 rounded-md border border-rose-200 dark:border-rose-800/60 bg-rose-50/70 dark:bg-rose-950/30 px-2 py-1.5">
                  <span className="text-[11px] text-rose-700 dark:text-rose-300">
                    {t('instructions.errorPresetNotFound')}
                  </span>
                  <ActionButton
                    onClick={() => void handleSaveDraftAsNewPreset()}
                    disabled={isMutatingPreset}
                    color="green"
                    compact
                    label={t('instructions.presetSaveAsNew')}
                  />
                </div>
              )}
            </>
          ) : (
            <>
              {!customInstructionsEnabled && (
                <div className="text-[11px] text-slate-500 dark:text-slate-400 italic">
                  {t('instructions.presetDisabledHint')}
                </div>
              )}
              <div className="max-h-32 overflow-y-auto scrollbar-thin scrollbar-thumb-slate-300 dark:scrollbar-thumb-slate-600 scrollbar-track-transparent">
                {activePreset.content ? (
                  <pre className="text-[11px] font-mono bg-slate-50 dark:bg-slate-800 p-3 rounded-md overflow-x-auto text-slate-700 dark:text-slate-300 whitespace-pre-wrap">
                    {activePreset.content}
                  </pre>
                ) : (
                  <div className="text-xs text-slate-500 dark:text-slate-400 italic p-3">
                    {t('instructions.customEmpty')}
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        <div className="px-3 py-2 border-t border-slate-200 dark:border-slate-800 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <ActionButton
              onClick={() => {
                setPresetActionMode('idle');
                setActionTargetPresetId(null);
                setPresetActionError(null);
                setPendingBundleImport(null);
                fileInputRef.current?.click();
              }}
              disabled={isEditingCustom || isMutatingPreset}
              color="blue"
              compact
              label={t('instructions.import')}
            />
            <ActionButton
              onClick={handleExportCurrentPreset}
              color="blue"
              compact
              label={t('instructions.exportCurrent')}
            />
            <ActionButton
              onClick={handleExportAllPresets}
              color="blue"
              compact
              label={t('instructions.exportAll')}
            />
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,.txt,.md,application/json,text/plain,text/markdown"
              className="hidden"
              onChange={e => void handleImportFileChange(e)}
            />
          </div>
          {pendingBundleImport && (
            <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/60 px-2 py-1.5">
              <span className="text-[11px] text-slate-700 dark:text-slate-300">
                {t('instructions.importBundlePrompt', { count: pendingBundleImport.presets.length })}
              </span>
              <div className="flex items-center gap-1">
                <ActionButton
                  onClick={() => void executeBundleImport('merge-bundle', pendingBundleImport)}
                  disabled={isMutatingPreset}
                  color="green"
                  compact
                  label={t('instructions.importBundleMerge')}
                />
                <ActionButton
                  onClick={() => void executeBundleImport('replace-all', pendingBundleImport)}
                  disabled={isMutatingPreset}
                  color="red"
                  compact
                  label={t('instructions.importBundleReplace')}
                />
                <ActionButton
                  onClick={() => setPendingBundleImport(null)}
                  disabled={isMutatingPreset}
                  color="slate"
                  compact
                  label={t('common.cancel')}
                />
              </div>
            </div>
          )}
          {storageFeedback && (
            <div
              className={cn(
                'text-[11px] leading-relaxed',
                storageFeedback.kind === 'success'
                  ? 'text-emerald-600 dark:text-emerald-400'
                  : 'text-rose-600 dark:text-rose-400',
              )}>
              {storageFeedback.message}
            </div>
          )}
        </div>
      </div>

      {/* Main Instructions Panel */}
      <div className="rounded-lg bg-white dark:bg-slate-900 shadow-sm border border-slate-200 dark:border-slate-800 sidebar-card">
        <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex justify-between items-center">
          <span className="text-sm font-medium text-slate-700 dark:text-slate-300">{t('instructions.mainTitle')}</span>
          <div className="flex items-center gap-1.5">
            {isEditing ? (
              <>
                <ActionButton onClick={handleSave} color="green" label={t('common.save')} />
                <ActionButton onClick={handleCancel} color="red" label={t('common.cancel')} />
              </>
            ) : (
              <ActionButton onClick={() => setIsEditing(true)} color="blue" label={t('common.edit')} />
            )}
          </div>
        </div>

        <div className="p-3 bg-white dark:bg-slate-900">
          {isEditing ? (
            <textarea
              value={instructions}
              onChange={e => setInstructions(e.target.value)}
              className="w-full h-64 p-2 text-sm font-mono border border-slate-300 dark:border-slate-700 rounded-md focus:outline-none focus:ring-1 focus:ring-indigo-500 focus:border-indigo-500 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-200"
            />
          ) : (
            <div className="max-h-64 overflow-y-auto scrollbar-thin scrollbar-thumb-slate-300 dark:scrollbar-thumb-slate-600 scrollbar-track-transparent">
              <pre className="text-[11px] font-mono bg-slate-50 dark:bg-slate-800 p-3 rounded-md overflow-x-auto text-slate-700 dark:text-slate-300 whitespace-pre-wrap">
                {instructions}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default InstructionManager;
