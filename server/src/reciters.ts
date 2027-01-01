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

const QURAN_COM_BASE = 'https://api.quran.com/api/v4';
const QURANICAUDIO_QARIS_URL = 'https://quranicaudio.com/api/qaris';
const RECITER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let cachedPool: { reciters: CleanReciter[]; fetchedAt: number } | null = null;

// Verified timestamped chapter reciters (including explicit IDs requested)
const VERIFIED_TIMESTAMPED_CHAPTER_RECITERS: Array<{ id: number; name: string; style: 'Murattal' | 'Mujawwad' }> = [
  { id: 1, name: 'AbdulBaset AbdulSamad', style: 'Mujawwad' },
  { id: 2, name: 'AbdulBaset AbdulSamad', style: 'Murattal' },
  { id: 3, name: 'Abdur-Rahman as-Sudais', style: 'Murattal' },
  { id: 4, name: 'Abu Bakr al-Shatri', style: 'Murattal' },
  { id: 5, name: 'Hani ar-Rifai', style: 'Murattal' },
  { id: 6, name: 'Mahmoud Khalil Al-Husary', style: 'Murattal' },
  { id: 7, name: 'Mishari Rashid al-Afasy', style: 'Murattal' },
  { id: 9, name: 'Mohamed Siddiq al-Minshawi', style: 'Murattal' },
  { id: 10, name: 'Saud ash-Shuraym', style: 'Murattal' },
  { id: 12, name: 'Mahmoud Khalil Al-Husary', style: 'Murattal' },
  { id: 97, name: 'Yasser ad-Dussary', style: 'Murattal' },
  { id: 104, name: 'Nasser Al Qatami', style: 'Murattal' },
  { id: 159, name: 'Maher al-Muaiqly', style: 'Murattal' },
  { id: 160, name: 'Bandar Baleela', style: 'Murattal' },
];

// Ayah-by-ayah reciters that fill gaps like Minshawi Mujawwad & Tablawi
const VERIFIED_AYAH_RECITERS: Array<{ id: number; name: string; style: 'Murattal' | 'Mujawwad' }> = [
  { id: 8, name: 'Mohamed Siddiq al-Minshawi', style: 'Mujawwad' },
  { id: 11, name: 'Mohamed al-Tablawi', style: 'Murattal' },
];

const EXCLUDE_PATTERNS: RegExp[] = [
  /\bmuallim\b/i,
  /\bmuallam\b/i,
  /\bmualim\b/i,
  /\bteaching\b/i,
  /\bteacher\b/i,
  /\bchildren\b/i,
  /\bkids?\b/i,
  /\brepeat\b/i,
  /\btaraweeh\b/i,
  /\btarawih\b/i,
  /\bpartial\b/i,
  /\bassorted\b/i,
  /\bolder\b/i,
  /\bstreaming\b/i,
  /\btranslation\b/i,
  /\bwarsh\b/i,
  /\bqaloon\b/i,
  /\bqalun\b/i,
  /\bal-?duri\b/i,
  /\bshubah\b/i,
  /\bshu'bah\b/i,
  /\bkhalaf\b/i,
  /\bsusi\b/i,
  /\bbazzi\b/i,
  /\bqunbul\b/i,
  /\bibn\s+kathir\b/i,
  /\bwish\b/i,
  /\blive\b/i,
  /\bharamain\b/i,
  /\bkhushoo\b/i,
  /\b\[.*?\]/,
];

export function shouldExcludeReciter(rawName: string, styleText = '', sectionId?: number): boolean {
  if (typeof sectionId === 'number' && sectionId !== 1) return true;
  const combined = `${rawName} ${styleText}`.trim();
  if (!combined) return true;
  // Allow explicitly clean style tags without stripping brackets blindly; exclude [Taraweeh] etc.
  return EXCLUDE_PATTERNS.some((re) => re.test(combined));
}

export function normalizeReciterStyle(rawName: string, rawStyle?: string | null): 'Murattal' | 'Mujawwad' | 'General' {
  const combined = `${rawName} ${rawStyle || ''}`.toLowerCase();
  if (combined.includes('mujawwad') || combined.includes('mujawad')) return 'Mujawwad';
  if (combined.includes('murattal') || combined.includes('muratal')) return 'Murattal';
  return 'General';
}

export function normalizeReciterDedupeKey(name: string, style: 'Murattal' | 'Mujawwad' | 'General'): string {
  const base = name
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(murattal|mujawwad|mujawad|muratal|sheikh|shaykh|qari|recitation|al-|as-|ash-|ar-|ad-|an-|at-|el-|ibn)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
  const styleKey = style === 'Mujawwad' ? 'mujawwad' : 'murattal';
  return `${base}::${styleKey}`;
}

function cleanDisplayName(rawName: string): string {
  return rawName
    .replace(/\s*\((murattal|mujawwad|mujawad|muratal|general)\)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function deduplicateReciters(candidates: CleanReciter[]): CleanReciter[] {
  const priority: Record<ReciterSource, number> = {
    'quran-com-timestamped': 3,
    'quran-com-ayah': 2,
    quranicaudio: 1,
  };
  const byKey = new Map<string, CleanReciter>();
  for (const r of candidates) {
    const key = normalizeReciterDedupeKey(r.name, r.style);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, r);
      continue;
    }
    const existingPrio = priority[existing.source];
    const nextPrio = priority[r.source];
    if (nextPrio > existingPrio) {
      byKey.set(key, r);
    }
  }
  return Array.from(byKey.values()).sort((a, b) => {
    if (priority[b.source] !== priority[a.source]) return priority[b.source] - priority[a.source];
    return a.name.localeCompare(b.name);
  });
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs = 10_000): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'QuranVideoCreator/1.0' },
    });
    if (!resp.ok) return null;
    return (await resp.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function getSeedReciters(): CleanReciter[] {
  const seed: CleanReciter[] = [];
  for (const r of VERIFIED_TIMESTAMPED_CHAPTER_RECITERS) {
    seed.push({
      id: `qcom-ts-${r.id}`,
      name: r.name,
      style: r.style,
      source: 'quran-com-timestamped',
      sourceId: r.id,
      hasWordTimestamps: true,
      fullSurahOnly: false,
    });
  }
  for (const r of VERIFIED_AYAH_RECITERS) {
    seed.push({
      id: `qcom-ayah-${r.id}`,
      name: r.name,
      style: r.style,
      source: 'quran-com-ayah',
      sourceId: r.id,
      hasWordTimestamps: false,
      fullSurahOnly: false,
    });
  }
  return deduplicateReciters(seed);
}

export async function getCleanHafsReciterPool(options: { fresh?: boolean } = {}): Promise<{
  reciters: CleanReciter[];
  counts: { total: number; quranComTimestamped: number; quranComAyah: number; quranicAudio: number };
  fetchedAt: number;
}> {
  if (!options.fresh && cachedPool && Date.now() - cachedPool.fetchedAt < RECITER_CACHE_TTL_MS) {
    return buildPoolSummary(cachedPool.reciters, cachedPool.fetchedAt);
  }

  const collected: CleanReciter[] = [...getSeedReciters()];

  // 1 & 2. Quran.com API v4 recitations (fills both chapter-timestamped metadata & ayah-by-ayah reciters)
  const [qcomRecitations, qcomChapters, qaris] = await Promise.all([
    fetchJsonWithTimeout<{
      recitations?: Array<{
        id: number;
        reciter_name?: string;
        style?: string | null;
        translated_name?: { name?: string };
      }>;
    }>(`${QURAN_COM_BASE}/resources/recitations?language=en`),
    fetchJsonWithTimeout<{
      chapter_reciters?: Array<{
        id: number;
        name?: string;
        arabic_name?: string;
        style?: string | null;
      }>;
    }>(`${QURAN_COM_BASE}/resources/chapter_reciters?language=en`),
    fetchJsonWithTimeout<Array<{
      id: number;
      name?: string;
      arabic_name?: string;
      relative_path?: string;
      section_id?: number;
      description?: string | null;
    }>>(QURANICAUDIO_QARIS_URL),
  ]);

  const tsIds = new Set(VERIFIED_TIMESTAMPED_CHAPTER_RECITERS.map((r) => r.id));

  if (Array.isArray(qcomChapters?.chapter_reciters)) {
    for (const item of qcomChapters.chapter_reciters) {
      if (!item || typeof item.id !== 'number' || !item.name) continue;
      if (shouldExcludeReciter(item.name, item.style || '')) continue;
      if (!tsIds.has(item.id) && item.id > 200) continue;
      const style = normalizeReciterStyle(item.name, item.style);
      collected.push({
        id: `qcom-ts-${item.id}`,
        name: cleanDisplayName(item.name),
        arabicName: item.arabic_name || undefined,
        style,
        source: 'quran-com-timestamped',
        sourceId: item.id,
        hasWordTimestamps: true,
        fullSurahOnly: false,
      });
    }
  }

  if (Array.isArray(qcomRecitations?.recitations)) {
    for (const item of qcomRecitations.recitations) {
      if (!item || typeof item.id !== 'number') continue;
      const rawName = item.reciter_name || item.translated_name?.name || '';
      if (shouldExcludeReciter(rawName, item.style || '')) continue;
      const style = normalizeReciterStyle(rawName, item.style);
      const isTs = tsIds.has(item.id);
      collected.push({
        id: isTs ? `qcom-ts-${item.id}` : `qcom-ayah-${item.id}`,
        name: cleanDisplayName(rawName),
        style,
        source: isTs ? 'quran-com-timestamped' : 'quran-com-ayah',
        sourceId: item.id,
        hasWordTimestamps: isTs,
        fullSurahOnly: false,
      });
    }
  }

  // 3. QuranicAudio: ONLY section_id === 1 (Hafs individuals)
  if (Array.isArray(qaris)) {
    for (const q of qaris) {
      if (!q || typeof q.id !== 'number' || !q.name || !q.relative_path) continue;
      if (q.section_id !== 1) continue;
      if (shouldExcludeReciter(q.name, q.description || '', q.section_id)) continue;
      const style = normalizeReciterStyle(q.name, q.description || '');
      collected.push({
        id: `qa-${q.id}`,
        name: cleanDisplayName(q.name),
        arabicName: q.arabic_name || undefined,
        style,
        source: 'quranicaudio',
        sourceId: q.id,
        hasWordTimestamps: false,
        fullSurahOnly: true,
        relativePath: q.relative_path,
      });
    }
  }

  const deduped = deduplicateReciters(collected);
  const fetchedAt = Date.now();
  cachedPool = { reciters: deduped, fetchedAt };
  return buildPoolSummary(deduped, fetchedAt);
}

function buildPoolSummary(reciters: CleanReciter[], fetchedAt: number) {
  let quranComTimestamped = 0;
  let quranComAyah = 0;
  let quranicAudio = 0;
  for (const r of reciters) {
    if (r.source === 'quran-com-timestamped') quranComTimestamped++;
    else if (r.source === 'quran-com-ayah') quranComAyah++;
    else quranicAudio++;
  }
  return {
    reciters,
    counts: {
      total: reciters.length,
      quranComTimestamped,
      quranComAyah,
      quranicAudio,
    },
    fetchedAt,
  };
}
