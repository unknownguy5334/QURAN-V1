import React, { useEffect, useMemo, useRef, useState } from 'react';
import { onAuthStateChanged, signInWithPopup, signOut, type User } from 'firebase/auth';
import { auth, googleProvider } from '../lib/firebase';
import {
  cancelBatchRenderJob,
  DEFAULT_ACCOUNT_PRESETS,
  DEFAULT_COOLDOWN_SETTINGS,
  disconnectTikTokServer,
  fetchBatchRenderJob,
  fetchCleanReciterPool,
  fetchTikTokConfig,
  listBatchRenderJobs,
  MANAGED_TIKTOK_ACCOUNTS,
  planDailyBatch,
  startBatchRenderJob,
  startTikTokAuth,
  swapDailyBatchSlot,
  syncTikTokConnectedAccount,
  uploadProjectToTikTokInbox,
  VISUAL_PRESET_OPTIONS,
  type BatchItemStatus,
  type BatchJob,
  type BatchJobItem,
  type CleanReciter,
  type CooldownSettings,
  type ManagedTikTokAccountId,
  type PlannedSlot,
  type ReciterPoolResponse,
  type TikTokConfigResponse,
  type UsageHistoryItem,
  type VisualPresetId,
} from '../lib/dailyBatchApi';
import {
  buildDefaultAccounts,
  clearUsageHistory,
  disconnectStoredTikTokAccount,
  exportBackupJson,
  importBackupJson,
  loadBatchSessions,
  loadCooldownSettings,
  loadTikTokAccounts,
  loadUsageHistory,
  rotateStoredTikTokToken,
  saveAccountVisualPreset,
  saveBatchSession,
  saveConnectedTikTokAccount,
  saveCooldownSettings,
  saveUsageHistoryEntries,
  type StoredBatchSession,
  type StoredTikTokAccount,
} from '../lib/dailyBatchStore';

interface DailyBatchPanelProps {
  onOpenProjectInEditor: (projectId: string) => void;
  onRefreshProjects: () => void;
}

const STATUS_LABELS: Record<BatchItemStatus, string> = {
  queued: 'Queued',
  fetching_audio: 'Fetching audio',
  aligning: 'Aligning',
  rendering: 'Rendering MP4',
  uploading: 'Sending to TikTok',
  in_inbox: 'In TikTok Inbox',
  ready: 'Ready',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

function sourceBadgeLabel(source: CleanReciter['source'], hasMfa = false): string {
  if (hasMfa) return 'MFA Quran Hafs';
  if (source === 'quran-com-timestamped') return 'Quran.com audio';
  if (source === 'quran-com-ayah') return 'Ayah audio';
  return 'QuranicAudio';
}

export function DailyBatchPanel({ onOpenProjectInEditor, onRefreshProjects }: DailyBatchPanelProps) {
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [tiktokConfig, setTiktokConfig] = useState<TikTokConfigResponse | null>(null);
  const [accounts, setAccounts] = useState<Record<ManagedTikTokAccountId, StoredTikTokAccount>>(() => buildDefaultAccounts('guest'));
  const [settings, setSettings] = useState<CooldownSettings>({ ...DEFAULT_COOLDOWN_SETTINGS });
  const [history, setHistory] = useState<UsageHistoryItem[]>([]);
  const [recentSessions, setRecentSessions] = useState<StoredBatchSession[]>([]);
  const [reciterPool, setReciterPool] = useState<ReciterPoolResponse | null>(null);
  const [reciterSearch, setReciterSearch] = useState('');
  const [showReciters, setShowReciters] = useState(false);
  const [showSettings, setShowSettings] = useState(false);

  const [mode, setMode] = useState<'full' | 'quick'>('full');
  const [slots, setSlots] = useState<PlannedSlot[]>([]);
  const [planning, setPlanning] = useState(false);
  const [activeJob, setActiveJob] = useState<BatchJob | null>(null);
  const [cancellingBatch, setCancellingBatch] = useState(false);
  const [pushingSlotId, setPushingSlotId] = useState<string | null>(null);
  const [connectingAcct, setConnectingAcct] = useState<ManagedTikTokAccountId | null>(null);
  const [notice, setNotice] = useState<{ type: 'success' | 'error' | 'info'; text: string } | null>(null);

  const popupRef = useRef<Window | null>(null);
  const connectingAcctRef = useRef<ManagedTikTokAccountId | null>(null);
  const savedHistoryKeysRef = useRef<Set<string>>(new Set());
  const savedRotatedRef = useRef<Set<string>>(new Set());
  const importInputRef = useRef<HTMLInputElement>(null);

  const canWriteCloud = Boolean(user && user.emailVerified);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (u) => {
      setUser(u);
      setAuthReady(true);
    });
    return () => unsub();
  }, []);

  useEffect(() => {
    void fetchTikTokConfig().then(setTiktokConfig).catch(() => {});
    void fetchCleanReciterPool(false).then(setReciterPool).catch(() => {});
    void listBatchRenderJobs()
      .then(({ jobs }) => {
        const runningOrLatest = jobs.find((j) => j.status === 'running') || jobs[0] || null;
        if (runningOrLatest) setActiveJob(runningOrLatest);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!user) {
      setAccounts(buildDefaultAccounts('guest'));
      setHistory([]);
      setRecentSessions([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const [accts, cfg, hist, sessions] = await Promise.all([
          loadTikTokAccounts(user.uid),
          loadCooldownSettings(user.uid),
          loadUsageHistory(user.uid, 500),
          loadBatchSessions(user.uid, 20),
        ]);
        if (cancelled) return;
        setAccounts(accts);
        setSettings(cfg);
        setHistory(hist);
        setRecentSessions(sessions);
      } catch (err) {
        if (!cancelled) {
          setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not load cloud batch state.' });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [user]);

  // Poll active batch job until terminal state and persist updates to Firestore
  useEffect(() => {
    if (!activeJob || activeJob.status !== 'running') return;
    let stopped = false;
    const sessionId = activeJob.sessionId;
    const tick = async () => {
      try {
        const updated = await fetchBatchRenderJob(sessionId);
        if (stopped) return;
        setActiveJob(updated);

        if (canWriteCloud && user) {
          // Persist newly rotated TikTok tokens
          for (const rot of updated.rotatedTokens || []) {
            const rotKey = `${sessionId}:${rot.accountId}:${rot.sealedToken.slice(-16)}`;
            if (!savedRotatedRef.current.has(rotKey)) {
              savedRotatedRef.current.add(rotKey);
              void rotateStoredTikTokToken(user.uid, rot.accountId, rot.sealedToken, accounts[rot.accountId]).catch(() => {});
              setAccounts((prev) => ({
                ...prev,
                [rot.accountId]: { ...prev[rot.accountId], sealedToken: rot.sealedToken, connected: true },
              }));
            }
          }
          // Persist new history entries incrementally
          const unsaved = (updated.newHistoryEntries || []).filter((e) => {
            const k = `${e.sessionId}:${e.accountId}:${e.passageKey}`;
            return !savedHistoryKeysRef.current.has(k);
          });
          if (unsaved.length) {
            for (const e of unsaved) {
              savedHistoryKeysRef.current.add(`${e.sessionId}:${e.accountId}:${e.passageKey}`);
            }
            void saveUsageHistoryEntries(user.uid, unsaved)
              .then(() => setHistory((prev) => [...unsaved, ...prev]))
              .catch(() => {});
          }
          void saveBatchSession(user.uid, updated).catch(() => {});
        }

        if (updated.status !== 'running') {
          setCancellingBatch(false);
          onRefreshProjects();
          if (canWriteCloud && user) {
            void loadBatchSessions(user.uid, 20).then(setRecentSessions).catch(() => {});
          }
          setNotice({
            type: updated.status === 'completed' ? 'success' : updated.status === 'failed' ? 'error' : 'info',
            text: updated.status === 'cancelled'
              ? `Batch render cancelled (${updated.completedVideos}/${updated.totalVideos} videos completed before cancelling).`
              : `Batch finished: ${updated.completedVideos}/${updated.totalVideos} videos rendered${updated.uploadedVideos ? `, ${updated.uploadedVideos} sent to TikTok Inbox` : ''}.`,
          });
          return;
        }
      } catch {
        // Keep polling on transient network blips
      }
      if (!stopped) setTimeout(tick, 2200);
    };
    const timer = setTimeout(tick, 1800);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [activeJob?.sessionId, activeJob?.status, canWriteCloud, user, accounts, onRefreshProjects]);

  // Listen strictly to same-origin OAuth popup messages from our TikTok callback
  useEffect(() => {
    const onMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (popupRef.current && event.source !== popupRef.current) return;
      const data = event.data as { type?: string; accountId?: ManagedTikTokAccountId; error?: string } | null;
      if (!data || typeof data.type !== 'string') return;
      if (data.type === 'TIKTOK_OAUTH_SUCCESS' && data.accountId) {
        await finalizeOAuthSync(data.accountId);
      } else if (data.type === 'TIKTOK_OAUTH_ERROR') {
        setConnectingAcct(null);
        connectingAcctRef.current = null;
        setNotice({ type: 'error', text: data.error || 'TikTok authorization did not complete.' });
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });

  async function finalizeOAuthSync(accountId: ManagedTikTokAccountId) {
    try {
      const { account } = await syncTikTokConnectedAccount(accountId);
      if (!account) {
        setConnectingAcct(null);
        connectingAcctRef.current = null;
        return;
      }
      const normalizedIncoming = (account.username || '').trim().toLowerCase();
      const duplicateSlot = MANAGED_TIKTOK_ACCOUNTS.find((otherId) => {
        if (otherId === accountId) return false;
        const other = accounts[otherId];
        if (!other?.connected) return false;
        return (other.username || '').trim().toLowerCase() === normalizedIncoming && normalizedIncoming.length > 0;
      });
      if (duplicateSlot) {
        setNotice({
          type: 'error',
          text: `@${account.username} is already connected to ${duplicateSlot}. Click "Switch TikTok account" (log out of tiktok.com) and try connecting ${accountId} again.`,
        });
        return;
      }
      const preset = accounts[accountId]?.visualPreset || DEFAULT_ACCOUNT_PRESETS[accountId];
      setAccounts((prev) => ({
        ...prev,
        [accountId]: {
          ownerId: user?.uid || 'guest',
          accountId,
          username: account.username,
          displayName: account.displayName,
          connected: true,
          expiresAt: account.expiresAt,
          connectedAt: account.connectedAt,
          visualPreset: preset,
          sealedToken: account.sealedToken,
        },
      }));
      if (canWriteCloud && user) {
        await saveConnectedTikTokAccount(user.uid, account, preset);
      }
      setNotice({ type: 'success', text: `Connected @${account.username} (${accountId}).` });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Failed to save TikTok connection.' });
    } finally {
      setConnectingAcct(null);
      connectingAcctRef.current = null;
    }
  }

  async function handleConnectAccount(accountId: ManagedTikTokAccountId) {
    if (!tiktokConfig?.configured) {
      setNotice({
        type: 'error',
        text: 'TikTok OAuth is not configured on the server yet. Set TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET.',
      });
      return;
    }
    setConnectingAcct(accountId);
    connectingAcctRef.current = accountId;
    setNotice(null);
    try {
      const { url } = await startTikTokAuth(accountId);
      const popup = window.open(url, `tiktok_oauth_${accountId}`, 'width=540,height=720,scrollbars=yes,resizable=yes');
      if (!popup) {
        setConnectingAcct(null);
        connectingAcctRef.current = null;
        setNotice({ type: 'error', text: 'Popup was blocked. Allow popups for this site to connect TikTok.' });
        return;
      }
      popupRef.current = popup;
      const pollClose = window.setInterval(() => {
        if (!popup || popup.closed) {
          window.clearInterval(pollClose);
          const pending = connectingAcctRef.current;
          if (pending === accountId) {
            void finalizeOAuthSync(accountId);
          }
        }
      }, 650);
    } catch (err) {
      setConnectingAcct(null);
      connectingAcctRef.current = null;
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not start TikTok OAuth.' });
    }
  }

  async function handleDisconnectAccount(accountId: ManagedTikTokAccountId) {
    try {
      await disconnectTikTokServer(accountId);
      if (canWriteCloud && user) {
        await disconnectStoredTikTokAccount(user.uid, accountId, accounts[accountId]);
      }
      setAccounts((prev) => ({
        ...prev,
        [accountId]: {
          ...prev[accountId],
          connected: false,
          expiresAt: 0,
          sealedToken: undefined,
          connectedAt: undefined,
        },
      }));
      setNotice({ type: 'info', text: `Disconnected ${accountId}.` });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not disconnect account.' });
    }
  }

  async function handlePresetChange(accountId: ManagedTikTokAccountId, visualPreset: VisualPresetId) {
    setAccounts((prev) => ({
      ...prev,
      [accountId]: { ...prev[accountId], visualPreset },
    }));
    setSlots((prev) => prev.map((s) => (s.accountId === accountId ? { ...s, visualPreset } : s)));
    if (canWriteCloud && user) {
      try {
        await saveAccountVisualPreset(user.uid, accountId, visualPreset, accounts[accountId]);
      } catch (err) {
        setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not save visual preset.' });
      }
    }
  }

  async function handleSignIn() {
    try {
      await signInWithPopup(auth, googleProvider);
      setNotice({ type: 'success', text: 'Signed in with Google. Your accounts and history sync to Firestore.' });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Google sign-in failed.' });
    }
  }

  async function handleSignOut() {
    await signOut(auth);
    setNotice({ type: 'info', text: 'Signed out.' });
  }

  async function handlePreviewPlan(nextMode: 'full' | 'quick' = mode) {
    setPlanning(true);
    setNotice(null);
    try {
      const accountPresets = {} as Record<ManagedTikTokAccountId, VisualPresetId>;
      for (const acct of MANAGED_TIKTOK_ACCOUNTS) {
        accountPresets[acct] = accounts[acct]?.visualPreset || DEFAULT_ACCOUNT_PRESETS[acct];
      }
      const res = await planDailyBatch({
        mode: nextMode,
        history,
        settings,
        accountPresets,
      });
      setSlots(res.slots);
      setNotice({
        type: 'info',
        text: `Planned ${res.slots.length} unique videos from ${res.reciterCounts.total} clean Hafs reciters and ${res.passagePoolSize} passages.`,
      });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not plan daily batch.' });
    } finally {
      setPlanning(false);
    }
  }

  async function handleSwap(slotId: string, swapMode: 'reciter' | 'verse') {
    if (!slots.length) return;
    try {
      const res = await swapDailyBatchSlot({ slots, slotId, mode: swapMode, history, settings });
      setSlots(res.slots);
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not swap slot.' });
    }
  }

  async function handleStartBatch() {
    if (activeJob?.status === 'running') return;
    let planToRun = slots;
    if (!planToRun.length || planToRun.length !== (mode === 'quick' ? 4 : 12)) {
      setPlanning(true);
      try {
        const accountPresets = {} as Record<ManagedTikTokAccountId, VisualPresetId>;
        for (const acct of MANAGED_TIKTOK_ACCOUNTS) {
          accountPresets[acct] = accounts[acct]?.visualPreset || DEFAULT_ACCOUNT_PRESETS[acct];
        }
        const res = await planDailyBatch({ mode, history, settings, accountPresets });
        planToRun = res.slots;
        setSlots(res.slots);
      } catch (err) {
        setPlanning(false);
        setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not build batch plan.' });
        return;
      }
      setPlanning(false);
    }

    const sealedTokens: Record<string, string> = {};
    for (const acct of MANAGED_TIKTOK_ACCOUNTS) {
      if (accounts[acct]?.connected && accounts[acct]?.sealedToken) {
        sealedTokens[acct] = accounts[acct].sealedToken!;
      }
    }

    const connectedTargets = MANAGED_TIKTOK_ACCOUNTS.filter((a) => Boolean(sealedTokens[a]));
    const missingTargets = MANAGED_TIKTOK_ACCOUNTS.filter((a) => !sealedTokens[a]);
    try {
      const job = await startBatchRenderJob({
        slots: planToRun,
        autoPushToTikTok: settings.autoPushToTikTok,
        sealedTokens,
        history,
        settings,
      });
      setActiveJob(job);
      if (canWriteCloud && user) {
        void saveBatchSession(user.uid, job).catch(() => {});
      }
      const pushSummary = settings.autoPushToTikTok
        ? ` Auto-push active for: ${connectedTargets.length ? connectedTargets.join(', ') : 'none (connect accounts first)'}${missingTargets.length && connectedTargets.length ? ` · Missing: ${missingTargets.join(', ')}` : ''}.`
        : '';
      setNotice({ type: 'info', text: `Started generating ${job.totalVideos} Quran videos sequentially.${pushSummary}` });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not start batch job.' });
    }
  }

  async function handleCancelBatch() {
    if (!activeJob || activeJob.status !== 'running' || cancellingBatch) return;
    setCancellingBatch(true);
    setNotice(null);
    try {
      const updated = await cancelBatchRenderJob(activeJob.sessionId);
      setActiveJob(updated);
      onRefreshProjects();
      if (canWriteCloud && user) {
        void saveBatchSession(user.uid, updated).catch(() => {});
        void loadBatchSessions(user.uid, 20).then(setRecentSessions).catch(() => {});
      }
      setNotice({
        type: 'info',
        text: `Batch render cancelled (${updated.completedVideos}/${updated.totalVideos} videos completed before cancelling).`,
      });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not cancel batch render.' });
    } finally {
      setCancellingBatch(false);
    }
  }

  async function handlePushItemToTikTok(item: BatchJobItem) {
    if (!item.projectId) return;
    const acct = accounts[item.accountId];
    if (!acct?.connected || !acct.sealedToken) {
      setNotice({ type: 'error', text: `Connect ${item.accountId} before sending to TikTok Inbox.` });
      return;
    }
    setPushingSlotId(item.slotId);
    setNotice(null);
    try {
      const res = await uploadProjectToTikTokInbox({
        accountId: item.accountId,
        projectId: item.projectId,
        sealedToken: acct.sealedToken,
      });
      if (res.rotatedSealedToken) {
        setAccounts((prev) => ({
          ...prev,
          [item.accountId]: { ...prev[item.accountId], sealedToken: res.rotatedSealedToken },
        }));
        if (canWriteCloud && user) {
          void rotateStoredTikTokToken(user.uid, item.accountId, res.rotatedSealedToken, acct).catch(() => {});
        }
      }
      setActiveJob((prev) => {
        if (!prev) return prev;
        const nextItems = prev.items.map((it) =>
          it.slotId === item.slotId ? { ...it, status: 'in_inbox' as BatchItemStatus, publishId: res.publishId, error: undefined } : it,
        );
        const uploadedCount = nextItems.filter((it) => it.status === 'in_inbox').length;
        const nextJob: BatchJob = { ...prev, items: nextItems, uploadedVideos: uploadedCount };
        if (canWriteCloud && user) {
          void saveBatchSession(user.uid, nextJob).catch(() => {});
        }
        return nextJob;
      });
      setNotice({ type: 'success', text: `Sent ${item.passage.passageKey} MP4 to ${item.accountId} TikTok Drafts/Inbox.` });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'TikTok Inbox upload failed.' });
    } finally {
      setPushingSlotId(null);
    }
  }

  async function handleSaveSettings(next: CooldownSettings) {
    setSettings(next);
    if (canWriteCloud && user) {
      try {
        await saveCooldownSettings(user.uid, next);
      } catch (err) {
        setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not save settings.' });
      }
    }
  }

  async function handleExportBackup() {
    if (!user) {
      setNotice({ type: 'error', text: 'Sign in with Google first to export your Firestore backup.' });
      return;
    }
    try {
      const json = await exportBackupJson(user.uid);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `quran-batch-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not export backup.' });
    }
  }

  async function handleImportBackup(file?: File) {
    if (!file || !canWriteCloud || !user) return;
    try {
      const text = await file.text();
      const res = await importBackupJson(user.uid, text);
      const [hist, cfg] = await Promise.all([loadUsageHistory(user.uid, 500), loadCooldownSettings(user.uid)]);
      setHistory(hist);
      setSettings(cfg);
      setNotice({ type: 'success', text: `Imported ${res.historyImported} history records.` });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Invalid backup JSON file.' });
    }
  }

  async function handleClearHistory() {
    if (!canWriteCloud || !user) return;
    try {
      await clearUsageHistory(user.uid);
      setHistory([]);
      setNotice({ type: 'info', text: 'Cleared usage history.' });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not clear history.' });
    }
  }

  const filteredReciters = useMemo(() => {
    const q = reciterSearch.trim().toLowerCase();
    const list = reciterPool?.reciters || [];
    if (!q) return list;
    return list.filter(
      (r) => r.name.toLowerCase().includes(q) || r.style.toLowerCase().includes(q) || r.source.toLowerCase().includes(q),
    );
  }, [reciterPool, reciterSearch]);

  const groupedSlots = useMemo(() => {
    const map = new Map<ManagedTikTokAccountId, PlannedSlot[]>();
    for (const acct of MANAGED_TIKTOK_ACCOUNTS) map.set(acct, []);
    for (const s of slots) {
      const arr = map.get(s.accountId) || [];
      arr.push(s);
      map.set(s.accountId, arr);
    }
    return map;
  }, [slots]);

  const overallProgress = activeJob && activeJob.totalVideos > 0
    ? Math.round(activeJob.items.reduce((sum, it) => sum + it.progress, 0) / activeJob.totalVideos)
    : 0;

  return (
    <section className="batch-shell" aria-label="Daily Batch automation">
      <div className="batch-header">
        <div>
          <div className="section-kicker">ONE-CLICK AUTOMATION · VIDEO ONLY</div>
          <h2>Daily Batch</h2>
          <p className="editor-subcopy">
            Generate unique synced Quran MP4 videos for your 4 managed TikTok accounts and optionally send them directly to TikTok Drafts/Inbox. No captions or hashtags are generated.
          </p>
        </div>
        <div className="batch-auth-box">
          {!authReady ? (
            <span className="batch-muted">Checking sign-in…</span>
          ) : user ? (
            <>
              <div className="batch-user-meta">
                <strong>{user.displayName || user.email}</strong>
                <small>{user.emailVerified ? 'Firestore sync active' : 'Verify email to save changes'}</small>
              </div>
              <button type="button" className="editor-ghost-btn" onClick={() => void handleSignOut()}>
                Sign out
              </button>
            </>
          ) : (
            <button type="button" className="studio-link-btn" onClick={() => void handleSignIn()}>
              Sign in with Google →
            </button>
          )}
        </div>
      </div>

      {notice && (
        <div className={`notice ${notice.type}`} role="status" style={{ marginBottom: 16 }}>
          <span>{notice.type === 'error' ? '!' : notice.type === 'success' ? '✓' : 'i'}</span>
          {notice.text}
          <button type="button" onClick={() => setNotice(null)}>×</button>
        </div>
      )}

      {/* 4 Managed TikTok Account Cards */}
      <div className="batch-accounts-grid">
        {MANAGED_TIKTOK_ACCOUNTS.map((accountId) => {
          const acct = accounts[accountId];
          const isConnecting = connectingAcct === accountId;
          return (
            <div className={`batch-account-card ${acct?.connected ? 'is-connected' : ''}`} key={accountId}>
              <div className="batch-account-top">
                <div>
                  <strong>{accountId}</strong>
                  <small>{acct?.connected ? `@${acct.username}` : 'Not connected'}</small>
                </div>
                <span className={`batch-badge ${acct?.connected ? 'ok' : 'idle'}`}>
                  {acct?.connected ? 'Connected' : 'Offline'}
                </span>
              </div>
              <label className="batch-preset-label">
                <span>Visual preset</span>
                <select
                  value={acct?.visualPreset || DEFAULT_ACCOUNT_PRESETS[accountId]}
                  onChange={(e) => void handlePresetChange(accountId, e.target.value as VisualPresetId)}
                >
                  {VISUAL_PRESET_OPTIONS.map((opt) => (
                    <option key={opt.id} value={opt.id}>{opt.label}</option>
                  ))}
                </select>
              </label>
              <div className="batch-account-actions">
                <button
                  type="button"
                  className="editor-ghost-btn"
                  disabled={isConnecting}
                  onClick={() => void handleConnectAccount(accountId)}
                >
                  {isConnecting ? 'Waiting…' : acct?.connected ? 'Reconnect' : 'Connect TikTok'}
                </button>
                {acct?.connected && (
                  <button
                    type="button"
                    className="editor-ghost-btn danger"
                    onClick={() => void handleDisconnectAccount(accountId)}
                  >
                    Disconnect
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 14 }}>
        <a
          href="https://www.tiktok.com/logout"
          target="_blank"
          rel="noopener noreferrer"
          className="editor-ghost-btn"
          style={{ fontSize: 12, textDecoration: 'none' }}
        >
          Switch TikTok account (log out) ↗
        </a>
      </div>

      {/* Mode & Action Controls */}
      <div className="batch-controls-bar">
        <div className="batch-mode-toggle" role="group" aria-label="Batch mode">
          <button
            type="button"
            className={`batch-mode-btn ${mode === 'full' ? 'active' : ''}`}
            onClick={() => setMode('full')}
          >
            Full Day (12 videos)
          </button>
          <button
            type="button"
            className={`batch-mode-btn ${mode === 'quick' ? 'active' : ''}`}
            onClick={() => setMode('quick')}
          >
            Quick Test (4 videos)
          </button>
        </div>

        <label className="batch-autopush-toggle">
          <input
            type="checkbox"
            checked={settings.autoPushToTikTok}
            onChange={(e) => void handleSaveSettings({ ...settings, autoPushToTikTok: e.target.checked })}
          />
          <span>Auto-push rendered videos to TikTok Drafts/Inbox</span>
        </label>

        <div className="batch-cta-group">
          <button
            type="button"
            className="editor-ghost-btn"
            disabled={planning}
            onClick={() => void handlePreviewPlan(mode)}
          >
            {planning ? 'Planning…' : 'Preview Slots'}
          </button>
          <button
            type="button"
            className="create-button batch-generate-btn whitespace-nowrap shrink-0"
            disabled={planning || activeJob?.status === 'running'}
            onClick={() => void handleStartBatch()}
          >
            {activeJob?.status === 'running'
              ? `Generating… ${overallProgress}%`
              : mode === 'quick'
                ? 'Generate 4 Test Videos →'
                : "Generate Today's 12 Videos →"}
          </button>
          {activeJob?.status === 'running' && (
            <button
              type="button"
              className="editor-ghost-btn danger batch-cancel-btn whitespace-nowrap shrink-0"
              disabled={cancellingBatch}
              onClick={() => void handleCancelBatch()}
            >
              {cancellingBatch ? 'Cancelling…' : 'Cancel Render'}
            </button>
          )}
        </div>
      </div>

      {/* Preview Slots Grouped by Account */}
      {slots.length > 0 && (
        <div className="batch-section">
          <div className="batch-section-head">
            <h3>Planned Slots ({slots.length} unique reciters &amp; passages)</h3>
            <small>Every slot uses a distinct Hafs reciter and complete-meaning passage.</small>
          </div>
          <div className="batch-slots-grid">
            {MANAGED_TIKTOK_ACCOUNTS.map((acctId) => {
              const items = groupedSlots.get(acctId) || [];
              if (!items.length) return null;
              return (
                <div className="batch-slot-group" key={acctId}>
                  <h4>{acctId}</h4>
                  {items.map((slot) => (
                    <div className="batch-slot-card" key={slot.slotId}>
                      <div className="batch-slot-meta">
                        <strong>Surah {slot.passage.passageKey}</strong>
                        <span className="batch-source-chip">{sourceBadgeLabel(slot.reciter.source)}</span>
                      </div>
                      <div className="batch-slot-title">{slot.passage.title} · ~{slot.passage.estimatedSec}s</div>
                      <div className="batch-slot-reciter">{slot.reciter.name} ({slot.reciter.style})</div>
                      <div className="batch-slot-btns">
                        <button type="button" onClick={() => void handleSwap(slot.slotId, 'reciter')}>Swap Reciter</button>
                        <button type="button" onClick={() => void handleSwap(slot.slotId, 'verse')}>Swap Verse</button>
                      </div>
                    </div>
                  ))}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Active Batch Job Progress & Results */}
      {activeJob && (
        <div className="batch-section">
          <div className="batch-section-head">
            <h3>
              Session {activeJob.dateKey} · {activeJob.completedVideos}/{activeJob.totalVideos} Rendered
              {activeJob.uploadedVideos > 0 ? ` · ${activeJob.uploadedVideos} in TikTok Inbox` : ''}
            </h3>
            <div className="batch-head-actions">
              {activeJob.status === 'running' && (
                <button
                  type="button"
                  className="editor-ghost-btn danger batch-cancel-btn whitespace-nowrap shrink-0"
                  disabled={cancellingBatch}
                  onClick={() => void handleCancelBatch()}
                >
                  {cancellingBatch ? 'Cancelling…' : 'Cancel Render'}
                </button>
              )}
              <span
                className={`status-pill ${
                  activeJob.status === 'completed'
                    ? 'complete'
                    : activeJob.status === 'failed'
                      ? 'error'
                      : activeJob.status === 'cancelled'
                        ? 'cancelled'
                        : 'processing'
                }`}
              >
                {activeJob.status.toUpperCase()}
              </span>
            </div>
          </div>
          <div className="progress-track" style={{ marginBottom: 14 }}>
            <span style={{ width: `${overallProgress}%` }} />
          </div>
          <div className="batch-jobs-list">
            {activeJob.items.map((item) => (
              <div className={`batch-job-row status-${item.status}`} key={item.slotId}>
                <div className="batch-job-info">
                  <div className="batch-job-title">
                    <strong>{item.accountId}</strong>
                    <span>Surah {item.passage.passageKey}</span>
                    {typeof item.durationSec === 'number' && <span>· {item.durationSec}s</span>}
                    <span className="batch-source-chip">{sourceBadgeLabel(item.reciter.source, item.reciter.source === 'quranicaudio')}</span>
                  </div>
                  <small>{item.reciter.name} · {item.passage.title}</small>
                  {item.error && <small className="batch-job-error">{item.error}</small>}
                </div>
                <div className="batch-job-right">
                  <span className={`batch-status-badge ${item.status === 'ready' && item.error ? 'failed' : item.status}`}>
                    {item.status === 'ready' && item.error ? 'Draft Upload Failed' : STATUS_LABELS[item.status]}
                  </span>
                  {item.projectId && item.outputUrl && (
                    <div className="batch-item-actions">
                      <a className="editor-ghost-btn" href={`${item.outputUrl}?download=1`} download={`Quran-${item.passage.passageKey.replace(':', '_')}.mp4`}>
                        Download MP4
                      </a>
                      <button
                        type="button"
                        className="editor-ghost-btn"
                        disabled={pushingSlotId === item.slotId}
                        onClick={() => void handlePushItemToTikTok(item)}
                      >
                        {pushingSlotId === item.slotId ? 'Sending…' : item.status === 'in_inbox' ? 'Re-send to Inbox' : 'Push to TikTok'}
                      </button>
                      <button
                        type="button"
                        className="editor-ghost-btn"
                        onClick={() => onOpenProjectInEditor(item.projectId!)}
                      >
                        Edit Video
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Collapsible Clean Hafs Reciter Pool */}
      <div className="batch-collapsible">
        <button type="button" className="batch-collapse-trigger" onClick={() => setShowReciters((v) => !v)}>
          <span>
            Clean Hafs Reciter Pool ({reciterPool?.counts.total ?? 0})
            {reciterPool ? ` · ${reciterPool.counts.quranComTimestamped} Timestamped · ${reciterPool.counts.quranComAyah} Ayah · ${reciterPool.counts.quranicAudio} QuranicAudio` : ''}
          </span>
          <span>{showReciters ? '−' : '+'}</span>
        </button>
        {showReciters && (
          <div className="batch-collapse-body">
            <div className="batch-reciter-toolbar">
              <input
                type="search"
                placeholder="Search reciters, style (Murattal/Mujawwad), or source…"
                value={reciterSearch}
                onChange={(e) => setReciterSearch(e.target.value)}
              />
              <button
                type="button"
                className="editor-ghost-btn"
                onClick={() => void fetchCleanReciterPool(true).then(setReciterPool)}
              >
                Refresh Pool
              </button>
            </div>
            <div className="batch-reciter-grid">
              {filteredReciters.slice(0, 120).map((r) => (
                <div className="batch-reciter-item" key={r.id}>
                  <strong>{r.name}</strong>
                  <small>{r.style} · {sourceBadgeLabel(r.source)}</small>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Collapsible Cooldown Settings & Backup */}
      <div className="batch-collapsible">
        <button type="button" className="batch-collapse-trigger" onClick={() => setShowSettings((v) => !v)}>
          <span>Cooldown Settings &amp; Backup ({history.length} history entries)</span>
          <span>{showSettings ? '−' : '+'}</span>
        </button>
        {showSettings && (
          <div className="batch-collapse-body">
            <div className="batch-sliders-grid">
              <label>
                <span>Verse cooldown per account: <b>{settings.verseAccountCooldownSessions} sessions</b></span>
                <input
                  type="range"
                  min={0}
                  max={60}
                  value={settings.verseAccountCooldownSessions}
                  onChange={(e) => void handleSaveSettings({ ...settings, verseAccountCooldownSessions: Number(e.target.value) })}
                />
              </label>
              <label>
                <span>Global verse cooldown: <b>{settings.verseGlobalCooldownSessions} sessions</b></span>
                <input
                  type="range"
                  min={0}
                  max={30}
                  value={settings.verseGlobalCooldownSessions}
                  onChange={(e) => void handleSaveSettings({ ...settings, verseGlobalCooldownSessions: Number(e.target.value) })}
                />
              </label>
              <label>
                <span>Reciter cooldown per account: <b>{settings.reciterAccountCooldownSessions} sessions</b></span>
                <input
                  type="range"
                  min={0}
                  max={40}
                  value={settings.reciterAccountCooldownSessions}
                  onChange={(e) => void handleSaveSettings({ ...settings, reciterAccountCooldownSessions: Number(e.target.value) })}
                />
              </label>
              <label>
                <span>Preferred min duration: <b>{settings.targetDurationMinSec}s</b></span>
                <input
                  type="range"
                  min={10}
                  max={180}
                  step={5}
                  value={settings.targetDurationMinSec}
                  onChange={(e) => {
                    const nextMin = Number(e.target.value);
                    void handleSaveSettings({
                      ...settings,
                      targetDurationMinSec: nextMin,
                      targetDurationMaxSec: Math.max(nextMin, settings.targetDurationMaxSec),
                    });
                  }}
                />
              </label>
              <label>
                <span>Preferred max duration: <b>{settings.targetDurationMaxSec}s</b></span>
                <input
                  type="range"
                  min={30}
                  max={300}
                  step={10}
                  value={settings.targetDurationMaxSec}
                  onChange={(e) => {
                    const nextMax = Number(e.target.value);
                    void handleSaveSettings({
                      ...settings,
                      targetDurationMaxSec: Math.max(settings.targetDurationMinSec, nextMax),
                      hardMaxDurationSec: Math.max(nextMax, settings.hardMaxDurationSec),
                    });
                  }}
                />
              </label>
              <label>
                <span>Hard max ceiling (room for error): <b>{settings.hardMaxDurationSec}s</b> ({(settings.hardMaxDurationSec / 60).toFixed(1)} min)</span>
                <input
                  type="range"
                  min={60}
                  max={360}
                  step={15}
                  value={settings.hardMaxDurationSec}
                  onChange={(e) => void handleSaveSettings({ ...settings, hardMaxDurationSec: Number(e.target.value) })}
                />
              </label>
            </div>
            <div className="batch-backup-actions">
              <button type="button" className="editor-ghost-btn" onClick={() => void handleExportBackup()}>
                Export Backup JSON
              </button>
              <button type="button" className="editor-ghost-btn" disabled={!canWriteCloud} onClick={() => importInputRef.current?.click()}>
                Import Backup JSON
              </button>
              <input
                ref={importInputRef}
                type="file"
                accept="application/json,.json"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  void handleImportBackup(f);
                  e.target.value = '';
                }}
              />
              <button type="button" className="editor-ghost-btn danger" disabled={!canWriteCloud} onClick={() => void handleClearHistory()}>
                Clear History
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Recent Firestore Batch History */}
      {recentSessions.length > 0 && (
        <div className="batch-section" style={{ marginTop: 18 }}>
          <div className="batch-section-head">
            <h3>Recent Batch History</h3>
            <small>{recentSessions.length} session(s) stored in Firestore</small>
          </div>
          <div className="batch-history-list">
            {recentSessions.map((s) => (
              <div className="batch-history-row" key={s.sessionId}>
                <div>
                  <strong>{s.dateKey}</strong>
                  <small>{s.completedVideos}/{s.totalVideos} rendered · {s.uploadedVideos} sent to TikTok Inbox</small>
                </div>
                <span className={`batch-status-badge ${s.status === 'completed' ? 'ready' : s.status === 'failed' ? 'failed' : 'queued'}`}>
                  {s.status.toUpperCase()}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
