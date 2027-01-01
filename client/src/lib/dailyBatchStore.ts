import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from './firebase';
import {
  DEFAULT_ACCOUNT_PRESETS,
  DEFAULT_COOLDOWN_SETTINGS,
  MANAGED_TIKTOK_ACCOUNTS,
  type BatchJob,
  type CooldownSettings,
  type ManagedTikTokAccountId,
  type TikTokAccountPublic,
  type UsageHistoryItem,
  type VisualPresetId,
} from './dailyBatchApi';

export interface StoredTikTokAccount {
  ownerId: string;
  accountId: ManagedTikTokAccountId;
  username: string;
  displayName: string;
  connected: boolean;
  expiresAt: number;
  visualPreset: VisualPresetId;
  sealedToken?: string;
  connectedAt?: number;
}

export interface StoredBatchSessionSummaryItem {
  slotId: string;
  accountId: string;
  passageKey: string;
  reciterId: string;
  reciterName: string;
  status: string;
  projectId?: string;
  publishId?: string;
  durationSec?: number;
}

export interface StoredBatchSession {
  ownerId: string;
  sessionId: string;
  dateKey: string;
  status: 'planned' | 'running' | 'completed' | 'partial' | 'cancelled' | 'failed';
  totalVideos: number;
  completedVideos: number;
  uploadedVideos: number;
  reciterIdsUsed: string[];
  passageKeysUsed: string[];
  itemsSummary: StoredBatchSessionSummaryItem[];
}

export function buildDefaultAccounts(uid: string): Record<ManagedTikTokAccountId, StoredTikTokAccount> {
  const out = {} as Record<ManagedTikTokAccountId, StoredTikTokAccount>;
  for (const acct of MANAGED_TIKTOK_ACCOUNTS) {
    out[acct] = {
      ownerId: uid,
      accountId: acct,
      username: acct,
      displayName: acct,
      connected: false,
      expiresAt: 0,
      visualPreset: DEFAULT_ACCOUNT_PRESETS[acct],
    };
  }
  return out;
}

export async function loadTikTokAccounts(uid: string): Promise<Record<ManagedTikTokAccountId, StoredTikTokAccount>> {
  const path = `users/${uid}/tiktokAccounts`;
  const result = buildDefaultAccounts(uid);
  try {
    const q = query(collection(db, 'users', uid, 'tiktokAccounts'), where('ownerId', '==', uid), limit(10));
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      const data = d.data() as Partial<StoredTikTokAccount>;
      const id = d.id as ManagedTikTokAccountId;
      if (MANAGED_TIKTOK_ACCOUNTS.includes(id)) {
        result[id] = {
          ownerId: uid,
          accountId: id,
          username: typeof data.username === 'string' && data.username ? data.username : id,
          displayName: typeof data.displayName === 'string' && data.displayName ? data.displayName : id,
          connected: Boolean(data.connected && data.sealedToken),
          expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : 0,
          visualPreset: (data.visualPreset as VisualPresetId) || DEFAULT_ACCOUNT_PRESETS[id],
          sealedToken: typeof data.sealedToken === 'string' ? data.sealedToken : undefined,
          connectedAt: typeof data.connectedAt === 'number' ? data.connectedAt : undefined,
        };
      }
    }
    return result;
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function saveConnectedTikTokAccount(
  uid: string,
  account: TikTokAccountPublic,
  visualPreset: VisualPresetId,
): Promise<void> {
  const path = `users/${uid}/tiktokAccounts/${account.accountId}`;
  try {
    const ref = doc(db, 'users', uid, 'tiktokAccounts', account.accountId);
    const payload = {
      ownerId: uid,
      accountId: account.accountId,
      username: account.username.slice(0, 100) || account.accountId,
      displayName: account.displayName.slice(0, 120) || account.accountId,
      connected: true,
      expiresAt: Math.round(account.expiresAt),
      visualPreset,
      sealedToken: account.sealedToken,
      connectedAt: Math.round(account.connectedAt),
      updatedAt: serverTimestamp(),
    };
    await setDoc(ref, payload);
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function rotateStoredTikTokToken(
  uid: string,
  accountId: ManagedTikTokAccountId,
  sealedToken: string,
  current?: StoredTikTokAccount,
): Promise<void> {
  const path = `users/${uid}/tiktokAccounts/${accountId}`;
  try {
    const ref = doc(db, 'users', uid, 'tiktokAccounts', accountId);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        accountId,
        username: current?.username || accountId,
        displayName: current?.displayName || accountId,
        connected: true,
        expiresAt: current?.expiresAt || Date.now() + 86400 * 1000,
        visualPreset: current?.visualPreset || DEFAULT_ACCOUNT_PRESETS[accountId],
        sealedToken,
        updatedAt: serverTimestamp(),
      });
      return;
    }
    await updateDoc(ref, {
      sealedToken,
      connected: true,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function saveAccountVisualPreset(
  uid: string,
  accountId: ManagedTikTokAccountId,
  visualPreset: VisualPresetId,
  current?: StoredTikTokAccount,
): Promise<void> {
  const path = `users/${uid}/tiktokAccounts/${accountId}`;
  try {
    const ref = doc(db, 'users', uid, 'tiktokAccounts', accountId);
    const snap = await getDoc(ref);
    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        accountId,
        username: current?.username || accountId,
        displayName: current?.displayName || accountId,
        connected: false,
        expiresAt: 0,
        visualPreset,
        updatedAt: serverTimestamp(),
      });
      return;
    }
    await updateDoc(ref, {
      visualPreset,
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function disconnectStoredTikTokAccount(
  uid: string,
  accountId: ManagedTikTokAccountId,
  current?: StoredTikTokAccount,
): Promise<void> {
  const path = `users/${uid}/tiktokAccounts/${accountId}`;
  try {
    const ref = doc(db, 'users', uid, 'tiktokAccounts', accountId);
    const snap = await getDoc(ref);
    if (!snap.exists()) return;
    await updateDoc(ref, {
      connected: false,
      expiresAt: 0,
      username: current?.username || accountId,
      displayName: current?.displayName || accountId,
      sealedToken: deleteField(),
      connectedAt: deleteField(),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, path);
  }
}

export async function loadCooldownSettings(uid: string): Promise<CooldownSettings> {
  const path = `users/${uid}/settings/default`;
  try {
    const snap = await getDoc(doc(db, 'users', uid, 'settings', 'default'));
    if (!snap.exists()) return { ...DEFAULT_COOLDOWN_SETTINGS };
    const data = snap.data() as Partial<CooldownSettings>;
    return {
      verseAccountCooldownSessions: Number.isFinite(data.verseAccountCooldownSessions)
        ? Math.round(data.verseAccountCooldownSessions!)
        : DEFAULT_COOLDOWN_SETTINGS.verseAccountCooldownSessions,
      verseGlobalCooldownSessions: Number.isFinite(data.verseGlobalCooldownSessions)
        ? Math.round(data.verseGlobalCooldownSessions!)
        : DEFAULT_COOLDOWN_SETTINGS.verseGlobalCooldownSessions,
      reciterAccountCooldownSessions: Number.isFinite(data.reciterAccountCooldownSessions)
        ? Math.round(data.reciterAccountCooldownSessions!)
        : DEFAULT_COOLDOWN_SETTINGS.reciterAccountCooldownSessions,
      targetDurationMinSec: Number.isFinite(data.targetDurationMinSec)
        ? Math.round(data.targetDurationMinSec!)
        : DEFAULT_COOLDOWN_SETTINGS.targetDurationMinSec,
      targetDurationMaxSec: Number.isFinite(data.targetDurationMaxSec)
        ? Math.round(data.targetDurationMaxSec!)
        : DEFAULT_COOLDOWN_SETTINGS.targetDurationMaxSec,
      hardMaxDurationSec: Number.isFinite(data.hardMaxDurationSec)
        ? Math.round(data.hardMaxDurationSec!)
        : DEFAULT_COOLDOWN_SETTINGS.hardMaxDurationSec,
      autoPushToTikTok: Boolean(data.autoPushToTikTok),
    };
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, path);
  }
}

export async function saveCooldownSettings(uid: string, settings: CooldownSettings): Promise<void> {
  const path = `users/${uid}/settings/default`;
  try {
    const minSec = Math.max(15, Math.min(180, Math.round(settings.targetDurationMinSec)));
    const maxSec = Math.max(minSec, Math.min(180, Math.round(settings.targetDurationMaxSec)));
    const hardMax = Math.max(45, Math.min(300, Math.round(settings.hardMaxDurationSec)));
    await setDoc(doc(db, 'users', uid, 'settings', 'default'), {
      ownerId: uid,
      verseAccountCooldownSessions: Math.max(0, Math.min(500, Math.round(settings.verseAccountCooldownSessions))),
      verseGlobalCooldownSessions: Math.max(0, Math.min(500, Math.round(settings.verseGlobalCooldownSessions))),
      reciterAccountCooldownSessions: Math.max(0, Math.min(500, Math.round(settings.reciterAccountCooldownSessions))),
      targetDurationMinSec: minSec,
      targetDurationMaxSec: maxSec,
      hardMaxDurationSec: hardMax,
      autoPushToTikTok: Boolean(settings.autoPushToTikTok),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function loadUsageHistory(uid: string, maxItems = 500): Promise<Array<UsageHistoryItem & { id: string }>> {
  const path = `users/${uid}/usageHistory`;
  try {
    const q = query(
      collection(db, 'users', uid, 'usageHistory'),
      where('ownerId', '==', uid),
      orderBy('usedAt', 'desc'),
      limit(Math.min(1000, Math.max(1, maxItems))),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        id: d.id,
        accountId: String(data.accountId || ''),
        sessionId: String(data.sessionId || ''),
        dateKey: String(data.dateKey || ''),
        passageKey: String(data.passageKey || ''),
        surah: Number(data.surah || 1),
        ayahStart: Number(data.ayahStart || 1),
        ayahEnd: Number(data.ayahEnd || 1),
        reciterId: String(data.reciterId || ''),
        reciterName: typeof data.reciterName === 'string' ? data.reciterName : undefined,
        usedAt: Number(data.usedAt || 0),
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

function makeSafeEntryDocId(sessionId: string, accountId: string, passageKey: string): string {
  const cleanAcct = accountId.replace(/[^a-zA-Z0-9]/g, '_');
  const cleanKey = passageKey.replace(/[^a-zA-Z0-9]/g, '_');
  return `${sessionId}_${cleanAcct}_${cleanKey}`.slice(0, 120);
}

export async function saveUsageHistoryEntries(
  uid: string,
  entries: BatchJob['newHistoryEntries'],
): Promise<void> {
  if (!entries.length) return;
  const path = `users/${uid}/usageHistory`;
  try {
    const batch = writeBatch(db);
    for (const e of entries) {
      const docId = makeSafeEntryDocId(e.sessionId, e.accountId, e.passageKey);
      const ref = doc(db, 'users', uid, 'usageHistory', docId);
      batch.set(ref, {
        ownerId: uid,
        accountId: e.accountId,
        sessionId: e.sessionId,
        dateKey: e.dateKey,
        passageKey: e.passageKey,
        surah: Math.round(e.surah),
        ayahStart: Math.round(e.ayahStart),
        ayahEnd: Math.round(e.ayahEnd),
        reciterId: e.reciterId.slice(0, 128),
        reciterName: (e.reciterName || '').slice(0, 160),
        usedAt: Math.round(e.usedAt),
        createdAt: serverTimestamp(),
      });
    }
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function clearUsageHistory(uid: string): Promise<void> {
  const path = `users/${uid}/usageHistory`;
  try {
    const q = query(collection(db, 'users', uid, 'usageHistory'), where('ownerId', '==', uid), limit(500));
    const snap = await getDocs(q);
    for (const d of snap.docs) {
      await deleteDoc(d.ref);
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}

export async function loadBatchSessions(uid: string, maxItems = 20): Promise<StoredBatchSession[]> {
  const path = `users/${uid}/batchSessions`;
  try {
    const q = query(
      collection(db, 'users', uid, 'batchSessions'),
      where('ownerId', '==', uid),
      orderBy('createdAt', 'desc'),
      limit(Math.min(50, Math.max(1, maxItems))),
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => {
      const data = d.data();
      return {
        ownerId: uid,
        sessionId: String(data.sessionId || d.id),
        dateKey: String(data.dateKey || ''),
        status: (data.status as StoredBatchSession['status']) || 'planned',
        totalVideos: Number(data.totalVideos || 0),
        completedVideos: Number(data.completedVideos || 0),
        uploadedVideos: Number(data.uploadedVideos || 0),
        reciterIdsUsed: Array.isArray(data.reciterIdsUsed) ? data.reciterIdsUsed : [],
        passageKeysUsed: Array.isArray(data.passageKeysUsed) ? data.passageKeysUsed : [],
        itemsSummary: Array.isArray(data.itemsSummary) ? data.itemsSummary : [],
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

function buildItemsSummary(job: BatchJob): StoredBatchSessionSummaryItem[] {
  return job.items.slice(0, 24).map((it) => {
    const row: StoredBatchSessionSummaryItem = {
      slotId: it.slotId,
      accountId: it.accountId,
      passageKey: it.passage.passageKey,
      reciterId: it.reciter.id,
      reciterName: it.reciter.name,
      status: it.status,
    };
    if (it.projectId) row.projectId = it.projectId;
    if (it.publishId) row.publishId = it.publishId;
    if (typeof it.durationSec === 'number') row.durationSec = Math.round(it.durationSec);
    return row;
  });
}

export async function saveBatchSession(uid: string, job: BatchJob): Promise<void> {
  const path = `users/${uid}/batchSessions/${job.sessionId}`;
  try {
    const ref = doc(db, 'users', uid, 'batchSessions', job.sessionId);
    const snap = await getDoc(ref);
    const itemsSummary = buildItemsSummary(job);
    const reciterIdsUsed = Array.from(new Set(job.items.map((it) => it.reciter.id))).slice(0, 24);
    const passageKeysUsed = Array.from(new Set(job.items.map((it) => it.passage.passageKey))).slice(0, 24);

    // Firestore rules allow ['planned', 'running', 'completed', 'partial', 'failed']
    const firestoreStatus: 'planned' | 'running' | 'completed' | 'partial' | 'failed' =
      job.status === 'cancelled'
        ? (job.completedVideos > 0 ? 'partial' : 'failed')
        : job.status;

    if (!snap.exists()) {
      await setDoc(ref, {
        ownerId: uid,
        sessionId: job.sessionId,
        dateKey: job.dateKey,
        status: firestoreStatus,
        totalVideos: Math.min(24, job.totalVideos),
        completedVideos: Math.min(24, job.completedVideos),
        uploadedVideos: Math.min(24, job.uploadedVideos),
        reciterIdsUsed,
        passageKeysUsed,
        itemsSummary,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      return;
    }

    const existingStatus = String(snap.data()?.status || 'running');
    if (existingStatus === 'planned' || existingStatus === 'running') {
      await updateDoc(ref, {
        status: firestoreStatus,
        completedVideos: Math.min(24, job.completedVideos),
        uploadedVideos: Math.min(24, job.uploadedVideos),
        reciterIdsUsed,
        passageKeysUsed,
        itemsSummary,
        updatedAt: serverTimestamp(),
      });
    } else {
      // Completed/partial/failed docs only allow status, uploadedVideos, itemsSummary, updatedAt
      await updateDoc(ref, {
        status: firestoreStatus,
        uploadedVideos: Math.min(24, job.uploadedVideos),
        itemsSummary,
        updatedAt: serverTimestamp(),
      });
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, path);
  }
}

export async function exportBackupJson(uid: string): Promise<string> {
  const [accounts, settings, history, sessions] = await Promise.all([
    loadTikTokAccounts(uid),
    loadCooldownSettings(uid),
    loadUsageHistory(uid, 1000),
    loadBatchSessions(uid, 50),
  ]);
  // Never export encrypted tokens in JSON backups
  const sanitizedAccounts = Object.values(accounts).map((a) => ({
    accountId: a.accountId,
    username: a.username,
    displayName: a.displayName,
    visualPreset: a.visualPreset,
  }));
  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      version: 1,
      settings,
      accounts: sanitizedAccounts,
      history,
      sessions,
    },
    null,
    2,
  );
}

export async function importBackupJson(uid: string, rawJson: string): Promise<{ historyImported: number }> {
  const parsed = JSON.parse(rawJson) as {
    settings?: Partial<CooldownSettings>;
    history?: Array<Partial<UsageHistoryItem>>;
  };
  if (parsed.settings) {
    await saveCooldownSettings(uid, { ...DEFAULT_COOLDOWN_SETTINGS, ...parsed.settings });
  }
  const rows = Array.isArray(parsed.history) ? parsed.history : [];
  const validRows: BatchJob['newHistoryEntries'] = [];
  for (const r of rows) {
    if (
      !r.accountId
      || !(MANAGED_TIKTOK_ACCOUNTS as readonly string[]).includes(r.accountId)
      || !r.sessionId
      || !r.passageKey
      || !/^[0-9]+:[0-9]+-[0-9]+$/.test(r.passageKey)
      || !r.reciterId
      || typeof r.surah !== 'number'
      || typeof r.ayahStart !== 'number'
      || typeof r.ayahEnd !== 'number'
    ) {
      continue;
    }
    validRows.push({
      accountId: r.accountId as ManagedTikTokAccountId,
      sessionId: r.sessionId.replace(/[^a-zA-Z0-9_\-]/g, '_').slice(0, 120),
      dateKey: typeof r.dateKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.dateKey)
        ? r.dateKey
        : new Date().toISOString().slice(0, 10),
      passageKey: r.passageKey,
      surah: Math.round(r.surah),
      ayahStart: Math.round(r.ayahStart),
      ayahEnd: Math.round(r.ayahEnd),
      reciterId: r.reciterId,
      reciterName: typeof r.reciterName === 'string' ? r.reciterName : '',
      usedAt: typeof r.usedAt === 'number' ? Math.round(r.usedAt) : Date.now(),
    });
  }
  // Firestore writeBatch supports up to 500 writes
  for (let i = 0; i < validRows.length; i += 200) {
    await saveUsageHistoryEntries(uid, validRows.slice(i, i + 200));
  }
  return { historyImported: validRows.length };
}
