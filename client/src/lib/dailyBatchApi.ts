export const MANAGED_TIKTOK_ACCOUNTS = [
  'quranicdeen.1',
  'quranicdeen.2',
  'quranicdeen.3',
  'quranicdeen.4',
] as const;

export type ManagedTikTokAccountId = (typeof MANAGED_TIKTOK_ACCOUNTS)[number];

export type VisualPresetId =
  | 'pure-black-9-16'
  | 'minimal-gold-9-16'
  | 'cool-silver-9-16'
  | 'classic-4-3';

export const VISUAL_PRESET_OPTIONS: Array<{ id: VisualPresetId; label: string }> = [
  { id: 'pure-black-9-16', label: '9:16 Benchmark (1080×1920)' },
  { id: 'minimal-gold-9-16', label: '16:9 Benchmark (1920×1080)' },
  { id: 'cool-silver-9-16', label: '3:2 Benchmark (1440×960)' },
  { id: 'classic-4-3', label: '4:3 Benchmark (1280×960)' },
];

export const DEFAULT_ACCOUNT_PRESETS: Record<ManagedTikTokAccountId, VisualPresetId> = {
  'quranicdeen.1': 'pure-black-9-16',
  'quranicdeen.2': 'minimal-gold-9-16',
  'quranicdeen.3': 'cool-silver-9-16',
  'quranicdeen.4': 'classic-4-3',
};

export type ReciterSource = 'quran-com-timestamped' | 'quran-com-ayah' | 'quranicaudio';

export interface CleanReciter {
  id: string;
  name: string;
  arabicName?: string;
  style: 'Murattal' | 'Mujawwad' | 'General';
  source: ReciterSource;
  sourceId: number;
  hasWordTimestamps: boolean;
  fullSurahOnly: boolean;
  relativePath?: string;
}

export interface ReciterPoolResponse {
  reciters: CleanReciter[];
  counts: {
    total: number;
    quranComTimestamped: number;
    quranComAyah: number;
    quranicAudio: number;
  };
  fetchedAt: number;
}

export interface PassageCandidate {
  passageKey: string;
  surah: number;
  ayahStart: number;
  ayahEnd: number;
  title: string;
  isFullSurah: boolean;
  estimatedSec: number;
}

export interface PlannedSlot {
  slotId: string;
  accountId: ManagedTikTokAccountId;
  orderIndex: number;
  passage: PassageCandidate;
  reciter: CleanReciter;
  visualPreset: VisualPresetId;
}

export interface CooldownSettings {
  verseAccountCooldownSessions: number;
  verseGlobalCooldownSessions: number;
  reciterAccountCooldownSessions: number;
  targetDurationMinSec: number;
  targetDurationMaxSec: number;
  hardMaxDurationSec: number;
  autoPushToTikTok: boolean;
}

export const DEFAULT_COOLDOWN_SETTINGS: CooldownSettings = {
  verseAccountCooldownSessions: 30,
  verseGlobalCooldownSessions: 10,
  reciterAccountCooldownSessions: 15,
  targetDurationMinSec: 60,
  targetDurationMaxSec: 120,
  hardMaxDurationSec: 360,
  autoPushToTikTok: false,
};

export interface UsageHistoryItem {
  accountId: string;
  sessionId: string;
  dateKey?: string;
  passageKey: string;
  surah: number;
  ayahStart: number;
  ayahEnd: number;
  reciterId: string;
  reciterName?: string;
  usedAt: number;
}

export type BatchItemStatus =
  | 'queued'
  | 'fetching_audio'
  | 'aligning'
  | 'rendering'
  | 'uploading'
  | 'in_inbox'
  | 'ready'
  | 'cancelled'
  | 'failed';

export interface BatchJobItem {
  slotId: string;
  accountId: ManagedTikTokAccountId;
  visualPreset: VisualPresetId;
  passage: PassageCandidate;
  reciter: CleanReciter;
  status: BatchItemStatus;
  progress: number;
  projectId?: string;
  outputUrl?: string;
  durationSec?: number;
  publishId?: string;
  attempts: number;
  error?: string;
  updatedAt: string;
}

export interface BatchJob {
  sessionId: string;
  dateKey: string;
  status: 'planned' | 'running' | 'completed' | 'partial' | 'cancelled' | 'failed';
  autoPushToTikTok: boolean;
  totalVideos: number;
  completedVideos: number;
  uploadedVideos: number;
  items: BatchJobItem[];
  rotatedTokens: Array<{ accountId: ManagedTikTokAccountId; sealedToken: string }>;
  newHistoryEntries: Array<{
    accountId: ManagedTikTokAccountId;
    sessionId: string;
    dateKey: string;
    passageKey: string;
    surah: number;
    ayahStart: number;
    ayahEnd: number;
    reciterId: string;
    reciterName: string;
    usedAt: number;
  }>;
  createdAt: string;
  updatedAt: string;
}

export interface TikTokConfigResponse {
  configured: boolean;
  appUrl: string;
  redirectUri: string;
  scopes: string[];
  accounts: ManagedTikTokAccountId[];
}

export interface TikTokAccountPublic {
  accountId: ManagedTikTokAccountId;
  username: string;
  displayName: string;
  connected: boolean;
  expiresAt: number;
  connectedAt: number;
  sealedToken: string;
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...init,
    credentials: 'include',
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers || {}),
    },
  });
  const data = (await resp.json().catch(() => ({}))) as { error?: string } & T;
  if (!resp.ok) {
    throw new Error(data.error || `Request failed (${resp.status}).`);
  }
  return data;
}

export function fetchTikTokConfig(): Promise<TikTokConfigResponse> {
  return apiJson<TikTokConfigResponse>('/api/tiktok/config');
}

export function startTikTokAuth(accountId: ManagedTikTokAccountId): Promise<{ url: string; redirectUri: string }> {
  return apiJson<{ url: string; redirectUri: string }>(`/api/tiktok/auth/${encodeURIComponent(accountId)}`);
}

export function syncTikTokConnectedAccount(
  accountId: ManagedTikTokAccountId,
): Promise<{ account: TikTokAccountPublic | null }> {
  return apiJson<{ account: TikTokAccountPublic | null }>(`/api/tiktok/accounts/${encodeURIComponent(accountId)}/sync`);
}

export function disconnectTikTokServer(accountId: ManagedTikTokAccountId): Promise<{ ok: boolean; accountId: string }> {
  return apiJson<{ ok: boolean; accountId: string }>(`/api/tiktok/disconnect/${encodeURIComponent(accountId)}`, {
    method: 'POST',
  });
}

export function uploadProjectToTikTokInbox(args: {
  accountId: ManagedTikTokAccountId;
  projectId: string;
  sealedToken: string;
}): Promise<{
  publishId: string;
  accountId: ManagedTikTokAccountId;
  rotatedSealedToken?: string;
  bytesUploaded: number;
  chunks: number;
}> {
  return apiJson('/api/tiktok/upload-inbox', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

export function fetchCleanReciterPool(fresh = false): Promise<ReciterPoolResponse> {
  return apiJson<ReciterPoolResponse>(`/api/daily-batch/reciters${fresh ? '?fresh=1' : ''}`);
}

export function planDailyBatch(args: {
  mode: 'full' | 'quick';
  enrichWithGemini?: boolean;
  history: UsageHistoryItem[];
  settings: CooldownSettings;
  accountPresets: Record<ManagedTikTokAccountId, VisualPresetId>;
}): Promise<{
  slots: PlannedSlot[];
  reciterCounts: ReciterPoolResponse['counts'];
  passagePoolSize: number;
}> {
  return apiJson('/api/daily-batch/plan', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

export function swapDailyBatchSlot(args: {
  slots: PlannedSlot[];
  slotId: string;
  mode: 'reciter' | 'verse';
  history: UsageHistoryItem[];
  settings: CooldownSettings;
}): Promise<{ slots: PlannedSlot[] }> {
  return apiJson('/api/daily-batch/swap-slot', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

export function startBatchRenderJob(args: {
  slots: PlannedSlot[];
  autoPushToTikTok: boolean;
  sealedTokens: Record<string, string>;
  history: UsageHistoryItem[];
  settings: CooldownSettings;
}): Promise<BatchJob> {
  return apiJson<BatchJob>('/api/daily-batch/jobs', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

export function listBatchRenderJobs(): Promise<{ jobs: BatchJob[] }> {
  return apiJson<{ jobs: BatchJob[] }>('/api/daily-batch/jobs');
}

export function fetchBatchRenderJob(sessionId: string): Promise<BatchJob> {
  return apiJson<BatchJob>(`/api/daily-batch/jobs/${encodeURIComponent(sessionId)}`);
}

export function cancelBatchRenderJob(sessionId: string): Promise<BatchJob> {
  return apiJson<BatchJob>(`/api/daily-batch/jobs/${encodeURIComponent(sessionId)}/cancel`, {
    method: 'POST',
  });
}
