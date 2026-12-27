// Copyright (c) 2026 andrewngcanton-gif
// SPDX-License-Identifier: GPL-3.0-or-later

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_MCP_URLS,
  isLoopbackUrl,
  isNonLoopbackHttpWithCredentials,
  normalizeOriginPattern,
  useI18n,
  validateProfileConfig,
  type HttpHeaderEntry,
  type LatchedConnectionError,
  type McpProfilesFullState,
  type McpServerProfile,
  type McpTransportType,
} from '@extension/shared';
import { buttonClass, Card, Field, inputClass, primaryButtonClass, SavedTag } from '@src/ui';
import {
  createProfile,
  deleteProfile,
  forceReconnect,
  getConnectionStatus,
  getProfilesFull,
  switchProfile,
  updateProfile,
} from '@src/mcp';

const caution = 'text-xs leading-relaxed text-amber-600 dark:text-amber-500';
const errorText = 'text-xs leading-relaxed text-rose-600 dark:text-rose-400';

const StatusDot = ({ state }: { state: boolean | null }) => (
  <span
    className={
      'inline-block h-2 w-2 shrink-0 rounded-full ' +
      (state === null ? 'bg-neutral-400' : state ? 'bg-green-500' : 'bg-amber-500')
    }
  />
);

interface DraftState {
  id: string | null; // null = creating new profile
  name: string;
  transportType: McpTransportType;
  uri: string;
  bearerToken: string;
  headers: HttpHeaderEntry[];
}

const makeEmptyHeader = (): HttpHeaderEntry => ({
  id: `hdr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  key: '',
  value: '',
  enabled: true,
});

const profileToDraft = (p: McpServerProfile): DraftState => ({
  id: p.id,
  name: p.name,
  transportType: p.transportType,
  uri: p.uri,
  bearerToken: p.bearerToken ?? '',
  headers: (p.headers ?? []).map(h => ({ ...h })),
});

const newProfileDraft = (): DraftState => ({
  id: null,
  name: '',
  transportType: 'streamable-http',
  uri: '',
  bearerToken: '',
  headers: [],
});

export const McpProfilesCard = () => {
  const { t } = useI18n();
  const cardAnchorRef = useRef<HTMLDivElement | null>(null);
  const [fullState, setFullState] = useState<McpProfilesFullState | null>(null);
  const [connected, setConnected] = useState<boolean | null>(null);
  const [latchedError, setLatchedError] = useState<LatchedConnectionError | null>(null);
  const [draft, setDraft] = useState<DraftState | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [revealedHeaderIds, setRevealedHeaderIds] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [mcpErr, setMcpErr] = useState('');
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const deepLinkApplied = useRef(false);
  const fullStateRef = useRef<McpProfilesFullState | null>(null);
  fullStateRef.current = fullState;

  const isSensitiveHeaderKey = (key: string) => /auth|token|key|secret/i.test(key);

  const flashSaved = useCallback(() => {
    setSaved(true);
    clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaved(false), 1500);
  }, []);

  const refreshAll = useCallback(async (selectProfileId?: string | null) => {
    try {
      const [state, status] = await Promise.all([getProfilesFull(), getConnectionStatus()]);
      setFullState(state);
      setConnected(status.isConnected);
      setLatchedError(state.latchedError ?? status.latchedError ?? null);

      if (selectProfileId) {
        const target = state.profiles.find(p => p.id === selectProfileId);
        if (target) setDraft(profileToDraft(target));
      } else if (!deepLinkApplied.current) {
        deepLinkApplied.current = true;
        const params = new URLSearchParams(window.location.search);
        const deepId = params.get('profile');
        const target = (deepId && state.profiles.find(p => p.id === deepId)) || state.profiles.find(p => p.id === state.activeProfileId) || state.profiles[0];
        if (target) setDraft(profileToDraft(target));
        if (window.location.hash === '#mcp' || deepId) {
          setTimeout(() => cardAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 50);
        }
      }
    } catch (e) {
      setMcpErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const syncStateWithoutOverwritingDraft = useCallback(async () => {
    try {
      const [state, status] = await Promise.all([getProfilesFull(), getConnectionStatus()]);
      setFullState(state);
      setConnected(status.isConnected);
      setLatchedError(state.latchedError ?? status.latchedError ?? null);
      setDraft(prev => {
        if (!prev || prev.id === null) return prev;
        if (!state.profiles.some(p => p.id === prev.id)) {
          const fallback = state.profiles.find(p => p.id === state.activeProfileId) || state.profiles[0];
          return fallback ? profileToDraft(fallback) : null;
        }
        return prev;
      });
    } catch {
      // Ignore transient poll errors
    }
  }, []);

  useEffect(() => {
    let active = true;
    const poll = () =>
      getConnectionStatus()
        .then(s => {
          if (!active) return;
          setConnected(s.isConnected);
          if (s.latchedError !== undefined) setLatchedError(s.latchedError ?? null);
          const cur = fullStateRef.current;
          if (
            cur &&
            ((s.activeProfileId && s.activeProfileId !== cur.activeProfileId) ||
              (s.activeRevision !== undefined && s.activeRevision !== cur.activeRevision))
          ) {
            void syncStateWithoutOverwritingDraft();
          }
        })
        .catch(() => active && setConnected(null));
    const iv = setInterval(poll, 5000);
    const onMessage = (message: { type?: string }) => {
      if (message?.type === 'mcp:profiles-updated' && active) {
        void syncStateWithoutOverwritingDraft();
      }
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => {
      active = false;
      clearInterval(iv);
      chrome.runtime.onMessage.removeListener(onMessage);
    };
  }, [syncStateWithoutOverwritingDraft]);

  const requestOriginPermissionSyncGesture = async (uri: string): Promise<boolean> => {
    if (isLoopbackUrl(uri)) return true;
    const pattern = normalizeOriginPattern(uri);
    if (!pattern) return true;
    // MUST call chrome.permissions.request directly without awaiting contains() first to preserve user gesture.
    const granted = await chrome.permissions.request({ origins: [pattern] });
    if (!granted) {
      setMcpErr(t('options.permissionDenied', { pattern }));
    }
    return granted;
  };

  const handleSwitch = async (profile: McpServerProfile) => {
    setMcpErr('');
    // 1. Synchronous validation BEFORE any await
    const validation = validateProfileConfig(profile);
    if (!validation.ok) {
      setMcpErr(validation.error);
      return;
    }
    // 2. Request host permission in user gesture BEFORE any storage/RPC await
    const permOk = await requestOriginPermissionSyncGesture(validation.uri);
    if (!permOk) return;

    setBusy(true);
    try {
      const res = await switchProfile(profile.id);
      if (!res.success && res.error) {
        setMcpErr(res.error);
      } else {
        flashSaved();
      }
      await refreshAll(profile.id);
    } catch (e) {
      setMcpErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async (reconnect: boolean) => {
    if (!draft) return;
    setMcpErr('');

    // 1. Synchronous validation BEFORE any await
    const validation = validateProfileConfig(draft);
    if (!validation.ok) {
      setMcpErr(validation.error);
      return;
    }

    const isCreating = draft.id === null;
    const isActive = !isCreating && fullState?.activeProfileId === draft.id;

    // 2. Request permission ONLY when Save & Reconnect on active profile (never for inactive save)
    if (isActive && reconnect) {
      const permOk = await requestOriginPermissionSyncGesture(validation.uri);
      if (!permOk) return;
    }

    setBusy(true);
    try {
      if (draft.id === null) {
        const res = await createProfile({
          name: draft.name.trim() || 'MCP Server',
          transportType: draft.transportType,
          uri: validation.uri,
          bearerToken: draft.transportType === 'websocket' ? undefined : draft.bearerToken,
          headers: draft.transportType === 'websocket' ? undefined : draft.headers,
        });
        if (!res.success) {
          setMcpErr(res.error || 'Failed to create profile');
          return;
        }
        flashSaved();
        await refreshAll(res.profile?.id ?? null);
      } else {
        const res = await updateProfile(
          draft.id,
          {
            name: draft.name.trim() || 'MCP Server',
            transportType: draft.transportType,
            uri: validation.uri,
            bearerToken: draft.transportType === 'websocket' ? '' : draft.bearerToken,
            headers: draft.transportType === 'websocket' ? [] : draft.headers,
          },
          reconnect,
        );
        if (!res.success) {
          if (res.code === 'busy' || res.code === 'invalid_config' || res.code === 'permission_required') {
            setMcpErr(res.error || 'Failed to update profile');
            const status = await getConnectionStatus().catch(() => null);
            if (status) {
              setConnected(status.isConnected);
              if (status.latchedError !== undefined) setLatchedError(status.latchedError ?? null);
            }
            return;
          }
          await refreshAll(draft.id);
          if (res.code !== 'auth_failed' && res.error) {
            setMcpErr(res.error);
          }
        } else {
          flashSaved();
          await refreshAll(draft.id);
        }
      }
    } catch (e) {
      setMcpErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setMcpErr('');
    setBusy(true);
    try {
      const res = await deleteProfile(id);
      if (!res.success && res.error) {
        setMcpErr(res.error);
        return;
      }
      flashSaved();
      const nextActiveId = res.state?.activeProfileId ?? null;
      await refreshAll(nextActiveId);
    } catch (e) {
      setMcpErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleManualReconnect = async () => {
    setMcpErr('');
    const activeProfile = fullState?.profiles.find(p => p.id === fullState.activeProfileId);
    if (activeProfile && latchedError?.code === 'permission_required') {
      const permOk = await requestOriginPermissionSyncGesture(activeProfile.uri);
      if (!permOk) return;
    }
    setBusy(true);
    try {
      const res = await forceReconnect();
      if (res.error) setMcpErr(res.error);
      await refreshAll();
    } catch (e) {
      setMcpErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleGrantLocalPermissionAndReconnect = async () => {
    setMcpErr('');
    const active = fullState?.profiles.find(p => p.id === fullState.activeProfileId);
    if (!active) return;
    const pattern = normalizeOriginPattern(active.uri);
    if (pattern) {
      const granted = await chrome.permissions.request({ origins: [pattern] });
      if (!granted) {
        setMcpErr(t('options.permissionDenied', { pattern }));
        return;
      }
    }
    setBusy(true);
    try {
      const res = await forceReconnect();
      if (res.error) setMcpErr(res.error);
      await refreshAll();
    } catch (e) {
      setMcpErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const activeProfile = fullState?.profiles.find(p => p.id === fullState.activeProfileId) ?? null;
  const isEditingActive = Boolean(draft && draft.id && draft.id === fullState?.activeProfileId);
  const showPlaintextWarn = Boolean(draft && isNonLoopbackHttpWithCredentials(draft));

  return (
    <div id="mcp" ref={cardAnchorRef}>
      <Card title={t('options.mcpServerTitle')} description={t('options.mcpProfilesDesc')}>
        {/* Active status & latched error banner */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-neutral-200 bg-neutral-50 px-3.5 py-2.5 dark:border-neutral-800 dark:bg-neutral-950">
          <div className="flex items-center gap-2 text-xs">
            <StatusDot state={connected} />
            <span className="font-medium text-neutral-800 dark:text-neutral-200">
              {activeProfile?.name || 'Default'}
            </span>
            <span className="text-neutral-500 dark:text-neutral-400">
              {connected === null ? t('common.unknown') : connected ? t('server.connected') : t('server.disconnected')}
            </span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className={buttonClass}
              disabled={busy}
              onClick={handleManualReconnect}>
              {latchedError?.code === 'permission_required' ? t('options.grantAndReconnect') : t('options.reconnect')}
            </button>
            {activeProfile && isLoopbackUrl(activeProfile.uri) && Boolean(normalizeOriginPattern(activeProfile.uri)) && connected === false && latchedError?.code !== 'permission_required' && (
              <button
                type="button"
                className={buttonClass}
                disabled={busy}
                onClick={handleGrantLocalPermissionAndReconnect}>
                {t('options.grantLocalHostPermission')}
              </button>
            )}
            <button
              type="button"
              className={buttonClass}
              disabled={busy}
              onClick={() => {
                setMcpErr('');
                setShowToken(false);
                setDraft(newProfileDraft());
              }}>
              + {t('options.addProfile')}
            </button>
          </div>
        </div>

        {latchedError ? (
          <div className="rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/30 dark:text-rose-300">
            {latchedError.summary}
          </div>
        ) : null}

        {/* Profile list */}
        {fullState && fullState.profiles.length > 0 ? (
          <ul className="flex flex-col gap-2">
            {fullState.profiles.map(p => {
              const isActive = p.id === fullState.activeProfileId;
              const isSelected = draft?.id === p.id;
              const enabledHeaderCount = (p.headers ?? []).filter(h => h.enabled && h.key.trim()).length;
              const hasToken = Boolean(p.bearerToken?.trim()) && p.transportType !== 'websocket';
              return (
                <li
                  key={p.id}
                  className={
                    'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs transition ' +
                    (isSelected
                      ? 'border-neutral-500 bg-neutral-100/80 dark:border-neutral-500 dark:bg-neutral-800/70'
                      : 'border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900')
                  }>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-neutral-900 dark:text-neutral-100">{p.name}</span>
                      {isActive ? (
                        <span className="rounded bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-800 dark:bg-green-900/40 dark:text-green-300">
                          {t('options.activeBadge')}
                        </span>
                      ) : null}
                      <span className="rounded bg-neutral-200 px-1.5 py-0.5 text-[10px] text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
                        {p.transportType}
                      </span>
                      {hasToken ? (
                        <span className="rounded bg-blue-100 px-1.5 py-0.5 text-[10px] text-blue-800 dark:bg-blue-900/40 dark:text-blue-300">
                          {t('options.authConfigured')}
                        </span>
                      ) : null}
                      {enabledHeaderCount > 0 && p.transportType !== 'websocket' ? (
                        <span className="rounded bg-neutral-200 px-1.5 py-0.5 text-[10px] text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">
                          {t('options.headersCount', { count: enabledHeaderCount })}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 truncate font-mono text-[11px] text-neutral-500 dark:text-neutral-400">
                      {p.uri}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {!isActive ? (
                      <button
                        type="button"
                        className={buttonClass}
                        disabled={busy}
                        onClick={() => handleSwitch(p)}>
                        {t('options.switchProfile')}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={buttonClass}
                      disabled={busy}
                      onClick={() => {
                        setMcpErr('');
                        setShowToken(false);
                        setDraft(profileToDraft(p));
                      }}>
                      {t('options.editProfile')}
                    </button>
                    {fullState.profiles.length > 1 ? (
                      <button
                        type="button"
                        className={buttonClass}
                        disabled={busy}
                        onClick={() => handleDelete(p.id)}>
                        {t('options.deleteProfile')}
                      </button>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}

        {/* Profile editor */}
        {draft ? (
          <div className="flex flex-col gap-3 rounded-lg border border-neutral-200 bg-neutral-50/70 p-4 dark:border-neutral-800 dark:bg-neutral-950/60">
            <Field label={t('options.profileNameLabel')}>
              <input
                className={inputClass}
                placeholder="My MCP Server"
                value={draft.name}
                onChange={e => setDraft({ ...draft, name: e.target.value })}
              />
            </Field>

            <Field label={t('options.transportLabel')}>
              <select
                className={inputClass}
                value={draft.transportType}
                onChange={e => {
                  const nextType = e.target.value as McpTransportType;
                  setDraft({
                    ...draft,
                    transportType: nextType,
                    uri: draft.uri || DEFAULT_MCP_URLS[nextType],
                  });
                }}>
                <option value="streamable-http">Streamable HTTP</option>
                <option value="sse">SSE</option>
                <option value="websocket">WebSocket</option>
              </select>
            </Field>

            <Field label={t('options.serverUrlLabel')}>
              <input
                className={inputClass}
                placeholder={DEFAULT_MCP_URLS[draft.transportType]}
                value={draft.uri}
                onChange={e => setDraft({ ...draft, uri: e.target.value })}
              />
            </Field>

            {draft.transportType === 'websocket' ? (
              <p className="text-xs text-neutral-500 dark:text-neutral-400">{t('options.wsNoHeadersNote')}</p>
            ) : (
              <>
                <Field label={t('options.bearerTokenLabel')}>
                  <div className="flex gap-2">
                    <input
                      type={showToken ? 'text' : 'password'}
                      autoComplete="off"
                      className={inputClass}
                      placeholder={t('options.bearerTokenPlaceholder')}
                      value={draft.bearerToken}
                      onChange={e => setDraft({ ...draft, bearerToken: e.target.value })}
                    />
                    <button
                      type="button"
                      className={buttonClass}
                      onClick={() => setShowToken(s => !s)}>
                      {showToken ? t('options.hide') : t('options.show')}
                    </button>
                  </div>
                </Field>

                <Field label={t('options.customHeadersLabel')}>
                  <div className="flex flex-col gap-2">
                    {draft.headers.map((h, idx) => (
                      <div key={h.id} className="flex items-center gap-2">
                        <input
                          type="checkbox"
                          checked={h.enabled}
                          onChange={e => {
                            const next = draft.headers.map((item, i) =>
                              i === idx ? { ...item, enabled: e.target.checked } : item,
                            );
                            setDraft({ ...draft, headers: next });
                          }}
                        />
                        <input
                          className={inputClass}
                          placeholder={t('options.headerKeyPlaceholder')}
                          value={h.key}
                          onChange={e => {
                            const next = draft.headers.map((item, i) =>
                              i === idx ? { ...item, key: e.target.value } : item,
                            );
                            setDraft({ ...draft, headers: next });
                          }}
                        />
                        <input
                          type={isSensitiveHeaderKey(h.key) && !revealedHeaderIds[h.id] ? 'password' : 'text'}
                          autoComplete="off"
                          className={inputClass}
                          placeholder={t('options.headerValuePlaceholder')}
                          value={h.value}
                          onChange={e => {
                            const next = draft.headers.map((item, i) =>
                              i === idx ? { ...item, value: e.target.value } : item,
                            );
                            setDraft({ ...draft, headers: next });
                          }}
                        />
                        {isSensitiveHeaderKey(h.key) && (
                          <button
                            type="button"
                            className={buttonClass}
                            onClick={() =>
                              setRevealedHeaderIds(prev => ({ ...prev, [h.id]: !prev[h.id] }))
                            }>
                            {revealedHeaderIds[h.id] ? t('options.hide') : t('options.show')}
                          </button>
                        )}
                        <button
                          type="button"
                          className={buttonClass}
                          aria-label="Remove header"
                          onClick={() =>
                            setDraft({ ...draft, headers: draft.headers.filter((_, i) => i !== idx) })
                          }>
                          ×
                        </button>
                      </div>
                    ))}
                    <div>
                      <button
                        type="button"
                        className={buttonClass}
                        onClick={() => setDraft({ ...draft, headers: [...draft.headers, makeEmptyHeader()] })}>
                        + {t('options.addHeader')}
                      </button>
                    </div>
                  </div>
                </Field>
              </>
            )}

            {showPlaintextWarn ? <p className={caution}>{t('options.httpPlaintextWarning')}</p> : null}

            <div className="flex flex-wrap items-center gap-2 pt-1">
              {draft.id === null ? (
                <button
                  type="button"
                  className={primaryButtonClass}
                  disabled={busy}
                  onClick={() => handleSave(false)}>
                  {t('options.createProfile')}
                </button>
              ) : isEditingActive ? (
                <>
                  <button
                    type="button"
                    data-testid="mcp-save-reconnect"
                    className={primaryButtonClass}
                    disabled={busy}
                    onClick={() => handleSave(true)}>
                    {t('options.saveAndReconnect')}
                  </button>
                  <button
                    type="button"
                    className={buttonClass}
                    disabled={busy}
                    onClick={() => handleSave(false)}>
                    {t('options.saveOnly')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={primaryButtonClass}
                  disabled={busy}
                  onClick={() => handleSave(false)}>
                  {t('common.save')}
                </button>
              )}
              <SavedTag show={saved} />
            </div>
          </div>
        ) : null}

        {mcpErr ? <span className={errorText}>{mcpErr}</span> : null}
      </Card>
    </div>
  );
};
