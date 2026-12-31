import { type QuranAyahSegment, type QuranIndex, type QuranVerse, type RecitedWord, type WordTimingHint } from './quran.js';

export interface TajweedRecognitionToken {
  id?: number;
  name: string;
  firstMs: number;
  peakMs?: number;
  lastMs: number;
  confidence?: number | null;
}

export interface TajweedRecognitionWord {
  index?: number;
  text: string;
  firstMs: number;
  lastMs: number;
  confidence?: number | null;
  tokens?: TajweedRecognitionToken[];
}

export interface TajweedRecognitionInput {
  text: string;
  words: TajweedRecognitionWord[];
  tokens?: TajweedRecognitionToken[];
  modelVersion?: string;
  context?: string;
  durationSec?: number;
}

export interface PhoneticWordEntry {
  surah: number;
  ayah: number;
  verseKey: string;
  versePosition: number;
  uthmani: string;
  phonetic: string;
  skeleton: string;
}

interface ConsonantCorpusIndex {
  corpus: string;
  charToFlatIdx: Int32Array;
  flatStartChar: Int32Array;
  flatEndChar: Int32Array;
  ngrams6: Map<string, number[]>;
}

interface PhoneticQuranIndex {
  sourceIndex: QuranIndex;
  flat: PhoneticWordEntry[];
  ngrams: Map<string, number[]>;
  byRef: Map<string, PhoneticWordEntry[]>;
  consIndex?: ConsonantCorpusIndex;
}

const SUN_LETTERS = new Set(['ت', 'ث', 'د', 'ذ', 'ر', 'ز', 'س', 'ش', 'ص', 'ض', 'ط', 'ظ', 'ل', 'ن']);
const CONSONANTS_RE = /[\u0621-\u064A]/;
const LONG_CONSONANT_SET = new Set([
  'ء', 'ب', 'ت', 'ث', 'ج', 'ح', 'خ', 'د', 'ذ', 'ر', 'ز', 'س', 'ش',
  'ص', 'ض', 'ط', 'ظ', 'ع', 'غ', 'ف', 'ق', 'ك', 'ل', 'م', 'ن', 'ه', 'و', 'ي',
]);

// Canonical recitation pronunciations of Quranic Muqatta'at (huruf muqatta'at)
const MUQATTAAT_MAP: Record<string, string> = {
  'الم': 'ءaلiفلaaممiiم',
  'المص': 'ءaلiفلaaممiiمصaaد',
  'الر': 'ءaلiفلaaمرaa',
  'المر': 'ءaلiفلaaممiiمرaa',
  'كهيعص': 'كaaفهaaيaaعiiنصaaد',
  'طه': 'طaaهaa',
  'طسم': 'طaaسiiنمiiم',
  'طس': 'طaaسiiن',
  'يس': 'يaaسiiن',
  'ص': 'صaaد',
  'حم': 'حaaمiiم',
  'عسق': 'عiiنسiiنقaaف',
  'ق': 'قaaف',
  'ن': 'نuuن',
};

let cachedPhoneticIndex: PhoneticQuranIndex | undefined;

function normalizeLetterToTajweedConsonant(ch: string): string {
  switch (ch) {
    case 'أ':
    case 'إ':
    case 'ؤ':
    case 'ئ':
    case 'ء':
      return 'ء';
    case 'آ':
      return 'ءaa';
    case 'ة':
      return 'ت';
    case 'ى':
      return 'ي';
    case 'ٱ':
    case 'ا':
      return 'ا';
    default:
      return ch;
  }
}

/**
 * Converts a canonical Uthmani Arabic word into TajweedFormer's 38-token phonetic representation:
 * consonants [ء..ي] + short/long vowels [a, i, u, aa, ii, uu] + nasal [N].
 */
export function uthmaniWordToPhonetic(rawWord: string): string {
  const cleaned = rawWord
    .normalize('NFKC')
    .replace(/[\u06D6-\u06DC\u06DE\u06DF\u06E0\u06E9\u06DD\u0640]/g, '')
    .trim();
  if (!cleaned) return '';

  // Check Muqatta'at forms (e.g. الم, قٓ, يسٓ, حمٓ)
  const bare = cleaned
    .replace(/[\u064B-\u0670\u06E1-\u06ED]/g, '')
    .replace(/[ٱ]/g, 'ا');
  const muqKey = bare.replace(/[أإآ]/g, 'ا');
  // Only match Muqatta'at when word actually carries maddah-lazim mark (~) or matches single isolated forms like قٓ / الم
  if (cleaned.includes('\u0653') || cleaned.includes('\u06E4')) {
    if (MUQATTAAT_MAP[muqKey]) return MUQATTAAT_MAP[muqKey];
  }
  if (muqKey === 'الم' || muqKey === 'طه' || muqKey === 'يس' || muqKey === 'طسم' || muqKey === 'طس' || muqKey === 'كهيعص' || muqKey === 'حم' || muqKey === 'عسق' || muqKey === 'المر' || muqKey === 'المص' || muqKey === 'الر') {
    const hasRegularShortVowels = /[\u064E\u064F\u0650\u064B-\u064D]/.test(cleaned);
    if (!hasRegularShortVowels) return MUQATTAAT_MAP[muqKey];
  }

  let out = '';
  const chars = [...cleaned];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (!CONSONANTS_RE.test(ch) && ch !== 'ٱ') continue;

    // Collect diacritics following this letter
    let vowel = '';
    let tanwin = false;
    let hasSukun = false;
    let hasMadd = false;
    let hasShadda = false;
    let hasKhanjari = false;
    let j = i + 1;
    while (j < chars.length && !CONSONANTS_RE.test(chars[j]) && chars[j] !== 'ٱ') {
      const m = chars[j];
      if (m === '\u064E') vowel = 'a';
      else if (m === '\u0650') vowel = 'i';
      else if (m === '\u064F') vowel = 'u';
      else if (m === '\u064B') { vowel = 'a'; tanwin = true; }
      else if (m === '\u064D') { vowel = 'i'; tanwin = true; }
      else if (m === '\u064C' || m === '\u065E') { vowel = 'u'; tanwin = true; }
      else if (m === '\u0670') hasKhanjari = true;
      else if (m === '\u0653' || m === '\u06E4') hasMadd = true;
      else if (m === '\u0652' || m === '\u06E1') hasSukun = true;
      else if (m === '\u0651') hasShadda = true;
      j++;
    }
    i = j - 1;

    // Next consonant peek (for long vowel absorption & lam shamsiyah)
    const nextChar = j < chars.length ? chars[j] : '';
    const nextNextDiacritic = j + 1 < chars.length ? chars[j + 1] : '';

    if (ch === 'ٱ') {
      // Hamzatul wasl: elided inside recitation phrases, optionally realized word-initially
      if (out.length === 0 && vowel) out += vowel;
      continue;
    }

    if (ch === 'ا') {
      // Pure alif after fatha / plural silent alif / starting hamza
      if (out.endsWith('a')) {
        out = out.slice(0, -1) + 'aa';
      } else if (out.length === 0) {
        out += vowel || 'a';
      } else if (out.endsWith('uu') || out.endsWith('aa')) {
        // Silent plural alif after و / ي
      } else {
        out += 'aa';
      }
      continue;
    }

    if (ch === 'ى') {
      if (out.endsWith('a')) {
        out = out.slice(0, -1) + 'aa';
      } else if (!vowel && !hasSukun) {
        out += 'aa';
      } else {
        out += 'ي' + (hasKhanjari ? 'aa' : vowel);
      }
      continue;
    }

    // Lam shamsiyah in ال + sun letter
    if (ch === 'ل' && !vowel && !hasSukun && nextChar && SUN_LETTERS.has(nextChar)) {
      const nextFollowsWithShadda = chars.slice(j + 1, j + 4).some((c) => c === '\u0651');
      if (nextFollowsWithShadda) {
        continue;
      }
    }

    // Long vowel ي after kasra, or و after damma (when no explicit short vowel on them)
    if (ch === 'ي' && !vowel && !hasShadda && out.endsWith('i') && !out.endsWith('ii')) {
      out = out.slice(0, -1) + 'ii';
      continue;
    }
    if (ch === 'و' && !vowel && !hasShadda && out.endsWith('u') && !out.endsWith('uu')) {
      out = out.slice(0, -1) + 'uu';
      continue;
    }

    const mapped = normalizeLetterToTajweedConsonant(ch);
    out += mapped;
    if (hasKhanjari) {
      out += 'aa';
    } else if (hasMadd && !vowel) {
      out += 'aa';
    } else if (vowel) {
      out += vowel;
      if (tanwin) out += 'N';
    }
    void nextNextDiacritic;
  }
  return out;
}

/**
 * Collapses a phonetic TajweedFormer string (either from model output or Uthmani conversion)
 * to a clean consonant+long-glide skeleton invariant to short vowel variations & tajweed nasalization.
 */
export function phoneticToSkeleton(phonetic: string): string {
  const s = phonetic
    .replace(/F/g, '')
    .replace(/aa/g, 'A')
    .replace(/ii/g, 'Y')
    .replace(/uu/g, 'W')
    .replace(/[aiu]/g, '')
    .replace(/[Nں]/g, 'ن')
    .replace(/ٱ/g, '')
    .replace(/[أإآء]/g, 'ء')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ت');

  // Keep consonants and long vowel indicators A/Y/W cleanly; normalize weak semi-vowels
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === 'A') out += 'ا';
    else if (ch === 'Y') out += 'ي';
    else if (ch === 'W') out += 'و';
    else if (LONG_CONSONANT_SET.has(ch) || ch === 'ا') out += ch;
  }
  // Collapse consecutive duplicate consonants (gemination) for sturdy skeleton indexing
  return out.replace(/(.)\1+/g, '$1');
}

/**
 * Strips short and long vowels [a, i, u, aa, ii, uu] while preserving true consonant
 * glides (و, ي, ء) and mapping ghunna/tanwin (ں, N) -> ن.
 */
export function phoneticToConsonants(phonetic: string): string {
  const s = phonetic
    .replace(/F/g, '')
    .replace(/aa|ii|uu/g, '')
    .replace(/[aiu]/g, '')
    .replace(/[Nں]/g, 'ن')
    .replace(/[ٱا]/g, '')
    .replace(/[أإآء]/g, 'ء')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ت');

  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (LONG_CONSONANT_SET.has(ch)) out += ch;
  }
  return out.replace(/(.)\1+/g, '$1');
}

export function normalizeTajweedDecodedPhonetic(raw: string): string {
  return raw
    .replace(/\|/g, '')
    .replace(/F/g, 'a')
    .trim();
}

const CONFUSABLE_PAIRS = new Set([
  'ت:ط', 'ط:ت',
  'د:ض', 'ض:د',
  'ذ:ز', 'ز:ذ',
  'ذ:ظ', 'ظ:ذ',
  'ز:ظ', 'ظ:ز',
  'س:ص', 'ص:س',
  'س:ث', 'ث:س',
  'ح:ه', 'ه:ح',
  'ء:ع', 'ع:ء',
  'ك:ق', 'ق:ك',
  'ت:ه', 'ه:ت',
  'ن:م', 'م:ن',
  'ا:ء', 'ء:ا',
  'ي:ء', 'ء:ي',
  'و:ء', 'ء:و',
]);

function phoneticCharDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (CONFUSABLE_PAIRS.has(`${a}:${b}`)) return 0.32;
  const isWeakA = a === 'ا' || a === 'و' || a === 'ي' || a === 'ء';
  const isWeakB = b === 'ا' || b === 'و' || b === 'ي' || b === 'ء';
  if (isWeakA && isWeakB) return 0.38;
  return 1.0;
}

/**
 * Normalized phonetic distance in [0, 1] between two consonant-glide skeletons.
 * 0.0 = identical, <= 0.35 = reliable phonetic match, > 0.55 = mismatch.
 */
export function phoneticWordDistance(qSkel: string, tSkel: string): number {
  if (!qSkel || !tSkel) return 1.0;
  if (qSkel === tSkel) return 0.0;

  // Strip weak vowel-carrier differences (ا / و / ي / ء / ن-drop) if still close
  const stripWeak = (s: string) => s.replace(/[اويء]/g, '');
  const qs = stripWeak(qSkel);
  const ts = stripWeak(tSkel);
  if (qs.length >= 2 && qs === ts && Math.abs(qSkel.length - tSkel.length) <= 2) {
    return 0.14;
  }

  const n = qSkel.length;
  const m = tSkel.length;
  if (Math.abs(n - m) > Math.max(3, Math.ceil(Math.max(n, m) * 0.55))) {
    return 0.95;
  }

  const dp = new Float32Array((n + 1) * (m + 1));
  const cols = m + 1;
  for (let i = 0; i <= n; i++) dp[i * cols] = i * 0.72;
  for (let j = 0; j <= m; j++) dp[j] = j * 0.72;

  for (let i = 1; i <= n; i++) {
    const qc = qSkel[i - 1];
    const delCost = qc === 'ا' || qc === 'ي' || qc === 'و' || qc === 'ل' ? 0.52 : 0.80;
    for (let j = 1; j <= m; j++) {
      const tc = tSkel[j - 1];
      const insCost = tc === 'ا' || tc === 'ي' || tc === 'و' || tc === 'ل' ? 0.52 : 0.80;
      const sub = dp[(i - 1) * cols + (j - 1)] + phoneticCharDistance(qc, tc);
      const del = dp[(i - 1) * cols + j] + delCost;
      const ins = dp[i * cols + (j - 1)] + insCost;
      dp[i * cols + j] = Math.min(sub, del, ins);
    }
  }
  const dist = dp[n * cols + m];
  return Math.min(1.0, dist / Math.max(1, Math.max(n, m)));
}

function skeletonTokensMatchCost(qSkel: string, tSkel: string): { matched: boolean; cost: number; similarity: number } {
  const dist = phoneticWordDistance(qSkel, tSkel);
  const sim = Math.max(0, 1 - dist);
  if (dist <= 0.36) {
    return { matched: true, cost: dist * 1.1, similarity: sim };
  }
  return { matched: false, cost: 1.35, similarity: sim };
}

export function getPhoneticQuranIndex(index: QuranIndex): PhoneticQuranIndex {
  if (cachedPhoneticIndex && cachedPhoneticIndex.sourceIndex === index) {
    return cachedPhoneticIndex;
  }
  const flat: PhoneticWordEntry[] = [];
  const byRef = new Map<string, PhoneticWordEntry[]>();
  const ngrams = new Map<string, number[]>();

  for (const verse of index.verses) {
    const rawDisplayWords = verse.arabic
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter((w) => /[\u0621-\u064A\u0671]/.test(w));

    const vList: PhoneticWordEntry[] = [];
    for (let vp = 0; vp < rawDisplayWords.length; vp++) {
      const uthmani = rawDisplayWords[vp];
      const phonetic = uthmaniWordToPhonetic(uthmani);
      const skeleton = phoneticToSkeleton(phonetic) || phoneticToSkeleton(uthmani);
      const entry: PhoneticWordEntry = {
        surah: verse.surah,
        ayah: verse.ayah,
        verseKey: `${verse.surah}:${verse.ayah}`,
        versePosition: vp,
        uthmani,
        phonetic,
        skeleton,
      };
      flat.push(entry);
      vList.push(entry);
    }
    byRef.set(`${verse.surah}:${verse.ayah}`, vList);
  }

  for (let i = 0; i < flat.length; i++) {
    for (const n of [2, 3]) {
      if (i + n > flat.length) continue;
      const slice = flat.slice(i, i + n);
      const key = slice.map((x) => x.skeleton).join(' ');
      if (key.replace(/\s+/g, '').length < 4) continue;
      const list = ngrams.get(key) || [];
      list.push(i);
      ngrams.set(key, list);

      // Also index stripped-weak-letter variant for robust fuzzy n-gram recall
      const weakKey = slice.map((x) => x.skeleton.replace(/[اويء]/g, '') || x.skeleton).join(' ');
      if (weakKey !== key && weakKey.replace(/\s+/g, '').length >= 4) {
        const wl = ngrams.get(weakKey) || [];
        wl.push(i);
        ngrams.set(weakKey, wl);
      }
    }
  }

  cachedPhoneticIndex = { sourceIndex: index, flat, ngrams, byRef };
  return cachedPhoneticIndex;
}

function getConsonantCorpusIndex(pIndex: PhoneticQuranIndex): ConsonantCorpusIndex {
  if (pIndex.consIndex) return pIndex.consIndex;
  const flat = pIndex.flat;
  const chars: string[] = [];
  const charToFlat: number[] = [];
  const flatStartChar = new Int32Array(flat.length);
  const flatEndChar = new Int32Array(flat.length);

  for (let fIdx = 0; fIdx < flat.length; fIdx++) {
    const cons = phoneticToConsonants(flat[fIdx].phonetic) || phoneticToConsonants(flat[fIdx].uthmani);
    flatStartChar[fIdx] = chars.length;
    for (let k = 0; k < cons.length; k++) {
      // Collapse across adjacent word boundaries only if identical consonant doubles at boundary
      if (chars.length > 0 && chars[chars.length - 1] === cons[k]) continue;
      chars.push(cons[k]);
      charToFlat.push(fIdx);
    }
    flatEndChar[fIdx] = Math.max(flatStartChar[fIdx], chars.length - 1);
  }

  const corpus = chars.join('');
  const charToFlatIdx = Int32Array.from(charToFlat);
  const ngrams6 = new Map<string, number[]>();

  for (let i = 0; i <= corpus.length - 6; i++) {
    const key = corpus.slice(i, i + 6);
    let arr = ngrams6.get(key);
    if (!arr) {
      arr = [i];
      ngrams6.set(key, arr);
    } else if (arr.length < 40) {
      arr.push(i);
    }
  }

  pIndex.consIndex = { corpus, charToFlatIdx, flatStartChar, flatEndChar, ngrams6 };
  return pIndex.consIndex;
}

interface CleanTfWord {
  idx: number;
  rawText: string;
  phonetic: string;
  skeleton: string;
  weakSkeleton: string;
  startSec: number;
  endSec: number;
  confidence: number;
}

/**
 * Splits any TajweedFormer word that accidentally spans an internal acoustic silence (> 0.28s)
 * using its token timestamps so phrase boundaries never blur.
 */
function prepareCleanTfWords(payload: TajweedRecognitionInput): CleanTfWord[] {
  const out: CleanTfWord[] = [];
  const rawWords = payload.words || [];

  const pushEntry = (
    text: string,
    startMs: number,
    endMs: number,
    confidence: number,
  ) => {
    const phonetic = normalizeTajweedDecodedPhonetic(text);
    const skeleton = phoneticToSkeleton(phonetic);
    if (!skeleton) return;
    const startSec = Math.max(0, startMs / 1000);
    const endSec = Math.max(startSec + 0.03, endMs / 1000);
    out.push({
      idx: out.length,
      rawText: text,
      phonetic,
      skeleton,
      weakSkeleton: skeleton.replace(/[اويء]/g, '') || skeleton,
      startSec,
      endSec,
      confidence,
    });
  };

  for (const w of rawWords) {
    const conf = typeof w.confidence === 'number' && Number.isFinite(w.confidence) ? w.confidence : 0.75;
    if (w.tokens && w.tokens.length >= 2) {
      let curToks: TajweedRecognitionToken[] = [w.tokens[0]];
      for (let i = 1; i < w.tokens.length; i++) {
        const prev = w.tokens[i - 1];
        const cur = w.tokens[i];
        const gapMs = cur.firstMs - prev.lastMs;
        if (gapMs >= 320 && curToks.length >= 2 && w.tokens.length - i >= 2) {
          const text = curToks.map((t) => t.name).join('');
          pushEntry(text, curToks[0].firstMs, curToks[curToks.length - 1].lastMs, conf);
          curToks = [cur];
        } else {
          curToks.push(cur);
        }
      }
      const text = curToks.map((t) => t.name).join('');
      pushEntry(text, curToks[0].firstMs, curToks[curToks.length - 1].lastMs, conf);
    } else {
      pushEntry(w.text, w.firstMs, w.lastMs, conf);
    }
  }
  return out;
}

interface MatchedPair {
  tfStartIdx: number;
  tfEndIdx: number;
  quranFlatIdx: number;
  verseKey: string;
  similarity: number;
}

function alignPhoneticChunk(
  chunk: CleanTfWord[],
  pIndex: PhoneticQuranIndex,
  offset: number,
): { pairs: MatchedPair[]; exactCount: number; weightedScore: number; avgCost: number } {
  const n = chunk.length;
  const start = Math.max(0, Math.min(pIndex.flat.length - 1, offset - 2));
  const end = Math.min(pIndex.flat.length, Math.max(start + 1, offset + n + 14));
  const target = pIndex.flat.slice(start, end);
  const m = target.length;
  const cols = m + 1;
  const dp = new Float32Array((n + 1) * cols);
  // dir codes: 1=(1:1), 2=(drop q), 3=(skip t), 4=(2q -> 1t merge), 5=(1q -> 2t split)
  const dir = new Uint8Array((n + 1) * cols);

  for (let j = 0; j <= m; j++) { dp[j] = 0; dir[j] = 3; }
  for (let i = 1; i <= n; i++) { dp[i * cols] = i * 1.18; dir[i * cols] = 2; }

  for (let i = 1; i <= n; i++) {
    const q1 = chunk[i - 1].skeleton;
    const q2 = i >= 2 ? chunk[i - 2].skeleton + q1 : '';
    for (let j = 1; j <= m; j++) {
      const t1 = target[j - 1].skeleton;
      const m11 = skeletonTokensMatchCost(q1, t1);
      let bestCost = dp[(i - 1) * cols + j - 1] + m11.cost;
      let bestDir = 1;

      const dropQ = dp[(i - 1) * cols + j] + 1.18;
      if (dropQ < bestCost) { bestCost = dropQ; bestDir = 2; }

      const skipT = dp[i * cols + j - 1] + 0.88;
      if (skipT < bestCost) { bestCost = skipT; bestDir = 3; }

      // 2 TF words split from 1 canonical Uthmani word (e.g. يا + زكريا -> يازكريا)
      if (i >= 2 && q2.length >= 3) {
        const m21 = skeletonTokensMatchCost(q2, t1);
        if (m21.matched) {
          const c21 = dp[(i - 2) * cols + j - 1] + m21.cost + 0.08;
          if (c21 < bestCost) { bestCost = c21; bestDir = 4; }
        }
      }

      // 1 TF word merged across 2 adjacent canonical words (only when TF word genuinely spans both)
      if (j >= 2 && q1.length >= Math.max(target[j - 2].skeleton.length, t1.length) + 1) {
        const t2 = target[j - 2].skeleton + t1;
        const m12 = skeletonTokensMatchCost(q1, t2);
        if (m12.matched) {
          const c12 = dp[(i - 1) * cols + j - 2] + m12.cost + 0.08;
          if (c12 < bestCost) { bestCost = c12; bestDir = 5; }
        }
      }

      dp[i * cols + j] = bestCost;
      dir[i * cols + j] = bestDir;
    }
  }

  let bestJ = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let j = 1; j <= m; j++) {
    if (dp[n * cols + j] < bestCost) { bestCost = dp[n * cols + j]; bestJ = j; }
  }

  const pairs: MatchedPair[] = [];
  let weightedScore = 0;
  let i = n;
  let j = bestJ;
  while (i > 0 && j >= 0) {
    const d = dir[i * cols + j];
    if (d === 1 && target[j - 1]) {
      const m11 = skeletonTokensMatchCost(chunk[i - 1].skeleton, target[j - 1].skeleton);
      if (m11.matched) {
        pairs.push({
          tfStartIdx: chunk[i - 1].idx,
          tfEndIdx: chunk[i - 1].idx,
          quranFlatIdx: start + j - 1,
          verseKey: target[j - 1].verseKey,
          similarity: m11.similarity,
        });
        weightedScore += m11.similarity;
      }
      i--; j--;
    } else if (d === 4 && i >= 2 && target[j - 1]) {
      const m21 = skeletonTokensMatchCost(chunk[i - 2].skeleton + chunk[i - 1].skeleton, target[j - 1].skeleton);
      pairs.push({
        tfStartIdx: chunk[i - 2].idx,
        tfEndIdx: chunk[i - 1].idx,
        quranFlatIdx: start + j - 1,
        verseKey: target[j - 1].verseKey,
        similarity: m21.similarity,
      });
      weightedScore += m21.similarity * 1.4;
      i -= 2; j--;
    } else if (d === 5 && j >= 2 && target[j - 1] && target[j - 2]) {
      const m12 = skeletonTokensMatchCost(chunk[i - 1].skeleton, target[j - 2].skeleton + target[j - 1].skeleton);
      pairs.push({
        tfStartIdx: chunk[i - 1].idx,
        tfEndIdx: chunk[i - 1].idx,
        quranFlatIdx: start + j - 1,
        verseKey: target[j - 1].verseKey,
        similarity: m12.similarity,
      });
      pairs.push({
        tfStartIdx: chunk[i - 1].idx,
        tfEndIdx: chunk[i - 1].idx,
        quranFlatIdx: start + j - 2,
        verseKey: target[j - 2].verseKey,
        similarity: m12.similarity,
      });
      weightedScore += m12.similarity * 1.4;
      i--; j -= 2;
    } else if (d === 2) {
      i--;
    } else if (d === 3) {
      j--;
    } else {
      break;
    }
  }
  pairs.reverse();
  return {
    pairs,
    exactCount: pairs.length,
    weightedScore,
    avgCost: bestCost / Math.max(1, n),
  };
}

function alignTfWordsToVerse(
  slice: CleanTfWord[],
  verseEntries: PhoneticWordEntry[],
): Array<{
  versePos: number;
  start: number;
  end: number;
  similarity: number;
  tfConfidence: number;
}> {
  const n = slice.length;
  const m = verseEntries.length;
  if (!n || !m) return [];
  const cols = m + 1;
  const dp = new Float32Array((n + 1) * cols);
  const dir = new Uint8Array((n + 1) * cols);
  for (let j = 0; j <= m; j++) { dp[j] = 0; dir[j] = 3; }
  for (let i = 1; i <= n; i++) { dp[i * cols] = i * 1.18; dir[i * cols] = 2; }

  for (let i = 1; i <= n; i++) {
    const q1 = slice[i - 1].skeleton;
    const q2 = i >= 2 ? slice[i - 2].skeleton + q1 : '';
    for (let j = 1; j <= m; j++) {
      const t1 = verseEntries[j - 1].skeleton;
      const m11 = skeletonTokensMatchCost(q1, t1);
      let bestCost = dp[(i - 1) * cols + j - 1] + m11.cost;
      let bestDir = 1;

      const dropQ = dp[(i - 1) * cols + j] + 1.18;
      if (dropQ < bestCost) { bestCost = dropQ; bestDir = 2; }

      const skipT = dp[i * cols + j - 1] + 0.88;
      if (skipT < bestCost) { bestCost = skipT; bestDir = 3; }

      if (i >= 2 && q2.length >= 3) {
        const m21 = skeletonTokensMatchCost(q2, t1);
        if (m21.matched) {
          const c21 = dp[(i - 2) * cols + j - 1] + m21.cost + 0.08;
          if (c21 < bestCost) { bestCost = c21; bestDir = 4; }
        }
      }
      if (j >= 2 && q1.length >= Math.max(verseEntries[j - 2].skeleton.length, t1.length) + 1) {
        const t2 = verseEntries[j - 2].skeleton + t1;
        const m12 = skeletonTokensMatchCost(q1, t2);
        if (m12.matched) {
          const c12 = dp[(i - 1) * cols + j - 2] + m12.cost + 0.08;
          if (c12 < bestCost) { bestCost = c12; bestDir = 5; }
        }
      }
      dp[i * cols + j] = bestCost;
      dir[i * cols + j] = bestDir;
    }
  }

  let bestJ = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let j = 1; j <= m; j++) {
    if (dp[n * cols + j] < bestCost) { bestCost = dp[n * cols + j]; bestJ = j; }
  }

  const out: Array<{ versePos: number; start: number; end: number; similarity: number; tfConfidence: number }> = [];
  let i = n;
  let j = bestJ;
  while (i > 0 && j >= 0) {
    const d = dir[i * cols + j];
    if (d === 1) {
      const m11 = skeletonTokensMatchCost(slice[i - 1].skeleton, verseEntries[j - 1].skeleton);
      if (m11.matched) {
        out.push({
          versePos: j - 1,
          start: slice[i - 1].startSec,
          end: slice[i - 1].endSec,
          similarity: m11.similarity,
          tfConfidence: slice[i - 1].confidence,
        });
      }
      i--; j--;
    } else if (d === 4 && i >= 2) {
      const m21 = skeletonTokensMatchCost(slice[i - 2].skeleton + slice[i - 1].skeleton, verseEntries[j - 1].skeleton);
      out.push({
        versePos: j - 1,
        start: slice[i - 2].startSec,
        end: slice[i - 1].endSec,
        similarity: m21.similarity,
        tfConfidence: Math.min(slice[i - 2].confidence, slice[i - 1].confidence),
      });
      i -= 2; j--;
    } else if (d === 5 && j >= 2) {
      const m12 = skeletonTokensMatchCost(slice[i - 1].skeleton, verseEntries[j - 2].skeleton + verseEntries[j - 1].skeleton);
      const mid = (slice[i - 1].startSec + slice[i - 1].endSec) * 0.5;
      out.push({
        versePos: j - 1,
        start: mid,
        end: slice[i - 1].endSec,
        similarity: m12.similarity,
        tfConfidence: slice[i - 1].confidence,
      });
      out.push({
        versePos: j - 2,
        start: slice[i - 1].startSec,
        end: mid,
        similarity: m12.similarity,
        tfConfidence: slice[i - 1].confidence,
      });
      i--; j -= 2;
    } else if (d === 2) {
      i--;
    } else if (d === 3) {
      j--;
    } else {
      break;
    }
  }
  return out.reverse();
}

export interface MatchedRecitationDiagnostics {
  tfWordCount: number;
  matchedTfWordCount: number;
  omittedWordsCount: number;
  repeatedSegmentsCount: number;
  uncertainWords: Array<{ surah: number; ayah: number; versePos: number; similarity: number }>;
}

interface StreamConsToken {
  ch: string;
  startSec: number;
  endSec: number;
  confidence: number;
}

function extractContinuousConsonantTokens(payload: TajweedRecognitionInput): StreamConsToken[] {
  const rawTokens: TajweedRecognitionToken[] = [];
  for (const w of payload.words || []) {
    if (Array.isArray(w.tokens) && w.tokens.length > 0) {
      for (const tok of w.tokens) {
        if (!tok.name || tok.name === '|') continue;
        rawTokens.push({
          ...tok,
          confidence: tok.confidence ?? w.confidence ?? 0.8,
        });
      }
    } else if (w.text) {
      const parts = w.text.trim().split(/\s+/).filter((p) => p && p !== '|');
      const span = Math.max(20, w.lastMs - w.firstMs);
      const stepMs = span / Math.max(1, parts.length);
      for (let i = 0; i < parts.length; i++) {
        rawTokens.push({
          name: parts[i],
          firstMs: w.firstMs + i * stepMs,
          lastMs: w.firstMs + (i + 1) * stepMs,
          confidence: w.confidence ?? 0.75,
        });
      }
    }
  }

  const out: StreamConsToken[] = [];
  for (const tok of rawTokens) {
    const cons = phoneticToConsonants(tok.name);
    if (!cons) continue;
    const startSec = Math.max(0, tok.firstMs / 1000);
    const endSec = Math.max(startSec + 0.02, tok.lastMs / 1000);
    const conf = typeof tok.confidence === 'number' && Number.isFinite(tok.confidence) ? tok.confidence : 0.8;
    for (let k = 0; k < cons.length; k++) {
      const ch = cons[k];
      // Collapse consecutive duplicate consonants within 180ms (shadda / idgham)
      if (out.length > 0 && out[out.length - 1].ch === ch && startSec - out[out.length - 1].endSec < 0.18) {
        out[out.length - 1].endSec = Math.max(out[out.length - 1].endSec, endSec);
        out[out.length - 1].confidence = Math.max(out[out.length - 1].confidence, conf);
        continue;
      }
      out.push({ ch, startSec, endSec, confidence: conf });
    }
  }
  return out;
}

function alignConsonantWindowDP(
  qSlice: StreamConsToken[],
  targetSlice: string,
  targetFlatSlice: Int32Array,
): {
  wordHits: Array<{ qIdx: number; flatIdx: number; cost: number }>;
  matchedCount: number;
  avgCost: number;
  score: number;
} {
  const n = qSlice.length;
  const m = targetSlice.length;
  if (!n || !m) return { wordHits: [], matchedCount: 0, avgCost: 1, score: 0 };

  const cols = m + 1;
  const dp = new Float32Array((n + 1) * cols);
  const dir = new Uint8Array((n + 1) * cols);

  for (let j = 0; j <= m; j++) { dp[j] = 0; dir[j] = 3; }
  for (let i = 1; i <= n; i++) { dp[i * cols] = i * 0.85; dir[i * cols] = 2; }

  for (let i = 1; i <= n; i++) {
    const qc = qSlice[i - 1].ch;
    const delCost = qc === 'ن' || qc === 'ء' || qc === 'و' || qc === 'ي' || qc === 'ل' ? 0.55 : 0.85;
    for (let j = 1; j <= m; j++) {
      const tc = targetSlice[j - 1];
      const insCost = tc === 'ن' || tc === 'ء' || tc === 'و' || tc === 'ي' || tc === 'ل' ? 0.52 : 0.82;
      const subCost = qc === tc ? 0 : CONFUSABLE_PAIRS.has(`${qc}:${tc}`) ? 0.34 : 1.05;

      let bestCost = dp[(i - 1) * cols + (j - 1)] + subCost;
      let bestDir = 1;
      const dCost = dp[(i - 1) * cols + j] + delCost;
      if (dCost < bestCost) { bestCost = dCost; bestDir = 2; }
      const iCost = dp[i * cols + (j - 1)] + insCost;
      if (iCost < bestCost) { bestCost = iCost; bestDir = 3; }

      dp[i * cols + j] = bestCost;
      dir[i * cols + j] = bestDir;
    }
  }

  let bestJ = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let j = 1; j <= m; j++) {
    if (dp[n * cols + j] < bestCost) {
      bestCost = dp[n * cols + j];
      bestJ = j;
    }
  }

  const hits: Array<{ qIdx: number; flatIdx: number; cost: number }> = [];
  let exactOrClose = 0;
  let i = n;
  let j = bestJ;
  while (i > 0 && j >= 0) {
    const d = dir[i * cols + j];
    if (d === 1 && j > 0) {
      const qc = qSlice[i - 1].ch;
      const tc = targetSlice[j - 1];
      const c = qc === tc ? 0 : CONFUSABLE_PAIRS.has(`${qc}:${tc}`) ? 0.34 : 1.05;
      if (c <= 0.4) {
        hits.push({ qIdx: i - 1, flatIdx: targetFlatSlice[j - 1], cost: c });
        exactOrClose += 1;
      }
      i--; j--;
    } else if (d === 2) {
      i--;
    } else if (d === 3) {
      j--;
    } else {
      break;
    }
  }
  hits.reverse();
  const avgCost = bestCost / Math.max(1, n);
  return {
    wordHits: hits,
    matchedCount: exactOrClose,
    avgCost,
    score: exactOrClose - bestCost * 0.45,
  };
}

function computePauseMidpoints(
  speechIntervals: Array<{ start: number; end: number }>,
): number[] {
  const sorted = [...speechIntervals]
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start);
  const mids: number[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    if (sorted[i + 1].start - sorted[i].end >= 0.16) {
      mids.push((sorted[i].end + sorted[i + 1].start) * 0.5);
    }
  }
  return mids;
}

function hasAcousticPauseBetween(
  endSecA: number,
  startSecB: number,
  pauseMids: number[],
  fallbackGapSec = 0.40,
  probeStartA = endSecA,
  probeEndB = startSecB,
): boolean {
  if (pauseMids.length) {
    for (const mid of pauseMids) {
      if (mid > probeStartA + 0.01 && mid < probeEndB - 0.01) return true;
    }
    return startSecB - endSecA >= 2.2;
  }
  return startSecB - endSecA >= fallbackGapSec;
}

function matchContinuousPhoneticStream(
  payload: TajweedRecognitionInput,
  pIndex: PhoneticQuranIndex,
  index: QuranIndex,
  speechIntervals: Array<{ start: number; end: number }> = [],
): { segments: QuranAyahSegment[]; diagnostics: MatchedRecitationDiagnostics } {
  const stream = extractContinuousConsonantTokens(payload);
  if (stream.length < 4) {
    return {
      segments: [],
      diagnostics: { tfWordCount: stream.length, matchedTfWordCount: 0, omittedWordsCount: 0, repeatedSegmentsCount: 0, uncertainWords: [] },
    };
  }

  const cIndex = getConsonantCorpusIndex(pIndex);
  const pauseMids = computePauseMidpoints(speechIntervals);
  const windowSize = 48;
  const step = 14;

  // Partition consonant stream strictly at acoustic pause boundaries so slow madd vowels never shatter
  // while back-to-back repeated Ayahs/phrases never merge across a pause.
  const utteranceBounds: Array<{ start: number; end: number }> = [];
  let uttStart = 0;
  for (let i = 1; i < stream.length; i++) {
    const midA = (stream[i - 1].startSec + stream[i - 1].endSec) * 0.5;
    const midB = (stream[i].startSec + stream[i].endSec) * 0.5;
    if (hasAcousticPauseBetween(stream[i - 1].endSec, stream[i].startSec, pauseMids, 0.50, midA, midB)) {
      utteranceBounds.push({ start: uttStart, end: i });
      uttStart = i;
    }
  }
  if (uttStart < stream.length) {
    utteranceBounds.push({ start: uttStart, end: stream.length });
  }

  const matchConsonantWindow = (
    slice: StreamConsToken[],
    hintChar: number,
  ): { candStart: number; aligned: ReturnType<typeof alignConsonantWindowDP>; bonusScore: number } | undefined => {
    const winStr = slice.map((t) => t.ch).join('');
    const votes = new Map<number, number>();

    if (winStr.length >= 6) {
      for (let k = 0; k <= winStr.length - 6; k++) {
        const gram = winStr.slice(k, k + 6);
        const positions = cIndex.ngrams6.get(gram);
        if (!positions) continue;
        for (const pos of positions) {
          const cand = pos - k;
          votes.set(cand, (votes.get(cand) || 0) + 1);
        }
      }
    }

    // For short utterances (< 20 chars) or when 6-grams miss, scan nearby corpus context
    // around the preceding verse/Surah so short repeats (e.g. هَٰذِهِۦ جَهَنَّمُ) always match.
    if (hintChar >= 0) {
      votes.set(hintChar, (votes.get(hintChar) || 0) + 2.5);
      if (slice.length <= 20) {
        const ctxLo = Math.max(0, hintChar - 110);
        const ctxHi = Math.min(cIndex.corpus.length - Math.max(4, slice.length), hintChar + 110);
        for (let pos = ctxLo; pos <= ctxHi; pos++) {
          if (cIndex.corpus[pos] === slice[0].ch) {
            votes.set(pos, (votes.get(pos) || 0) + 0.5);
          }
        }
      }
    }

    const candidates = [...votes.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 14);

    let bestCand: { candStart: number; aligned: ReturnType<typeof alignConsonantWindowDP>; bonusScore: number } | undefined;
    for (const [candStart] of candidates) {
      const padLeft = slice.length <= 14 ? 2 : 8;
      const padRight = slice.length <= 14 ? 8 : 22;
      const sliceStart = Math.max(0, candStart - padLeft);
      const sliceEnd = Math.min(cIndex.corpus.length, candStart + slice.length + padRight);
      const targetStr = cIndex.corpus.slice(sliceStart, sliceEnd);
      const targetFlat = cIndex.charToFlatIdx.subarray(sliceStart, sliceEnd);
      const aligned = alignConsonantWindowDP(slice, targetStr, targetFlat);
      const minHits = slice.length <= 10
        ? Math.max(4, Math.floor(slice.length * 0.60))
        : Math.max(6, Math.floor(slice.length * 0.42));
      const maxAvgCost = slice.length <= 12 ? 0.52 : 0.68;
      if (aligned.matchedCount < minHits || aligned.avgCost > maxAvgCost) continue;

      const nearBonus = hintChar >= 0 && Math.abs(candStart - hintChar) <= 55 ? 4.0 : 0;
      const bonusScore = aligned.score + nearBonus;
      if (!bestCand || bonusScore > bestCand.bonusScore) {
        bestCand = { candStart, aligned, bonusScore };
      }
    }
    return bestCand;
  };

  // For each stream token qIdx, keep best matched Quran flatWordIdx ranked by window score
  const bestTokenMatch = new Map<number, { flatIdx: number; sim: number; winScore: number }>();

  let prevCharOffset = -1;
  for (const bound of utteranceBounds) {
    const uLen = bound.end - bound.start;
    if (uLen < 4) continue;
    for (let start = bound.start; start < bound.end; start += step) {
      const slice = stream.slice(start, Math.min(bound.end, start + windowSize));
      if (slice.length < 4) break;
      const hintChar = prevCharOffset >= 0
        ? (start === bound.start ? prevCharOffset : prevCharOffset + step)
        : -1;
      const bestCand = matchConsonantWindow(slice, hintChar);
      if (bestCand) {
        const winScore = bestCand.bonusScore;
        for (const hit of bestCand.aligned.wordHits) {
          const globalQ = start + hit.qIdx;
          const sim = hit.cost === 0 ? 1.0 : 0.72;
          const prev = bestTokenMatch.get(globalQ);
          if (
            !prev
            || sim > prev.sim + 0.01
            || (Math.abs(sim - prev.sim) <= 0.01 && winScore > prev.winScore + 0.01)
          ) {
            bestTokenMatch.set(globalQ, { flatIdx: hit.flatIdx, sim, winScore });
          }
        }
        prevCharOffset = bestCand.candStart;
      } else if (hintChar >= 0) {
        prevCharOffset = hintChar;
      }
      if (start + windowSize >= bound.end) break;
    }
  }

  // Group contiguous stream matches into chronological Ayah occurrences
  interface WordTimingAgg {
    flatIdx: number;
    verseKey: string;
    versePos: number;
    startSec: number;
    endSec: number;
    hits: number;
    simSum: number;
    confSum: number;
  }

  // Group smoothed words into chronological Ayah occurrences
  interface AyahOcc {
    verse: QuranVerse;
    vLen: number;
    words: WordTimingAgg[];
    qIndices: number[];
  }

  const buildValidOccurrences = (matchMap: Map<number, { flatIdx: number; sim: number; winScore: number }>) => {
    const ordered: Array<WordTimingAgg & { qIndices: number[] }> = [];
    const entries = [...matchMap.entries()].sort((a, b) => a[0] - b[0]);
    for (const [qIdx, m] of entries) {
      const tok = stream[qIdx];
      const flatEntry = pIndex.flat[m.flatIdx];
      if (!flatEntry) continue;
      const prev = ordered[ordered.length - 1];
      if (prev && prev.flatIdx === m.flatIdx && tok.startSec - prev.endSec < 2.5) {
        prev.endSec = Math.max(prev.endSec, tok.endSec);
        prev.hits += 1;
        prev.simSum += m.sim;
        prev.confSum += tok.confidence;
        prev.qIndices.push(qIdx);
      } else {
        ordered.push({
          flatIdx: m.flatIdx,
          verseKey: flatEntry.verseKey,
          versePos: flatEntry.versePosition,
          startSec: tok.startSec,
          endSec: tok.endSec,
          hits: 1,
          simSum: m.sim,
          confSum: tok.confidence,
          qIndices: [qIdx],
        });
      }
    }

    // Drop isolated single-token jump glitches sandwiched between matching neighboring positions
    // in the same Ayah (e.g. a consonant of word 0 mis-hit onto word 4 of the same verse).
    const smoothed: Array<WordTimingAgg & { qIndices: number[] }> = [];
    for (let i = 0; i < ordered.length; i++) {
      const cur = ordered[i];
      const prev = smoothed[smoothed.length - 1];
      const next = ordered[i + 1];
      const isIsolatedForwardJump = Boolean(
        prev
        && next
        && cur.hits === 1
        && cur.verseKey === prev.verseKey
        && cur.verseKey === next.verseKey
        && cur.versePos >= prev.versePos + 2
        && next.versePos <= prev.versePos + 1
        && cur.startSec - prev.endSec < 1.2
        && next.startSec - cur.endSec < 1.2,
      );
      const isIsolatedBackwardJump = Boolean(
        prev
        && next
        && cur.hits === 1
        && cur.verseKey === prev.verseKey
        && cur.verseKey === next.verseKey
        && cur.versePos <= prev.versePos - 2
        && next.versePos >= prev.versePos
        && cur.startSec - prev.endSec < 1.2
        && next.startSec - cur.endSec < 1.2,
      );
      if (isIsolatedForwardJump || isIsolatedBackwardJump) continue;
      smoothed.push(cur);
    }

    const occs: AyahOcc[] = [];
    for (const w of smoothed) {
      const verse = index.byRef.get(w.verseKey);
      const vEntries = pIndex.byRef.get(w.verseKey);
      if (!verse || !vEntries) continue;
      const prev = occs[occs.length - 1];
      const isBackward = Boolean(
        prev
        && prev.verse.surah === verse.surah
        && prev.verse.ayah === verse.ayah
        && w.versePos < prev.words[prev.words.length - 1].versePos - 1,
      );
      const isPaused = Boolean(
        prev
        && hasAcousticPauseBetween(
          prev.words[prev.words.length - 1].endSec,
          w.startSec,
          pauseMids,
          0.55,
          (prev.words[prev.words.length - 1].startSec + prev.words[prev.words.length - 1].endSec) * 0.5,
          (w.startSec + w.endSec) * 0.5,
        ),
      );
      if (
        prev
        && prev.verse.surah === verse.surah
        && prev.verse.ayah === verse.ayah
        && !isBackward
        && !(isPaused && w.versePos === prev.words[prev.words.length - 1].versePos)
        && w.startSec - prev.words[prev.words.length - 1].endSec < 5.0
      ) {
        prev.words.push(w);
        prev.qIndices.push(...w.qIndices);
      } else {
        occs.push({ verse, vLen: vEntries.length, words: [w], qIndices: [...w.qIndices] });
      }
    }

    const isQualityOcc = (o: AyahOcc): boolean => {
      const distinctPositions = new Set(o.words.map((w) => w.versePos));
      const distinct = distinctPositions.size;
      if (distinct < Math.min(2, o.vLen)) return false;

      const sortedPos = [...distinctPositions].sort((a, b) => a - b);
      const spanLen = sortedPos[sortedPos.length - 1] - sortedPos[0] + 1;
      const internalRatio = distinct / Math.max(1, spanLen);
      const totalHits = o.words.reduce((s, w) => s + w.hits, 0);
      const avgSim = o.words.reduce((s, w) => s + w.simSum, 0) / Math.max(1, totalHits);

      // Expected consonant count across the covered word span (approximate from phonetic index skeletons)
      const vEntries = pIndex.byRef.get(`${o.verse.surah}:${o.verse.ayah}`) || [];
      let spanExpectedChars = 0;
      for (let vp = sortedPos[0]; vp <= sortedPos[sortedPos.length - 1]; vp++) {
        spanExpectedChars += (vEntries[vp]?.skeleton || '').length;
      }
      const consonantCoverage = spanExpectedChars > 0 ? totalHits / spanExpectedChars : 1;

      // Reject sparse cross-ayah DP smears (e.g. a repeated verse partially dumped onto the preceding verse)
      if (spanExpectedChars >= 5 && consonantCoverage < 0.52 && (distinct <= 4 || internalRatio < 0.80)) return false;
      if (distinct <= 3 && internalRatio <= 0.75 && consonantCoverage < 0.70) return false;
      if (spanLen >= 3 && internalRatio < 0.62 && avgSim < 0.90) return false;
      if (totalHits < Math.min(5, spanExpectedChars) && consonantCoverage < 0.55) return false;
      return true;
    };

    const accepted: AyahOcc[] = [];
    const rejected: AyahOcc[] = [];
    for (const o of occs) {
      if (isQualityOcc(o)) accepted.push(o);
      else rejected.push(o);
    }
    return { accepted, rejected };
  };

  let { accepted: validOccs, rejected: rejectedOccs } = buildValidOccurrences(bestTokenMatch);

  // Release stream tokens from rejected low-coverage occurrences and re-match any
  // contiguous unmatched runs (>= 6 tokens) directly against the corpus. This rescues
  // back-to-back repeated ayahs (e.g. 36:59 recited twice at t=0) whose first copy
  // cannot fit alongside the second copy in a single long sliding window.
  const usedQ = new Set<number>();
  for (const occ of validOccs) {
    for (const qi of occ.qIndices) usedQ.add(qi);
  }
  const shouldRescue = rejectedOccs.length > 0 || (stream.length >= 6 && (() => {
    let run = 0;
    for (let qi = 0; qi < stream.length; qi++) {
      if (!usedQ.has(qi)) {
        run++;
        if (run >= 6) return true;
      } else run = 0;
    }
    return false;
  })());

  if (shouldRescue) {
    let rescuedAny = false;
    for (const bound of utteranceBounds) {
      let rStart = bound.start;
      while (rStart < bound.end) {
        if (usedQ.has(rStart)) { rStart++; continue; }
        let rEnd = rStart;
        while (rEnd < bound.end && !usedQ.has(rEnd)) rEnd++;
        const runLen = rEnd - rStart;
        if (runLen >= 5) {
          const subSlice = stream.slice(rStart, rEnd);
          let nearbyCharHint = -1;
          for (let back = rStart - 1; back >= 0; back--) {
            const pm = bestTokenMatch.get(back);
            if (pm && usedQ.has(back)) {
              const pEntry = pIndex.flat[pm.flatIdx];
              const vEntries = pEntry ? pIndex.byRef.get(pEntry.verseKey) : undefined;
              if (vEntries?.[0]) {
                const approxPos = cIndex.corpus.indexOf(vEntries[0].skeleton);
                if (approxPos >= 0) nearbyCharHint = approxPos;
              }
              break;
            }
          }
          const bestSub = matchConsonantWindow(subSlice, nearbyCharHint);
          if (bestSub) {
            for (let qi = rStart; qi < rEnd; qi++) bestTokenMatch.delete(qi);
            for (const hit of bestSub.aligned.wordHits) {
              const globalQ = rStart + hit.qIdx;
              const sim = hit.cost === 0 ? 1.0 : 0.72;
              bestTokenMatch.set(globalQ, { flatIdx: hit.flatIdx, sim, winScore: bestSub.bonusScore });
            }
            rescuedAny = true;
          }
        }
        rStart = rEnd;
      }
    }
    if (rescuedAny) {
      for (const occ of rejectedOccs) {
        for (const qi of occ.qIndices) {
          const m = bestTokenMatch.get(qi);
          if (m && pIndex.flat[m.flatIdx]?.verseKey === `${occ.verse.surah}:${occ.verse.ayah}`) {
            bestTokenMatch.delete(qi);
          }
        }
      }
      const rebuilt = buildValidOccurrences(bestTokenMatch);
      validOccs = rebuilt.accepted;
      rejectedOccs = rebuilt.rejected;
    }
  }

  const segments: QuranAyahSegment[] = [];
  const uncertainWords: MatchedRecitationDiagnostics['uncertainWords'] = [];
  let omittedWordsCount = 0;
  const seenRefs = new Set<string>();
  let repeatedSegmentsCount = 0;

  for (let i = 0; i < validOccs.length; i++) {
    const occ = validOccs[i];
    const vEntries = pIndex.byRef.get(`${occ.verse.surah}:${occ.verse.ayah}`) || [];
    let sortedW = [...occ.words].sort((a, b) => a.versePos - b.versePos || a.startSec - b.startSec);
    // Trim 1-consonant edge-word bleed when a multi-consonant edge word matched only 1 stray consonant
    // while neighboring word(s) are solidly matched.
    while (sortedW.length >= 3) {
      const firstW = sortedW[0];
      const expectedFirstLen = (vEntries[firstW.versePos]?.skeleton || '').length;
      if (firstW.hits === 1 && expectedFirstLen >= 4 && sortedW[1].versePos >= firstW.versePos + 1) {
        sortedW = sortedW.slice(1);
      } else break;
    }
    while (sortedW.length >= 3) {
      const lastW = sortedW[sortedW.length - 1];
      const expectedLastLen = (vEntries[lastW.versePos]?.skeleton || '').length;
      if (lastW.hits === 1 && expectedLastLen >= 4 && sortedW[sortedW.length - 2].versePos <= lastW.versePos - 1) {
        sortedW = sortedW.slice(0, -1);
      } else break;
    }
    let vStart = sortedW[0].versePos;
    let vEnd = sortedW[sortedW.length - 1].versePos;

    // Include slightly clipped opening/closing words of the verse if adjacent audio spans them
    // and the occurrence is already a dense, high-coverage match.
    const distinctCount = new Set(sortedW.map((w) => w.versePos)).size;
    const spanDensity = distinctCount / Math.max(1, vEnd - vStart + 1);
    const prevSegEnd = segments.length ? segments[segments.length - 1].end : 0;
    const nextStart = i < validOccs.length - 1 ? validOccs[i + 1].words[0].startSec : Number.POSITIVE_INFINITY;
    if (vStart > 0 && vStart <= 2 && spanDensity >= 0.72 && sortedW[0].startSec - prevSegEnd >= 0.35) {
      const ivBefore = speechIntervals.some(
        (iv) => iv.end >= sortedW[0].startSec - 0.1 && iv.start <= sortedW[0].startSec - 0.2,
      );
      if (ivBefore || (speechIntervals.length === 0 && i === 0)) vStart = 0;
    }
    if (vEnd >= occ.vLen - 3 && vEnd < occ.vLen - 1 && spanDensity >= 0.72 && nextStart - sortedW[sortedW.length - 1].endSec >= 0.35) {
      const ivAfter = speechIntervals.length === 0 || speechIntervals.some(
        (iv) => iv.start <= sortedW[sortedW.length - 1].endSec + 0.1 && iv.end >= sortedW[sortedW.length - 1].endSec + 0.2,
      );
      if (ivAfter) vEnd = occ.vLen - 1;
    }

    const posMap = new Map<number, WordTimingAgg>();
    for (const w of sortedW) {
      const existing = posMap.get(w.versePos);
      if (!existing) posMap.set(w.versePos, w);
      else {
        existing.endSec = Math.max(existing.endSec, w.endSec);
        existing.hits += w.hits;
        existing.simSum += w.simSum;
      }
    }

    for (let vp = vStart; vp <= vEnd; vp++) {
      const hit = posMap.get(vp);
      if (!hit) {
        omittedWordsCount += 1;
        uncertainWords.push({ surah: occ.verse.surah, ayah: occ.verse.ayah, versePos: vp, similarity: 0 });
      }
    }

    const segStart = Math.max(0, sortedW[0].startSec - (vStart < sortedW[0].versePos ? 0.55 : 0.04));
    const segEnd = Math.max(segStart + 0.15, sortedW[sortedW.length - 1].endSec + (vEnd > sortedW[sortedW.length - 1].versePos ? 0.55 : 0.04));

    const refKey = `${occ.verse.surah}:${occ.verse.ayah}`;
    if (seenRefs.has(refKey)) repeatedSegmentsCount += 1;
    seenRefs.add(refKey);

    const wordTimings: WordTimingHint[] = [...posMap.values()]
      .sort((a, b) => a.versePos - b.versePos)
      .map((w) => {
        const sim = w.simSum / Math.max(1, w.hits);
        const conf = w.confSum / Math.max(1, w.hits);
        return {
          versePos: w.versePos,
          start: Number(w.startSec.toFixed(3)),
          end: Number(w.endSec.toFixed(3)),
          confidence: Number(((sim + conf) * 0.5).toFixed(3)),
          lowConfidence: sim < 0.55 || conf < 0.45,
        };
      });

    segments.push({
      id: `${occ.verse.surah}:${occ.verse.ayah}:${segStart.toFixed(2)}`,
      surah: occ.verse.surah,
      ayah: occ.verse.ayah,
      start: Number(segStart.toFixed(3)),
      end: Number(segEnd.toFixed(3)),
      arabic: occ.verse.arabic,
      english: occ.verse.english,
      confidence: 0.9,
      source: 'transcript-alignment',
      verseWordStart: vStart,
      verseWordEnd: vEnd,
      wordTimings,
      isAyahEnd: vEnd >= occ.vLen - 1,
      alignmentProvider: 'tajweedformer-v4',
    });
  }

  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i].end > segments[i + 1].start) {
      segments[i].end = Math.max(segments[i].start + 0.08, segments[i + 1].start);
    }
  }

  return {
    segments,
    diagnostics: {
      tfWordCount: stream.length,
      matchedTfWordCount: bestTokenMatch.size,
      omittedWordsCount,
      repeatedSegmentsCount,
      uncertainWords,
    },
  };
}

/**
 * Identifies the chronological sequence of canonical Hafs Ayahs recited in a TajweedFormer V4
 * recognition output, preserving repeated phrases, partial Ayahs, and opening Muqatta'at,
 * and detecting omitted/uncertain words without using an LLM.
 */
export function matchTajweedRecognitionToQuran(
  payload: TajweedRecognitionInput,
  index: QuranIndex,
  speechIntervals: Array<{ start: number; end: number }> = [],
): { segments: QuranAyahSegment[]; diagnostics: MatchedRecitationDiagnostics } {
  const pIndex = getPhoneticQuranIndex(index);
  const hasContinuousTokens = (payload.words || []).some((w) => /\s/.test(w.text.trim()) || w.text.length > 40);
  if (hasContinuousTokens) {
    const streamMatched = matchContinuousPhoneticStream(payload, pIndex, index, speechIntervals);
    if (streamMatched.segments.length > 0) return streamMatched;
  }

  const tfWords = prepareCleanTfWords(payload);
  if (tfWords.length < 1) {
    return {
      segments: [],
      diagnostics: { tfWordCount: 0, matchedTfWordCount: 0, omittedWordsCount: 0, repeatedSegmentsCount: 0, uncertainWords: [] },
    };
  }

  // Handle ultra-short 1-2 word Muqatta'at recitations directly
  if (tfWords.length <= 2) {
    const joinedSkel = tfWords.map((w) => w.skeleton).join('');
    for (const verse of index.verses) {
      if (verse.tokens.length > 2) continue;
      const vEntries = pIndex.byRef.get(`${verse.surah}:${verse.ayah}`) || [];
      const vSkel = vEntries.map((x) => x.skeleton).join('');
      const m = skeletonTokensMatchCost(joinedSkel, vSkel);
      if (m.matched && vEntries.length) {
        const s = tfWords[0].startSec;
        const e = tfWords[tfWords.length - 1].endSec;
        return {
          segments: [{
            id: `${verse.surah}:${verse.ayah}:${s.toFixed(2)}`,
            surah: verse.surah,
            ayah: verse.ayah,
            start: s,
            end: Math.max(s + 0.15, e),
            arabic: verse.arabic,
            english: verse.english,
            confidence: Number(Math.max(0.7, m.similarity).toFixed(3)),
            source: 'transcript-alignment',
            verseWordStart: 0,
            verseWordEnd: vEntries.length - 1,
            wordTimings: [{ versePos: 0, start: s, end: e, confidence: m.similarity }],
            recitedWords: tfWords.map((w) => ({ text: w.rawText, start: w.startSec, end: w.endSec })),
            isAyahEnd: true,
          }],
          diagnostics: { tfWordCount: tfWords.length, matchedTfWordCount: tfWords.length, omittedWordsCount: 0, repeatedSegmentsCount: 0, uncertainWords: [] },
        };
      }
    }
  }

  const pairMap = new Map<string, MatchedPair>();

  const matchSlice = (
    chunk: CleanTfWord[],
    hintOffset: number,
  ): number => {
    if (chunk.length < 2) return hintOffset;
    const gram = chunk.length >= 6 ? 3 : 2;
    const votes = new Map<number, number>();

    const addVotes = (key: string, shift: number, weight: number) => {
      const positions = pIndex.ngrams.get(key);
      if (!positions || positions.length > 55) return;
      for (const pos of positions) {
        const cand = pos - shift;
        votes.set(cand, (votes.get(cand) || 0) + weight);
      }
    };

    for (let i = 0; i <= chunk.length - gram; i++) {
      const k1 = chunk.slice(i, i + gram).map((x) => x.skeleton).join(' ');
      addVotes(k1, i, 2.0);
      const k2 = chunk.slice(i, i + gram).map((x) => x.weakSkeleton).join(' ');
      if (k2 !== k1) addVotes(k2, i, 1.0);
    }

    if (hintOffset >= 0) {
      votes.set(hintOffset, (votes.get(hintOffset) || 0) + 1.5);
    }

    const candidates = [...votes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
    const minMatched = chunk.length <= 5 ? 2 : Math.max(3, Math.floor(chunk.length * 0.2));

    let best: { candOffset: number; votes: number; aligned: ReturnType<typeof alignPhoneticChunk>; dist: number } | undefined;
    for (const [candOffset, voteScore] of candidates) {
      const aligned = alignPhoneticChunk(chunk, pIndex, candOffset);
      if (aligned.exactCount < minMatched || aligned.avgCost > 1.02) continue;
      const dist = hintOffset < 0 ? 0 : Math.abs(candOffset - hintOffset);
      const continuityBonus = hintOffset >= 0 && dist <= 18 ? 0.8 : 0;
      const candidateScore = aligned.weightedScore + continuityBonus;
      const bestScore = best ? best.aligned.weightedScore + (hintOffset >= 0 && best.dist <= 18 ? 0.8 : 0) : -1;

      if (
        !best
        || candidateScore > bestScore + 0.25
        || (Math.abs(candidateScore - bestScore) <= 0.25 && aligned.avgCost < best.aligned.avgCost - 0.01)
      ) {
        best = { candOffset, votes: voteScore, aligned, dist };
      }
    }

    if (best) {
      for (const pair of best.aligned.pairs) {
        const key = `${pair.tfStartIdx}:${pair.tfEndIdx}:${pair.quranFlatIdx}`;
        const prev = pairMap.get(key);
        if (!prev || pair.similarity > prev.similarity) {
          pairMap.set(key, pair);
        }
      }
      return best.candOffset;
    }
    return hintOffset;
  };

  // Sliding window retrieval across full Quran corpus
  const windowSize = 20;
  const step = 7;
  let prevOffset = -1;

  for (let offset = 0; offset < tfWords.length; offset += step) {
    const chunk = tfWords.slice(offset, Math.min(tfWords.length, offset + windowSize));
    const expectedNext = prevOffset >= 0 ? prevOffset + step : -1;
    const matchedOffset = matchSlice(chunk, expectedNext);
    if (matchedOffset !== expectedNext && matchedOffset >= 0) {
      prevOffset = matchedOffset;
    } else if (expectedNext >= 0) {
      prevOffset = expectedNext;
    }
    if (offset + windowSize >= tfWords.length) break;
  }

  // Second pass: recover any contiguous unmatched TF word runs (e.g., repeated Ayah/phrase or Surah jump)
  const coveredTfIdx = new Set<number>();
  for (const pair of pairMap.values()) {
    for (let idx = pair.tfStartIdx; idx <= pair.tfEndIdx; idx++) {
      coveredTfIdx.add(idx);
    }
  }
  let runStart = -1;
  for (let i = 0; i <= tfWords.length; i++) {
    const isCovered = i < tfWords.length ? coveredTfIdx.has(i) : true;
    if (!isCovered && runStart < 0) {
      runStart = i;
    } else if (isCovered && runStart >= 0) {
      const runLen = i - runStart;
      if (runLen >= 2) {
        // Estimate nearby Quran flat offset from preceding matched pair in case the reciter repeated a clause
        let nearbyFlat = -1;
        for (const pair of pairMap.values()) {
          if (pair.tfEndIdx < runStart && pair.quranFlatIdx >= 0) {
            nearbyFlat = Math.max(0, pair.quranFlatIdx - 8);
          }
        }
        for (let rOff = runStart; rOff < i; rOff += step) {
          const slice = tfWords.slice(rOff, Math.min(i, rOff + windowSize));
          matchSlice(slice, nearbyFlat);
          if (rOff + windowSize >= i) break;
        }
      }
      runStart = -1;
    }
  }

  const sortedPairs = [...pairMap.values()].sort(
    (a, b) => a.tfStartIdx - b.tfStartIdx || a.quranFlatIdx - b.quranFlatIdx,
  );
  if (!sortedPairs.length) {
    return {
      segments: [],
      diagnostics: { tfWordCount: tfWords.length, matchedTfWordCount: 0, omittedWordsCount: 0, repeatedSegmentsCount: 0, uncertainWords: [] },
    };
  }

  // Group contiguous chronological pairs into Ayah occurrences (preserving repeated clauses as separate segments)
  interface RawGroup {
    verse: QuranVerse;
    verseEntries: PhoneticWordEntry[];
    tfMinIdx: number;
    tfMaxIdx: number;
    pairs: MatchedPair[];
  }
  const rawGroups: RawGroup[] = [];
  let curGroup: RawGroup | undefined;
  let prevPair: MatchedPair | undefined;

  const tfPauseMids = computePauseMidpoints(speechIntervals);
  for (const pair of sortedPairs) {
    const verse = index.byRef.get(pair.verseKey);
    const vEntries = pIndex.byRef.get(pair.verseKey);
    if (!verse || !vEntries) continue;

    const wStart = tfWords[pair.tfStartIdx];
    const prevWEnd = prevPair ? tfWords[prevPair.tfEndIdx].endSec : 0;
    const isBackwardRepeat = Boolean(
      prevPair
      && curGroup
      && curGroup.verse.surah === verse.surah
      && curGroup.verse.ayah === verse.ayah
      && pair.quranFlatIdx < prevPair.quranFlatIdx - 1,
    );
    const isRepeatedStartAtPause = Boolean(
      prevPair
      && curGroup
      && curGroup.verse.surah === verse.surah
      && curGroup.verse.ayah === verse.ayah
      && (pIndex.flat[pair.quranFlatIdx]?.versePosition ?? 0) === 0
      && hasAcousticPauseBetween(prevWEnd, wStart.startSec, tfPauseMids, 0.55),
    );
    const contiguous = Boolean(
      curGroup
      && prevPair
      && curGroup.verse.surah === verse.surah
      && curGroup.verse.ayah === verse.ayah
      && !isBackwardRepeat
      && !isRepeatedStartAtPause
      && pair.tfStartIdx - prevPair.tfEndIdx <= 5
      && wStart.startSec - prevWEnd < 4.5,
    );
    if (!contiguous) {
      curGroup = {
        verse,
        verseEntries: vEntries,
        tfMinIdx: pair.tfStartIdx,
        tfMaxIdx: pair.tfEndIdx,
        pairs: [],
      };
      rawGroups.push(curGroup);
    }
    curGroup!.tfMinIdx = Math.min(curGroup!.tfMinIdx, pair.tfStartIdx);
    curGroup!.tfMaxIdx = Math.max(curGroup!.tfMaxIdx, pair.tfEndIdx);
    curGroup!.pairs.push(pair);
    prevPair = pair;
  }

  // Filter low-evidence noise fragments
  const filteredGroups = rawGroups.filter((g) => {
    const distinctPos = new Set(g.pairs.map((p) => pIndex.flat[p.quranFlatIdx]?.versePosition ?? 0)).size;
    const minRequired = g.verseEntries.length <= 3 ? Math.min(2, g.verseEntries.length) : Math.min(3, g.verseEntries.length);
    if (distinctPos >= minRequired) return true;
    const avgSim = g.pairs.reduce((s, p) => s + p.similarity, 0) / Math.max(1, g.pairs.length);
    return distinctPos >= 2 && avgSim >= 0.88;
  });

  if (!filteredGroups.length) {
    return {
      segments: [],
      diagnostics: { tfWordCount: tfWords.length, matchedTfWordCount: 0, omittedWordsCount: 0, repeatedSegmentsCount: 0, uncertainWords: [] },
    };
  }

  // Merge adjacent fragments of the exact same Ayah when they move monotonically forward within 4s
  const mergedGroups: RawGroup[] = [];
  for (const g of filteredGroups) {
    const prev = mergedGroups[mergedGroups.length - 1];
    const curMinPos = Math.min(...g.pairs.map((p) => pIndex.flat[p.quranFlatIdx]?.versePosition ?? 0));
    const pausedRestart = Boolean(
      prev
      && curMinPos === 0
      && hasAcousticPauseBetween(tfWords[prev.tfMaxIdx].endSec, tfWords[g.tfMinIdx].startSec, tfPauseMids, 0.55),
    );
    if (
      prev
      && prev.verse.surah === g.verse.surah
      && prev.verse.ayah === g.verse.ayah
      && !pausedRestart
      && tfWords[g.tfMinIdx].startSec - tfWords[prev.tfMaxIdx].endSec < 4.0
    ) {
      const prevMaxQ = Math.max(...prev.pairs.map((p) => p.quranFlatIdx));
      const curMinQ = Math.min(...g.pairs.map((p) => p.quranFlatIdx));
      if (curMinQ >= prevMaxQ - 1) {
        prev.tfMaxIdx = Math.max(prev.tfMaxIdx, g.tfMaxIdx);
        prev.pairs.push(...g.pairs);
        continue;
      }
    }
    mergedGroups.push({ ...g, pairs: [...g.pairs] });
  }

  // Expand boundaries cleanly across adjacent unmatched TF words for opening/closing verse words
  const segments: QuranAyahSegment[] = [];
  const uncertainWords: MatchedRecitationDiagnostics['uncertainWords'] = [];
  let omittedWordsCount = 0;
  const seenVerseRefs = new Set<string>();
  let repeatedSegmentsCount = 0;

  for (let i = 0; i < mergedGroups.length; i++) {
    const g = mergedGroups[i];
    const floorTfIdx = i > 0 ? mergedGroups[i - 1].tfMaxIdx + 1 : 0;
    const ceilTfIdx = i < mergedGroups.length - 1 ? mergedGroups[i + 1].tfMinIdx - 1 : tfWords.length - 1;

    // Expand window conservatively by 1 leading / 1 trailing unmatched TF word to catch split particles without swallowing repeated verses
    const searchStart = Math.max(floorTfIdx, g.tfMinIdx - 1);
    const searchEnd = Math.min(ceilTfIdx, g.tfMaxIdx + 1);
    const candidateSlice = tfWords.slice(searchStart, searchEnd + 1);
    const aligned = alignTfWordsToVerse(candidateSlice, g.verseEntries);

    const effective = aligned.length >= 2
      ? aligned
      : g.pairs.map((p) => ({
          versePos: pIndex.flat[p.quranFlatIdx]?.versePosition ?? 0,
          start: tfWords[p.tfStartIdx].startSec,
          end: tfWords[p.tfEndIdx].endSec,
          similarity: p.similarity,
          tfConfidence: tfWords[p.tfStartIdx].confidence,
        }));

    if (!effective.length) continue;
    effective.sort((a, b) => a.versePos - b.versePos || a.start - b.start);

    let vStart = Math.max(0, Math.min(g.verseEntries.length - 1, effective[0].versePos));
    let vEnd = Math.max(vStart, Math.min(g.verseEntries.length - 1, effective[effective.length - 1].versePos));

    // If word 0 was slightly missed by TF CTC decoding (e.g. a quiet "و" / prefix) AND there is active audio right before word 1 within this verse's boundary, include pos 0 for MFA verification
    const prevEndSec = segments.length ? segments[segments.length - 1].end : 0;
    if (vStart === 1 && effective[0].start - prevEndSec >= 0.25) {
      const hasSpeechBeforeFirst = speechIntervals.some(
        (iv) => iv.end >= effective[0].start - 0.05 && iv.start <= effective[0].start - 0.20,
      );
      if (hasSpeechBeforeFirst || i === 0) {
        vStart = 0;
      }
    }

    const posMap = new Map(effective.map((e) => [e.versePos, e]));
    for (let vp = vStart; vp <= vEnd; vp++) {
      const hit = posMap.get(vp);
      if (!hit) {
        omittedWordsCount += 1;
        uncertainWords.push({ surah: g.verse.surah, ayah: g.verse.ayah, versePos: vp, similarity: 0 });
      } else if (hit.similarity < 0.55 || hit.tfConfidence < 0.50) {
        uncertainWords.push({ surah: g.verse.surah, ayah: g.verse.ayah, versePos: vp, similarity: Number(hit.similarity.toFixed(3)) });
      }
    }

    const segStart = Math.max(0, effective[0].start);
    const segEnd = Math.max(segStart + 0.12, effective[effective.length - 1].end);
    const avgSim = effective.reduce((acc, e) => acc + e.similarity, 0) / effective.length;
    const refKey = `${g.verse.surah}:${g.verse.ayah}`;
    if (seenVerseRefs.has(refKey)) repeatedSegmentsCount += 1;
    seenVerseRefs.add(refKey);

    const wordTimings: WordTimingHint[] = effective.map((e) => ({
      versePos: e.versePos,
      start: Number(e.start.toFixed(3)),
      end: Number(e.end.toFixed(3)),
      confidence: Number(((e.similarity + e.tfConfidence) * 0.5).toFixed(3)),
      lowConfidence: e.similarity < 0.55 || e.tfConfidence < 0.45,
    }));

    const recitedWords: RecitedWord[] = candidateSlice.map((w) => ({
      text: w.rawText,
      start: Number(w.startSec.toFixed(3)),
      end: Number(w.endSec.toFixed(3)),
    }));

    segments.push({
      id: `${g.verse.surah}:${g.verse.ayah}:${segStart.toFixed(2)}`,
      surah: g.verse.surah,
      ayah: g.verse.ayah,
      start: Number(segStart.toFixed(3)),
      end: Number(segEnd.toFixed(3)),
      arabic: g.verse.arabic,
      english: g.verse.english,
      confidence: Number(Math.min(0.99, 0.55 + avgSim * 0.44).toFixed(3)),
      source: 'transcript-alignment',
      verseWordStart: vStart,
      verseWordEnd: vEnd,
      wordTimings,
      recitedWords,
      isAyahEnd: vEnd >= g.verseEntries.length - 1,
      alignmentProvider: 'tajweedformer-v4',
    });
  }

  // Clamp any overlapping segment bounds monotonically
  for (let i = 0; i < segments.length - 1; i++) {
    if (segments[i].end > segments[i + 1].start) {
      segments[i].end = Math.max(segments[i].start + 0.08, segments[i + 1].start);
    }
  }

  return {
    segments,
    diagnostics: {
      tfWordCount: tfWords.length,
      matchedTfWordCount: new Set(sortedPairs.map((p) => p.tfStartIdx)).size,
      omittedWordsCount,
      repeatedSegmentsCount,
      uncertainWords,
    },
  };
}
