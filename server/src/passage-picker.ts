import { createGeminiClient, callWithModelFallback, buildGenerateContentConfig } from './modelRouter.js';
import { getGeminiApiKey } from './config.js';
import type { QuranIndex } from './quran.js';
import type { CleanReciter } from './reciters.js';
import { MANAGED_TIKTOK_ACCOUNTS, type ManagedTikTokAccountId } from './tiktok.js';

export { MANAGED_TIKTOK_ACCOUNTS, type ManagedTikTokAccountId };

export interface PassageCandidate {
  passageKey: string;
  surah: number;
  ayahStart: number;
  ayahEnd: number;
  title: string;
  isFullSurah: boolean;
  estimatedSec: number;
}

export interface UsageHistoryItem {
  accountId: string;
  sessionId: string;
  dateKey?: string;
  passageKey: string;
  surah: number;
  ayahStart: number;
  ayahEnd: number;
  reciterId: string;
  usedAt: number;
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

export type VisualPresetId =
  | 'pure-black-9-16'
  | 'minimal-gold-9-16'
  | 'cool-silver-9-16'
  | 'classic-4-3';

export interface PlannedSlot {
  slotId: string;
  accountId: ManagedTikTokAccountId;
  orderIndex: number;
  passage: PassageCandidate;
  reciter: CleanReciter;
  visualPreset: VisualPresetId;
}

export const DEFAULT_ACCOUNT_PRESETS: Record<ManagedTikTokAccountId, VisualPresetId> = {
  'quranicdeen.1': 'pure-black-9-16',
  'quranicdeen.2': 'minimal-gold-9-16',
  'quranicdeen.3': 'cool-silver-9-16',
  'quranicdeen.4': 'classic-4-3',
};

// Rich curated pool of self-contained, complete-meaning Quran passages (zero mid-story openings)
const CURATED_SPECS: Array<{ surah: number; start: number; end: number; title: string; full?: boolean }> = [
  { surah: 1, start: 1, end: 7, title: 'Al-Fatihah (Complete)', full: true },
  { surah: 2, start: 152, end: 157, title: 'Patience & Remembrance' },
  { surah: 2, start: 183, end: 186, title: 'Allah Is Near' },
  { surah: 2, start: 255, end: 257, title: 'Ayat al-Kursi & Light' },
  { surah: 2, start: 284, end: 286, title: 'End of Al-Baqarah' },
  { surah: 3, start: 26, end: 27, title: 'Owner of All Sovereignty' },
  { surah: 3, start: 133, end: 136, title: 'Race to Forgiveness' },
  { surah: 3, start: 190, end: 194, title: 'Signs in Creation' },
  { surah: 6, start: 59, end: 62, title: 'Keys of the Unseen' },
  { surah: 9, start: 128, end: 129, title: 'Mercy of the Messenger' },
  { surah: 10, start: 57, end: 58, title: 'Healing & Mercy' },
  { surah: 13, start: 28, end: 29, title: 'Hearts Find Rest' },
  { surah: 14, start: 40, end: 42, title: 'Prayer of Ibrahim' },
  { surah: 16, start: 96, end: 98, title: 'What Is With Allah Endures' },
  { surah: 17, start: 23, end: 25, title: 'Kindness to Parents' },
  { surah: 17, start: 78, end: 82, title: 'Quran as Healing' },
  { surah: 18, start: 107, end: 110, title: 'End of Al-Kahf' },
  { surah: 20, start: 1, end: 8, title: 'Opening of Ta-Ha' },
  { surah: 20, start: 25, end: 35, title: 'Du‘a of Musa' },
  { surah: 21, start: 87, end: 90, title: 'Call of Yunus' },
  { surah: 23, start: 1, end: 11, title: 'Successful Believers' },
  { surah: 23, start: 115, end: 118, title: 'End of Al-Mu’minun' },
  { surah: 24, start: 35, end: 36, title: 'Verse of Light' },
  { surah: 25, start: 63, end: 68, title: 'Servants of the Most Merciful' },
  { surah: 25, start: 72, end: 77, title: 'Rewards of Patience' },
  { surah: 28, start: 76, end: 77, title: 'Seek the Hereafter' },
  { surah: 29, start: 1, end: 6, title: 'Opening of Al-Ankabut' },
  { surah: 30, start: 20, end: 22, title: 'Signs of Creation' },
  { surah: 31, start: 13, end: 19, title: 'Advice of Luqman' },
  { surah: 33, start: 35, end: 36, title: 'Forgiveness & Great Reward' },
  { surah: 35, start: 29, end: 32, title: 'Trade That Never Fails' },
  { surah: 36, start: 55, end: 58, title: 'Peace from a Merciful Lord' },
  { surah: 36, start: 77, end: 83, title: 'End of Ya-Sin' },
  { surah: 39, start: 53, end: 56, title: 'Never Despair of Mercy' },
  { surah: 39, start: 73, end: 75, title: 'Gates of Paradise' },
  { surah: 40, start: 44, end: 46, title: 'Entrusting Affairs to Allah' },
  { surah: 41, start: 30, end: 35, title: 'Steadfastness & Good Conduct' },
  { surah: 42, start: 23, end: 28, title: 'Accepting Repentance' },
  { surah: 49, start: 10, end: 13, title: 'Brotherhood & Humility' },
  { surah: 50, start: 16, end: 22, title: 'Closer Than the Jugular Vein' },
  { surah: 53, start: 39, end: 48, title: 'Only What One Strives For' },
  { surah: 55, start: 1, end: 16, title: 'Opening of Ar-Rahman' },
  { surah: 55, start: 26, end: 34, title: 'Everything Will Perish' },
  { surah: 57, start: 1, end: 6, title: 'Opening of Al-Hadid' },
  { surah: 59, start: 18, end: 24, title: 'Names of Allah' },
  { surah: 61, start: 10, end: 13, title: 'A Profitable Trade' },
  { surah: 65, start: 2, end: 4, title: 'A Way Out & Trust' },
  { surah: 67, start: 1, end: 5, title: 'Opening of Al-Mulk' },
  { surah: 73, start: 1, end: 10, title: 'Standing in Night Prayer' },
  { surah: 78, start: 31, end: 40, title: 'Success for the Righteous' },
  { surah: 87, start: 1, end: 19, title: 'Al-A‘la (Complete)', full: true },
  { surah: 88, start: 1, end: 26, title: 'Al-Ghashiyah (Complete)', full: true },
  { surah: 89, start: 27, end: 30, title: 'O Reassured Soul' },
  { surah: 90, start: 1, end: 20, title: 'Al-Balad (Complete)', full: true },
  { surah: 91, start: 1, end: 15, title: 'Ash-Shams (Complete)', full: true },
  { surah: 92, start: 1, end: 21, title: 'Al-Layl (Complete)', full: true },
  { surah: 93, start: 1, end: 11, title: 'Ad-Duha (Complete)', full: true },
  { surah: 94, start: 1, end: 8, title: 'Ash-Sharh (Complete)', full: true },
  { surah: 95, start: 1, end: 8, title: 'At-Tin (Complete)', full: true },
  { surah: 96, start: 1, end: 19, title: 'Al-Alaq (Complete)', full: true },
  { surah: 97, start: 1, end: 5, title: 'Al-Qadr (Complete)', full: true },
  { surah: 98, start: 1, end: 8, title: 'Al-Bayyinah (Complete)', full: true },
  { surah: 99, start: 1, end: 8, title: 'Az-Zalzalah (Complete)', full: true },
  { surah: 100, start: 1, end: 11, title: 'Al-Adiyat (Complete)', full: true },
  { surah: 101, start: 1, end: 11, title: 'Al-Qari‘ah (Complete)', full: true },
  { surah: 102, start: 1, end: 8, title: 'At-Takathur (Complete)', full: true },
  { surah: 103, start: 1, end: 3, title: 'Al-Asr (Complete)', full: true },
  { surah: 104, start: 1, end: 9, title: 'Al-Humazah (Complete)', full: true },
  { surah: 105, start: 1, end: 5, title: 'Al-Fil (Complete)', full: true },
  { surah: 106, start: 1, end: 4, title: 'Quraysh (Complete)', full: true },
  { surah: 107, start: 1, end: 7, title: 'Al-Ma‘un (Complete)', full: true },
  { surah: 108, start: 1, end: 3, title: 'Al-Kawthar (Complete)', full: true },
  { surah: 109, start: 1, end: 6, title: 'Al-Kafirun (Complete)', full: true },
  { surah: 110, start: 1, end: 3, title: 'An-Nasr (Complete)', full: true },
  { surah: 111, start: 1, end: 5, title: 'Al-Masad (Complete)', full: true },
  { surah: 112, start: 1, end: 4, title: 'Al-Ikhlas (Complete)', full: true },
  { surah: 113, start: 1, end: 5, title: 'Al-Falaq (Complete)', full: true },
  { surah: 114, start: 1, end: 6, title: 'An-Nas (Complete)', full: true },
];

export function estimatePassageDurationSec(
  quranIndex: QuranIndex,
  surah: number,
  ayahStart: number,
  ayahEnd: number,
): number {
  let words = 0;
  for (let a = ayahStart; a <= ayahEnd; a++) {
    const v = quranIndex.byRef.get(`${surah}:${a}`);
    if (v) words += v.tokens.length;
  }
  // Typical measured Hafs murattal pace (~1.25s/word + ~1.1s pause per ayah)
  const ayahs = Math.max(1, ayahEnd - ayahStart + 1);
  return Math.max(8, Math.round(words * 1.25 + ayahs * 1.1));
}

export function buildPassagePool(quranIndex: QuranIndex): PassageCandidate[] {
  const pool: PassageCandidate[] = [];
  const seen = new Set<string>();
  for (const spec of CURATED_SPECS) {
    if (!quranIndex.byRef.has(`${spec.surah}:${spec.start}`)) continue;
    if (!quranIndex.byRef.has(`${spec.surah}:${spec.end}`)) continue;
    const key = `${spec.surah}:${spec.start}-${spec.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const est = estimatePassageDurationSec(quranIndex, spec.surah, spec.start, spec.end);
    // Never under 10s (unless a standalone self-contained verse/surah); max 6 minutes (360s) with room for error.
    if (est > 360) continue;
    if (est < 10 && !(spec.full || spec.start === spec.end)) continue;
    pool.push({
      passageKey: key,
      surah: spec.surah,
      ayahStart: spec.start,
      ayahEnd: spec.end,
      title: spec.title,
      isFullSurah: Boolean(spec.full),
      estimatedSec: est,
    });
  }
  return pool;
}

export async function maybeEnrichPassagesWithGemini(
  quranIndex: QuranIndex,
  existing: PassageCandidate[],
): Promise<PassageCandidate[]> {
  if (!getGeminiApiKey()) return existing;
  try {
    const { value: suggestions } = await callWithModelFallback(
      async (model, signal) => {
        const ai = createGeminiClient();
        const cfg = buildGenerateContentConfig(model, {
          temperature: 0.3,
          maxOutputTokens: 600,
          responseMimeType: 'application/json',
        });
        const resp = await ai.models.generateContent({
          model,
          contents: [
            {
              role: 'user',
              parts: [{
                text: 'Suggest 6 self-contained, complete-meaning Quran passages (preferred 60 to 120 seconds recited, allowed up to 5 minutes, never starting mid-story or with an unresolved pronoun). Return ONLY a JSON array of objects with numeric fields: surah, ayahStart, ayahEnd, and short title.',
              }],
            },
          ],
          config: { ...cfg, abortSignal: signal },
        });
        const raw = (resp.text || '').trim();
        const cleaned = raw.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
        const parsed = JSON.parse(cleaned);
        return Array.isArray(parsed) ? parsed : [];
      },
      { taskType: 'text', timeoutPerModelMs: 10_000, maxTotalTimeMs: 12_000, maxPasses: 1 },
    );
    const seen = new Set(existing.map((p) => p.passageKey));
    const extras: PassageCandidate[] = [];
    for (const item of suggestions) {
      const s = Number(item?.surah);
      const a1 = Number(item?.ayahStart);
      const a2 = Number(item?.ayahEnd);
      if (!Number.isInteger(s) || !Number.isInteger(a1) || !Number.isInteger(a2)) continue;
      if (s < 1 || s > 114 || a1 < 1 || a2 < a1 || a2 > 286) continue;
      if (!quranIndex.byRef.has(`${s}:${a1}`) || !quranIndex.byRef.has(`${s}:${a2}`)) continue;
      const key = `${s}:${a1}-${a2}`;
      if (seen.has(key)) continue;
      const est = estimatePassageDurationSec(quranIndex, s, a1, a2);
      if (est < 10 || est > 360) continue;
      seen.add(key);
      extras.push({
        passageKey: key,
        surah: s,
        ayahStart: a1,
        ayahEnd: a2,
        title: typeof item?.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 60) : `Surah ${s}:${a1}-${a2}`,
        isFullSurah: false,
        estimatedSec: est,
      });
    }
    return [...existing, ...extras];
  } catch {
    return existing;
  }
}

function getRecentSessionsOrder(history: UsageHistoryItem[]): string[] {
  const sessionLastUsed = new Map<string, number>();
  for (const h of history) {
    const prev = sessionLastUsed.get(h.sessionId) ?? 0;
    if (h.usedAt > prev) sessionLastUsed.set(h.sessionId, h.usedAt);
  }
  return Array.from(sessionLastUsed.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([sid]) => sid);
}

function pickWithCooldownAndLru<T>(args: {
  candidates: T[];
  getKey: (item: T) => string;
  usedInSession: Set<string>;
  blockedKeys: Set<string>;
  lastUsedAt: Map<string, number>;
  prefer?: (item: T) => number;
}): T | null {
  const available = args.candidates.filter((item) => !args.usedInSession.has(args.getKey(item)));
  if (!available.length) return null;

  const eligible = available.filter((item) => !args.blockedKeys.has(args.getKey(item)));
  const source = eligible.length > 0 ? eligible : available;

  const scored = source.map((item) => {
    const key = args.getKey(item);
    const lru = args.lastUsedAt.get(key) ?? 0;
    const pref = args.prefer ? args.prefer(item) : 0;
    return { item, lru, pref, tie: Math.random() };
  });

  scored.sort((a, b) => {
    // When using LRU fallback (eligible empty), strictly prefer least recently used first
    if (eligible.length === 0 && a.lru !== b.lru) return a.lru - b.lru;
    if (a.pref !== b.pref) return b.pref - a.pref;
    if (a.lru !== b.lru) return a.lru - b.lru;
    return a.tie - b.tie;
  });

  return scored[0].item;
}

export function planDailyBatchSlots(args: {
  quranIndex: QuranIndex;
  reciters: CleanReciter[];
  passages?: PassageCandidate[];
  history?: UsageHistoryItem[];
  settings?: Partial<CooldownSettings>;
  accountPresets?: Partial<Record<ManagedTikTokAccountId, VisualPresetId>>;
  videosPerAccount?: number;
  excludePassageKeys?: Set<string>;
  excludeReciterIds?: Set<string>;
}): PlannedSlot[] {
  const settings: CooldownSettings = { ...DEFAULT_COOLDOWN_SETTINGS, ...(args.settings || {}) };
  const videosPerAccount = Math.max(1, Math.min(3, args.videosPerAccount ?? 3));
  const history = Array.isArray(args.history) ? args.history : [];
  const allPassages = args.passages?.length ? args.passages : buildPassagePool(args.quranIndex);
  const allReciters = args.reciters;

  const orderedSessions = getRecentSessionsOrder(history);
  const globalBlockedSessions = new Set(orderedSessions.slice(0, settings.verseGlobalCooldownSessions));

  const globalVerseBlocked = new Set<string>();
  const globalVerseLastUsed = new Map<string, number>();
  const accountVerseBlocked = new Map<string, Set<string>>();
  const accountVerseLastUsed = new Map<string, Map<string, number>>();
  const accountReciterBlocked = new Map<string, Set<string>>();
  const accountReciterLastUsed = new Map<string, Map<string, number>>();

  for (const acct of MANAGED_TIKTOK_ACCOUNTS) {
    const acctHistory = history.filter((h) => h.accountId === acct);
    const acctSessions = getRecentSessionsOrder(acctHistory);
    const acctVerseSessions = new Set(acctSessions.slice(0, settings.verseAccountCooldownSessions));
    const acctReciterSessions = new Set(acctSessions.slice(0, settings.reciterAccountCooldownSessions));

    const vBlocked = new Set<string>();
    const vLast = new Map<string, number>();
    const rBlocked = new Set<string>();
    const rLast = new Map<string, number>();

    for (const h of acctHistory) {
      if (acctVerseSessions.has(h.sessionId)) vBlocked.add(h.passageKey);
      if (acctReciterSessions.has(h.sessionId)) rBlocked.add(h.reciterId);
      vLast.set(h.passageKey, Math.max(vLast.get(h.passageKey) ?? 0, h.usedAt));
      rLast.set(h.reciterId, Math.max(rLast.get(h.reciterId) ?? 0, h.usedAt));
    }

    accountVerseBlocked.set(acct, vBlocked);
    accountVerseLastUsed.set(acct, vLast);
    accountReciterBlocked.set(acct, rBlocked);
    accountReciterLastUsed.set(acct, rLast);
  }

  for (const h of history) {
    if (globalBlockedSessions.has(h.sessionId)) globalVerseBlocked.add(h.passageKey);
    globalVerseLastUsed.set(h.passageKey, Math.max(globalVerseLastUsed.get(h.passageKey) ?? 0, h.usedAt));
  }

  const usedPassagesInSession = new Set<string>(args.excludePassageKeys || []);
  const usedRecitersInSession = new Set<string>(args.excludeReciterIds || []);
  const slots: PlannedSlot[] = [];

  for (const accountId of MANAGED_TIKTOK_ACCOUNTS) {
    const preset = args.accountPresets?.[accountId] || DEFAULT_ACCOUNT_PRESETS[accountId];
    const vBlocked = new Set<string>([
      ...globalVerseBlocked,
      ...(accountVerseBlocked.get(accountId) || []),
    ]);
    const rBlocked = accountReciterBlocked.get(accountId) || new Set<string>();
    const vLast = new Map<string, number>([...globalVerseLastUsed]);
    for (const [k, t] of (accountVerseLastUsed.get(accountId) || new Map<string, number>()).entries()) {
      vLast.set(k, Math.max(vLast.get(k) ?? 0, t));
    }
    const rLast = accountReciterLastUsed.get(accountId) || new Map<string, number>();

    for (let i = 0; i < videosPerAccount; i++) {
      // Pick reciter first: prefer Quran.com timestamped -> ayah -> QuranicAudio (full-surah only)
      const pickedReciter = pickWithCooldownAndLru({
        candidates: allReciters,
        getKey: (r) => r.id,
        usedInSession: usedRecitersInSession,
        blockedKeys: rBlocked,
        lastUsedAt: rLast,
        prefer: (r) => (r.source === 'quran-com-timestamped' ? 3 : r.source === 'quran-com-ayah' ? 2 : 1),
      });
      if (!pickedReciter) break;

      // Filter passages compatible with reciter (fullSurahOnly MP3 reciters only use full surahs)
      const compatiblePassages = pickedReciter.fullSurahOnly
        ? allPassages.filter((p) => p.isFullSurah && p.estimatedSec <= settings.hardMaxDurationSec)
        : allPassages.filter((p) => p.estimatedSec <= settings.hardMaxDurationSec);
      const passageSource = compatiblePassages.length ? compatiblePassages : allPassages;

      const pickedPassage = pickWithCooldownAndLru({
        candidates: passageSource,
        getKey: (p) => p.passageKey,
        usedInSession: usedPassagesInSession,
        blockedKeys: vBlocked,
        lastUsedAt: vLast,
        prefer: (p) => {
          // 1-2 min (60-120s) strongly preferred; 2-5 min (121-300s) allowed next; 20-59s fine; <20s or 5-6 min buffer last.
          if (p.estimatedSec >= settings.targetDurationMinSec && p.estimatedSec <= settings.targetDurationMaxSec) return 4;
          if (p.estimatedSec > settings.targetDurationMaxSec && p.estimatedSec <= 300) return 3;
          if (p.estimatedSec >= 30 && p.estimatedSec < settings.targetDurationMinSec) return 2;
          if (p.estimatedSec >= 20 && p.estimatedSec < 30) return 1;
          if (p.estimatedSec > 300 && p.estimatedSec <= settings.hardMaxDurationSec) return 1;
          return 0;
        },
      });
      if (!pickedPassage) break;

      usedRecitersInSession.add(pickedReciter.id);
      usedPassagesInSession.add(pickedPassage.passageKey);

      slots.push({
        slotId: `${accountId}-${slots.length + 1}`,
        accountId,
        orderIndex: slots.length,
        passage: pickedPassage,
        reciter: pickedReciter,
        visualPreset: preset,
      });
    }
  }

  return slots;
}

export function swapBatchSlot(args: {
  slots: PlannedSlot[];
  slotId: string;
  mode: 'reciter' | 'verse';
  quranIndex: QuranIndex;
  reciters: CleanReciter[];
  passages?: PassageCandidate[];
  history?: UsageHistoryItem[];
  settings?: Partial<CooldownSettings>;
}): PlannedSlot[] {
  const settings: CooldownSettings = { ...DEFAULT_COOLDOWN_SETTINGS, ...(args.settings || {}) };
  const idx = args.slots.findIndex((s) => s.slotId === args.slotId);
  if (idx < 0) return args.slots;
  const current = args.slots[idx];
  const allPassages = args.passages?.length ? args.passages : buildPassagePool(args.quranIndex);
  const history = args.history || [];

  const otherReciters = new Set(args.slots.filter((_, i) => i !== idx).map((s) => s.reciter.id));
  const otherPassages = new Set(args.slots.filter((_, i) => i !== idx).map((s) => s.passage.passageKey));

  const nextSlots = [...args.slots];
  if (args.mode === 'reciter') {
    const exclude = new Set([...otherReciters, current.reciter.id]);
    const compat = current.passage.isFullSurah
      ? args.reciters
      : args.reciters.filter((r) => !r.fullSurahOnly);
    const pool = compat.length > exclude.size ? compat : args.reciters;
    const lastUsed = new Map<string, number>();
    for (const h of history) {
      if (h.accountId === current.accountId) {
        lastUsed.set(h.reciterId, Math.max(lastUsed.get(h.reciterId) ?? 0, h.usedAt));
      }
    }
    const replacement = pickWithCooldownAndLru({
      candidates: pool,
      getKey: (r) => r.id,
      usedInSession: exclude,
      blockedKeys: new Set(),
      lastUsedAt: lastUsed,
      prefer: (r) => (r.source === 'quran-com-timestamped' ? 3 : r.source === 'quran-com-ayah' ? 2 : 1),
    });
    if (replacement) {
      nextSlots[idx] = { ...current, reciter: replacement };
    }
  } else {
    const exclude = new Set([...otherPassages, current.passage.passageKey]);
    const compat = current.reciter.fullSurahOnly
      ? allPassages.filter((p) => p.isFullSurah && p.estimatedSec <= settings.hardMaxDurationSec)
      : allPassages.filter((p) => p.estimatedSec <= settings.hardMaxDurationSec);
    const lastUsed = new Map<string, number>();
    for (const h of history) {
      lastUsed.set(h.passageKey, Math.max(lastUsed.get(h.passageKey) ?? 0, h.usedAt));
    }
    const replacement = pickWithCooldownAndLru({
      candidates: compat.length ? compat : allPassages,
      getKey: (p) => p.passageKey,
      usedInSession: exclude,
      blockedKeys: new Set(),
      lastUsedAt: lastUsed,
      prefer: (p) => {
        if (p.estimatedSec >= settings.targetDurationMinSec && p.estimatedSec <= settings.targetDurationMaxSec) return 4;
        if (p.estimatedSec > settings.targetDurationMaxSec && p.estimatedSec <= 300) return 3;
        if (p.estimatedSec >= 30 && p.estimatedSec < settings.targetDurationMinSec) return 2;
        if (p.estimatedSec >= 20 && p.estimatedSec < 30) return 1;
        if (p.estimatedSec > 300 && p.estimatedSec <= settings.hardMaxDurationSec) return 1;
        return 0;
      },
    });
    if (replacement) {
      nextSlots[idx] = { ...current, passage: replacement };
    }
  }
  return nextSlots;
}
