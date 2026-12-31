import fs from 'node:fs/promises';
import path from 'node:path';
import { ThinkingLevel, Type } from '@google/genai';
import { AUDIO_MODEL_PRIORITY, getGeminiApiKey, MAX_CONCURRENT_AI } from './config.js';
import {
  buildGenerateContentConfig,
  callWithModelFallback,
  createGeminiClient,
  supportsStructuredJsonSchema,
} from './modelRouter.js';
import type { TimedWord } from './types.js';
import { run } from './utils.js';
import {
  type AcousticNoiseBaseline,
  type ForceAlignedWord,
  extractAcousticFramesFromPcm,
  forceAlignWordsToPcm,
} from './forced-aligner.js';

export interface QuranVerse {
  surah: number;
  ayah: number;
  surahName: string;
  arabic: string;
  english: string;
  tokens: string[];
}
export interface WordTimingHint {
  versePos: number;
  start: number;
  end: number;
  confidence?: number;
  acousticSnrDb?: number;
  voicedRatio?: number;
  lowConfidence?: boolean;
}
export interface RecitedWord {
  text: string;
  start: number;
  end: number;
}
export interface QuranAyahSegment {
  id: string;
  surah: number;
  ayah: number;
  start: number;
  end: number;
  arabic: string;
  english: string;
  confidence: number;
  source: 'transcript-alignment' | 'gemini-audio';
  isAyahEnd?: boolean;
  verseWordStart?: number;
  verseWordEnd?: number;
  englishCharStart?: number;
  englishCharEnd?: number;
  audioRecoveredFromSpeechInterval?: boolean;
  alignmentProvider?: string;
  alignmentConfidence?: number;
  uncertainWordIndices?: number[];
  wordTimings?: WordTimingHint[];
  recitedWords?: RecitedWord[];
}
interface ArabicSurah { id: number; name: string; total_verses: number; verses: Array<{ id: number; text: string }> }
interface EnglishSurah { Ayahs: Record<string, { 'Mustafa Khattab 2018': string }>; }
export interface QuranIndex {
  verses: QuranVerse[];
  byRef: Map<string, QuranVerse>;
  flat: Array<{ token: string; verseKey: string; versePosition: number }>;
  ngrams: Map<string, number[]>;
}

let cachedIndex: QuranIndex | undefined;
const ROOT = process.cwd();

function decodeHtml(value: string): string {
  return value
    .replace(/<\/?i>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/gi, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeArabicToken(value: string): string {
  return value.normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u08D3-\u08FF]/g, '')
    .replace(/[ـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/[ؤ]/g, 'و')
    .replace(/[ئ]/g, 'ي')
    .replace(/[ىی]/g, 'ي')
    .replace(/[ک]/g, 'ك')
    .replace(/[ة]/g, 'ه')
    .replace(/[^\u0621-\u064A]/g, '');
}

export function canonicalArabicSkeleton(normToken: string): string {
  if (!normToken) return '';
  let out = normToken
    .replace(/وه$/g, 'ه')
    .replace(/ت$/g, 'ه');
  if (out.length >= 4) {
    out = out.replace(/[يا]$/g, 'ا');
  }
  if (out.length >= 3) {
    out = out[0] + out.slice(1, -1).replace(/[اء]/g, '') + out[out.length - 1];
  }
  return out;
}

export function arabicTokenMatchCost(queryNorm: string, targetNorm: string): { matched: boolean; cost: number } {
  if (!queryNorm || !targetNorm) return { matched: false, cost: 1.55 };
  if (queryNorm === targetNorm) return { matched: true, cost: 0 };
  if (queryNorm.length >= 2 && targetNorm.length >= 2) {
    const qSkel = canonicalArabicSkeleton(queryNorm);
    const tSkel = canonicalArabicSkeleton(targetNorm);
    if (qSkel.length >= 2 && qSkel === tSkel && Math.abs(queryNorm.length - targetNorm.length) <= 2) {
      return { matched: true, cost: 0.16 };
    }
  }
  return { matched: false, cost: 1.55 };
}

export function tokenizeArabic(value: string): string[] {
  return value.split(/\s+/).map(normalizeArabicToken).filter(Boolean);
}

export async function loadQuranIndex(): Promise<QuranIndex> {
  if (cachedIndex) return cachedIndex;
  const [arRaw, enRaw] = await Promise.all([
    fs.readFile(path.join(ROOT, 'data/quran/ar.json'), 'utf8'),
    fs.readFile(path.join(ROOT, 'data/quran/en-mustafa-khattab-2018.json'), 'utf8'),
  ]);
  const arabic = JSON.parse(arRaw) as ArabicSurah[];
  const english = JSON.parse(enRaw) as Record<string, EnglishSurah>;
  if (!Array.isArray(arabic) || arabic.length !== 114) throw new Error('Arabic Quran database must contain all 114 Surahs.');
  if (Object.keys(english).length !== 114) throw new Error('English Quran database must contain all 114 Surahs.');

  const verses: QuranVerse[] = [];
  const byRef = new Map<string, QuranVerse>();
  const flat: QuranIndex['flat'] = [];
  for (const surah of arabic) {
    const translatedSurah = english[String(surah.id)];
    if (!translatedSurah?.Ayahs) throw new Error(`English translation is missing Surah ${surah.id}.`);
    if (surah.verses.length !== surah.total_verses) throw new Error(`Arabic Surah ${surah.id} has an unexpected Ayah count.`);
    for (const ayah of surah.verses) {
      const rawTranslation = translatedSurah.Ayahs[String(ayah.id)]?.['Mustafa Khattab 2018'];
      if (typeof rawTranslation !== 'string') throw new Error(`The supplied English translation is missing ${surah.id}:${ayah.id}.`);
      const verse: QuranVerse = {
        surah: surah.id,
        ayah: ayah.id,
        surahName: surah.name,
        arabic: ayah.text,
        english: decodeHtml(rawTranslation),
        tokens: tokenizeArabic(ayah.text),
      };
      verses.push(verse);
      byRef.set(`${surah.id}:${ayah.id}`, verse);
      verse.tokens.forEach((token, versePosition) => flat.push({ token, verseKey: `${surah.id}:${ayah.id}`, versePosition }));
    }
  }
  if (verses.length !== 6236 || flat.length < 70_000) throw new Error(`Quran database integrity check failed (${verses.length} Ayahs, ${flat.length} words).`);

  const ngrams = new Map<string, number[]>();
  for (let i = 0; i < flat.length - 1; i++) {
    for (const n of [2, 3]) {
      if (i + n > flat.length) continue;
      const key = flat.slice(i, i + n).map((x) => x.token).join(' ');
      if (!key || key.length < 5) continue;
      const positions = ngrams.get(key) || [];
      positions.push(i);
      ngrams.set(key, positions);
    }
  }
  cachedIndex = { verses, byRef, flat, ngrams };
  return cachedIndex;
}

function alignChunk(query: Array<{ token: string; sourceIndex: number }>, index: QuranIndex, offset: number) {
  const n = query.length;
  const start = Math.max(0, Math.min(index.flat.length - 1, offset - 7));
  const end = Math.min(index.flat.length, Math.max(start + 1, offset + n + 18));
  const target = index.flat.slice(start, end);
  const m = target.length;
  const cols = m + 1;
  const dp = new Float32Array((n + 1) * cols);
  const dir = new Uint8Array((n + 1) * cols);
  for (let j = 0; j <= m; j++) { dp[j] = 0; dir[j] = 3; }
  for (let i = 1; i <= n; i++) { dp[i * cols] = i * 1.28; dir[i * cols] = 2; }
  for (let i = 1; i <= n; i++) {
    const q = query[i - 1].token;
    for (let j = 1; j <= m; j++) {
      const t = target[j - 1].token;
      const mInfo = arabicTokenMatchCost(q, t);
      const substitution = dp[(i - 1) * cols + j - 1] + mInfo.cost;
      const dropTranscript = dp[(i - 1) * cols + j] + 1.28;
      const skipQuran = dp[i * cols + j - 1] + 0.92;
      const k = i * cols + j;
      if (substitution <= dropTranscript && substitution <= skipQuran) { dp[k] = substitution; dir[k] = 1; }
      else if (dropTranscript <= skipQuran) { dp[k] = dropTranscript; dir[k] = 2; }
      else { dp[k] = skipQuran; dir[k] = 3; }
    }
  }
  let bestJ = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let j = 1; j <= m; j++) {
    const cost = dp[n * cols + j];
    if (cost < bestCost) { bestCost = cost; bestJ = j; }
  }
  const pairs: Array<{ transcriptIndex: number; quranIndex: number; verseKey: string }> = [];
  let i = n;
  let j = bestJ;
  while (i > 0 && j >= 0) {
    const d = dir[i * cols + j];
    if (d === 1) {
      if (target[j - 1] && arabicTokenMatchCost(query[i - 1].token, target[j - 1].token).matched) {
        pairs.push({ transcriptIndex: query[i - 1].sourceIndex, quranIndex: start + j - 1, verseKey: target[j - 1].verseKey });
      }
      i--; j--;
    } else if (d === 2) i--;
    else if (d === 3) j--;
    else break;
  }
  return { pairs: pairs.reverse(), exact: pairs.length, cost: bestCost / Math.max(1, n) };
}

export function alignWordsToSingleVerse(wordsSlice: TimedWord[], verse: QuranVerse): WordTimingHint[] {
  const query = wordsSlice
    .map((word) => ({ token: normalizeArabicToken(word.text), word }))
    .filter((x) => x.token.length > 0);
  const target = verse.tokens;
  const n = query.length;
  const m = target.length;
  if (!n || !m) return [];
  const cols = m + 1;
  const dp = new Float32Array((n + 1) * cols);
  const dir = new Uint8Array((n + 1) * cols);
  for (let j = 0; j <= m; j++) { dp[j] = 0; dir[j] = 3; }
  for (let i = 1; i <= n; i++) { dp[i * cols] = i * 1.28; dir[i * cols] = 2; }
  for (let i = 1; i <= n; i++) {
    const q = query[i - 1].token;
    for (let j = 1; j <= m; j++) {
      const t = target[j - 1];
      const mInfo = arabicTokenMatchCost(q, t);
      const sub = dp[(i - 1) * cols + j - 1] + mInfo.cost;
      const dropQ = dp[(i - 1) * cols + j] + 1.28;
      const skipT = dp[i * cols + j - 1] + 0.92;
      const k = i * cols + j;
      if (sub <= dropQ && sub <= skipT) { dp[k] = sub; dir[k] = 1; }
      else if (dropQ <= skipT) { dp[k] = dropQ; dir[k] = 2; }
      else { dp[k] = skipT; dir[k] = 3; }
    }
  }
  let bestJ = 0;
  let bestCost = Number.POSITIVE_INFINITY;
  for (let j = 1; j <= m; j++) {
    if (dp[n * cols + j] < bestCost) { bestCost = dp[n * cols + j]; bestJ = j; }
  }
  const hints: WordTimingHint[] = [];
  let i = n;
  let j = bestJ;
  while (i > 0 && j >= 0) {
    const d = dir[i * cols + j];
    if (d === 1) {
      if (arabicTokenMatchCost(query[i - 1].token, target[j - 1]).matched) {
        const w = query[i - 1].word;
        hints.push({ versePos: j - 1, start: w.start, end: w.end });
      }
      i--; j--;
    } else if (d === 2) i--;
    else if (d === 3) j--;
    else break;
  }
  return hints.reverse();
}

function finalizeWordRange(
  verse: QuranVerse,
  hints: WordTimingHint[],
  _hasPrevSameVerse = false,
  _hasNextSameVerse = false,
): { verseWordStart: number; verseWordEnd: number; wordTimings: WordTimingHint[] } {
  const total = verse.tokens.length;
  if (!hints.length) {
    return { verseWordStart: 0, verseWordEnd: Math.max(0, total - 1), wordTimings: [] };
  }
  const sorted = [...hints].sort((a, b) => a.versePos - b.versePos || a.start - b.start);
  // Keep verse bounds strictly anchored to verified timestamped words rather than silently
  // expanding to unaligned canonical edge words (recovery happens via transcript/waveform alignment).
  const verseWordStart = Math.max(0, Math.min(total - 1, sorted[0].versePos));
  const verseWordEnd = Math.max(verseWordStart, Math.min(total - 1, sorted[sorted.length - 1].versePos));
  return { verseWordStart, verseWordEnd, wordTimings: sorted };
}

function matchesCompoundPair(w1Norm: string, w2Norm: string, quranToken: string): boolean {
  if (!w1Norm || !w2Norm || !quranToken) return false;
  if (w1Norm + w2Norm === quranToken) return true;
  if (w1Norm === 'يا' && (`ي${w2Norm}` === quranToken || `يا${w2Norm}` === quranToken)) return true;
  if (w1Norm === 'ها' && `ه${w2Norm}` === quranToken) return true;
  if (w1Norm === 'ان' && w2Norm === 'لا' && quranToken === 'الا') return true;
  if (w1Norm === 'من' && w2Norm === 'ما' && quranToken === 'مما') return true;
  if (w1Norm === 'عن' && w2Norm === 'ما' && quranToken === 'عما') return true;
  return false;
}

function expandOpeningVerseBoundary(
  words: TimedWord[],
  firstTranscriptIdx: number,
  floorTranscriptIdx: number,
  verse: QuranVerse,
  hints: WordTimingHint[],
): { startWordIdx: number; hints: WordTimingHint[] } {
  const sortedHints = [...hints].sort((a, b) => a.versePos - b.versePos || a.start - b.start);
  const firstVersePos = sortedHints[0]?.versePos ?? 0;
  let newStartIdx = firstTranscriptIdx;
  if (firstVersePos <= 0 || firstTranscriptIdx <= floorTranscriptIdx) {
    return { startWordIdx: newStartIdx, hints: sortedHints };
  }

  // Walk backwards across unmatched STT tokens up to the previous verse's end to reclaim split
  // vocatives/particles (e.g., "يا" + "زكريا" -> Uthmani "يَٰزَكَرِيَّآ") or slight STT spelling drift.
  let vPos = firstVersePos - 1;
  let tIdx = firstTranscriptIdx - 1;
  const added: WordTimingHint[] = [];

  while (vPos >= 0 && tIdx >= floorTranscriptIdx && firstTranscriptIdx - tIdx <= firstVersePos + 3) {
    const qTok = verse.tokens[vPos];
    const t1 = normalizeArabicToken(words[tIdx].text);
    const t0 = tIdx - 1 >= floorTranscriptIdx ? normalizeArabicToken(words[tIdx - 1].text) : '';
    if (t1 && t1 === qTok) {
      added.push({ versePos: vPos, start: words[tIdx].start, end: words[tIdx].end });
      newStartIdx = tIdx;
      tIdx--;
      vPos--;
    } else if (t0 && matchesCompoundPair(t0, t1, qTok)) {
      added.push({ versePos: vPos, start: words[tIdx - 1].start, end: words[tIdx].end });
      newStartIdx = tIdx - 1;
      tIdx -= 2;
      vPos--;
    } else if (t1 && ((t1.length >= 3 && qTok.includes(t1)) || (qTok.length >= 3 && t1.includes(qTok)))) {
      added.push({ versePos: vPos, start: words[tIdx].start, end: words[tIdx].end });
      newStartIdx = tIdx;
      tIdx--;
      vPos--;
    } else {
      break;
    }
  }

  return {
    startWordIdx: newStartIdx,
    hints: [...added.reverse(), ...sortedHints].sort((a, b) => a.versePos - b.versePos || a.start - b.start),
  };
}

export function matchTimedTranscript(words: TimedWord[], index: QuranIndex): QuranAyahSegment[] {
  const transcript = words.map((word, sourceIndex) => ({ token: normalizeArabicToken(word.text), sourceIndex })).filter((x) => x.token.length > 0);
  if (transcript.length < 3) return [];
  const uniquePairs = new Map<string, { transcriptIndex: number; quranIndex: number; verseKey: string }>();
  const chunkSize = 24;
  const step = 12;
  let previousCandidateOffset = -1;
  for (let offset = 0; offset < transcript.length; offset += step) {
    const chunk = transcript.slice(offset, Math.min(transcript.length, offset + chunkSize));
    if (chunk.length < 3) continue;
    const gram = chunk.length >= 9 ? 3 : 2;
    const votes = new Map<number, number>();
    for (let i = 0; i <= chunk.length - gram; i++) {
      const key = chunk.slice(i, i + gram).map((x) => x.token).join(' ');
      const positions = index.ngrams.get(key);
      if (!positions || positions.length > 40) continue;
      for (const position of positions) {
        const candidate = position - i;
        votes.set(candidate, (votes.get(candidate) || 0) + 1);
      }
    }
    const candidates = [...votes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
    const minimumExact = chunk.length <= 8 ? 2 : Math.max(3, Math.floor(chunk.length * 0.16));
    let best: { offset: number; votes: number; aligned: ReturnType<typeof alignChunk>; continuity: number } | undefined;
    for (const [candidateOffset, voteCount] of candidates) {
      if (voteCount < 1) continue;
      const aligned = alignChunk(chunk, index, candidateOffset);
      if (aligned.exact < minimumExact || aligned.cost > 1.05) continue;
      const continuity = previousCandidateOffset < 0 ? 0 : Math.abs(candidateOffset - (previousCandidateOffset + step));
      const candidate = { offset: candidateOffset, votes: voteCount, aligned, continuity };
      if (!best || candidate.aligned.exact > best.aligned.exact ||
        (candidate.aligned.exact === best.aligned.exact && candidate.aligned.cost < best.aligned.cost - 0.001) ||
        (candidate.aligned.exact === best.aligned.exact && Math.abs(candidate.aligned.cost - best.aligned.cost) <= 0.001 && candidate.votes > best.votes) ||
        (candidate.aligned.exact === best.aligned.exact && Math.abs(candidate.aligned.cost - best.aligned.cost) <= 0.001 && candidate.votes === best.votes && candidate.continuity < best.continuity)) {
        best = candidate;
      }
    }
    // Keep just the strongest corpus location for each timed transcript chunk.
    // Accumulating several repeated Quran phrases at once used to fragment the
    // timeline into competing Surahs and could suppress a perfectly good match.
    if (best) {
      for (const pair of best.aligned.pairs) uniquePairs.set(`${pair.transcriptIndex}:${pair.quranIndex}`, pair);
      previousCandidateOffset = best.offset;
    }
  }

  const pairs = [...uniquePairs.values()].sort((a, b) => a.transcriptIndex - b.transcriptIndex);
  if (!pairs.length) return [];
  const groups: Array<{ verseKey: string; pairs: typeof pairs }> = [];
  let current: typeof groups[number] | undefined;
  let previous: typeof pairs[number] | undefined;
  for (const pair of pairs) {
    const word = words[pair.transcriptIndex];
    const prevWord = previous ? words[previous.transcriptIndex] : undefined;
    const contiguous = Boolean(current && previous && current.verseKey === pair.verseKey && pair.transcriptIndex - previous.transcriptIndex <= 5 && word.start - (prevWord?.end || 0) < 3.5 && pair.quranIndex >= previous.quranIndex);
    if (!contiguous) {
      current = { verseKey: pair.verseKey, pairs: [] };
      groups.push(current);
    }
    current!.pairs.push(pair);
    previous = pair;
  }

  const raw: Array<{
    verse: QuranVerse;
    start: number;
    end: number;
    firstTranscriptIdx: number;
    lastTranscriptIdx: number;
    confidence: number;
    source: 'transcript-alignment';
    hints: WordTimingHint[];
  }> = [];
  for (const group of groups) {
    const verse = index.byRef.get(group.verseKey);
    if (!verse) continue;
    const distinctQuranWords = new Set(group.pairs.map((p) => p.quranIndex)).size;
    const minimum = verse.tokens.length <= 3
      ? Math.min(2, Math.max(1, verse.tokens.length))
      : Math.min(3, Math.max(1, verse.tokens.length));
    if (distinctQuranWords < minimum) continue;
    const tIndices = group.pairs.map((p) => p.transcriptIndex);
    const firstTranscriptIdx = Math.min(...tIndices);
    const lastTranscriptIdx = Math.max(...tIndices);
    const startWord = Math.min(...group.pairs.map((p) => words[p.transcriptIndex].start));
    const endWord = Math.max(...group.pairs.map((p) => words[p.transcriptIndex].end));
    const hints: WordTimingHint[] = group.pairs.map((p) => ({
      versePos: index.flat[p.quranIndex]?.versePosition ?? 0,
      start: words[p.transcriptIndex].start,
      end: words[p.transcriptIndex].end,
    }));
    raw.push({
      verse,
      start: startWord,
      end: endWord,
      firstTranscriptIdx,
      lastTranscriptIdx,
      confidence: Math.min(0.99, 0.58 + (distinctQuranWords / Math.max(1, verse.tokens.length)) * 0.42),
      source: 'transcript-alignment',
      hints,
    });
  }
  raw.sort((a, b) => a.start - b.start);
  const merged: typeof raw = [];
  for (const item of raw) {
    const last = merged[merged.length - 1];
    if (last && last.verse.surah === item.verse.surah && last.verse.ayah === item.verse.ayah && item.start - last.end < 3.8) {
      last.end = Math.max(last.end, item.end);
      last.firstTranscriptIdx = Math.min(last.firstTranscriptIdx, item.firstTranscriptIdx);
      last.lastTranscriptIdx = Math.max(last.lastTranscriptIdx, item.lastTranscriptIdx);
      last.confidence = Math.max(last.confidence, item.confidence);
      last.hints.push(...item.hints);
    } else merged.push({ ...item, hints: [...item.hints] });
  }

  // Reclaim opening Uthmani compound words (e.g., "يا زكريا" -> "يَٰزَكَرِيَّآ") and dense-align each verse slice.
  for (let i = 0; i < merged.length; i++) {
    const floorIdx = i > 0 ? merged[i - 1].lastTranscriptIdx + 1 : 0;
    const expanded = expandOpeningVerseBoundary(words, merged[i].firstTranscriptIdx, floorIdx, merged[i].verse, merged[i].hints);
    if (expanded.startWordIdx < merged[i].firstTranscriptIdx) {
      merged[i].firstTranscriptIdx = expanded.startWordIdx;
      merged[i].start = Math.min(merged[i].start, words[expanded.startWordIdx].start);
      merged[i].hints = expanded.hints;
    }
    const denseHints = alignWordsToSingleVerse(
      words.slice(merged[i].firstTranscriptIdx, merged[i].lastTranscriptIdx + 1),
      merged[i].verse,
    );
    if (denseHints.length >= merged[i].hints.length) {
      merged[i].hints = denseHints;
    }
  }

  return merged.map((item, i) => {
    const prevSame = Boolean(merged[i - 1] && merged[i - 1].verse.surah === item.verse.surah && merged[i - 1].verse.ayah === item.verse.ayah);
    const nextSame = Boolean(merged[i + 1] && merged[i + 1].verse.surah === item.verse.surah && merged[i + 1].verse.ayah === item.verse.ayah);
    const range = finalizeWordRange(item.verse, item.hints, prevSame, nextSame);
    const nextItem = merged[i + 1];
    const rawStart = range.wordTimings.length ? Math.min(item.start, range.wordTimings[0].start) : item.start;
    const rawEnd = range.wordTimings.length ? Math.max(item.end, range.wordTimings[range.wordTimings.length - 1].end) : item.end;
    const safeStart = Math.max(0, rawStart);
    // Preserve natural reciter pauses; only clamp overlap against the next Ayah's actual first word start.
    const resolvedEnd = nextItem && rawEnd > nextItem.start
      ? Math.max(safeStart + 0.08, nextItem.start)
      : Math.max(safeStart + 0.08, rawEnd);
    const recitedWords: RecitedWord[] = words
      .slice(item.firstTranscriptIdx, item.lastTranscriptIdx + 1)
      .map((w) => ({ text: w.text, start: w.start, end: w.end }));
    return {
      id: `${item.verse.surah}:${item.verse.ayah}:${safeStart.toFixed(2)}`,
      surah: item.verse.surah, ayah: item.verse.ayah,
      start: safeStart,
      end: resolvedEnd,
      arabic: item.verse.arabic, english: item.verse.english,
      confidence: item.confidence, source: 'transcript-alignment',
      verseWordStart: range.verseWordStart,
      verseWordEnd: range.verseWordEnd,
      wordTimings: range.wordTimings,
      recitedWords,
      isAyahEnd: range.verseWordEnd >= item.verse.tokens.length - 1,
    };
  });
}

function parseJsonText(text: string): any {
  const clean = text.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
  const tryParse = (candidate: string) => {
    try {
      return JSON.parse(candidate);
    } catch {
      try {
        return JSON.parse(candidate.replace(/,\s*([}\]])/g, '$1'));
      } catch {
        return undefined;
      }
    }
  };
  const direct = tryParse(clean);
  if (direct !== undefined) return direct;
  const objMatch = clean.match(/\{[\s\S]*\}/);
  if (objMatch) {
    const parsed = tryParse(objMatch[0]);
    if (parsed !== undefined) return parsed;
  }
  const arrMatch = clean.match(/\[[\s\S]*\]/);
  if (arrMatch) {
    const parsed = tryParse(arrMatch[0]);
    if (parsed !== undefined) return parsed;
  }
  return null;
}

function extractProposedMatchArray(parsed: any): any[] | null {
  if (!parsed) return null;
  if (Array.isArray(parsed)) return parsed;
  if (Array.isArray(parsed.segments)) return parsed.segments;
  if (Array.isArray(parsed.ayahs)) return parsed.ayahs;
  if (Array.isArray(parsed.verses)) return parsed.verses;
  return null;
}

const AYAH_MATCH_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    segments: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          surah: { type: Type.INTEGER },
          ayah: { type: Type.INTEGER },
          startWord: { type: Type.INTEGER },
          endWord: { type: Type.INTEGER },
          confidence: { type: Type.NUMBER },
        },
        required: ['surah', 'ayah', 'startWord', 'endWord', 'confidence'],
      },
    },
  },
  required: ['segments'],
};

function overlapRatio(expected: string[], actual: string[]): number {
  if (!expected.length || !actual.length) return 0;
  const small = expected.length <= actual.length ? expected : actual;
  const large = expected.length <= actual.length ? actual : expected;
  let matched = 0;
  let cursor = 0;
  for (const word of small) {
    const found = large.indexOf(word, cursor);
    if (found >= 0) { matched++; cursor = found + 1; }
  }
  return matched / Math.max(1, small.length);
}

export async function identifyAyahsWithGemini(audioPath: string, words: TimedWord[], index: QuranIndex): Promise<QuranAyahSegment[]> {
  const apiKey = getGeminiApiKey();
  if (!apiKey || !words.length) return [];
  const ai = createGeminiClient(apiKey) as any;
  const models = process.env.QURAN_MATCH_MODEL
    ? [process.env.QURAN_MATCH_MODEL, ...AUDIO_MODEL_PRIORITY]
    : AUDIO_MODEL_PRIORITY;

  const parseProposedSegments = (rawText: string, scopeWords: TimedWord[]): QuranAyahSegment[] => {
    const parsed = parseJsonText(rawText);
    const proposed = extractProposedMatchArray(parsed) || [];
    const result: QuranAyahSegment[] = [];
    for (const candidate of proposed) {
      const surah = Number(candidate.surah);
      const ayah = Number(candidate.ayah);
      const startWord = Number(candidate.startWord);
      const endWord = Number(candidate.endWord);
      const confidence = Number(candidate.confidence);
      const verse = index.byRef.get(`${surah}:${ayah}`);
      if (!verse || !Number.isInteger(startWord) || !Number.isInteger(endWord) || !Number.isFinite(confidence) || startWord < 0 || endWord < startWord || confidence < 0.45) continue;
      const wordsSlice = scopeWords.filter((w) => w.index >= startWord && w.index <= endWord);
      const fallbackSlice = wordsSlice.length ? wordsSlice : (endWord < words.length ? words.slice(startWord, endWord + 1) : []);
      if (!fallbackSlice.length) continue;
      const actual = fallbackSlice.map((w) => normalizeArabicToken(w.text)).filter(Boolean);
      const hints = alignWordsToSingleVerse(fallbackSlice, verse);
      const ratio = overlapRatio(verse.tokens, actual);
      const minMatchedWords = verse.tokens.length <= 3 ? Math.min(2, verse.tokens.length) : 3;
      const transcriptCoverage = hints.length / Math.max(1, actual.length);
      const alignedVerseSpan = hints.length
        ? hints[hints.length - 1].versePos - hints[0].versePos + 1
        : Number.POSITIVE_INFINITY;
      const alignedDensity = hints.length / Math.max(1, alignedVerseSpan);
      // Reject guesses based on one or two common Quranic words. AI recognition
      // must agree with several actual transcript tokens in sequence before it
      // can introduce a new canonical Ayah into the output.
      if (
        hints.length < minMatchedWords
        || transcriptCoverage < 0.55
        || alignedDensity < 0.30
        || ratio < 0.30
      ) continue;
      const start = fallbackSlice[0].start;
      const end = Math.max(start + 0.25, fallbackSlice[fallbackSlice.length - 1].end);
      const range = finalizeWordRange(verse, hints, false, false);
      result.push({
        id: `${surah}:${ayah}:${start.toFixed(2)}`, surah, ayah, start, end,
        arabic: verse.arabic, english: verse.english,
        confidence: Math.min(confidence, ratio >= 0.5 ? 0.99 : confidence), source: 'gemini-audio',
        verseWordStart: range.verseWordStart,
        verseWordEnd: range.verseWordEnd,
        wordTimings: range.wordTimings,
        recitedWords: fallbackSlice.map((w) => ({ text: w.text, start: w.start, end: w.end })),
        isAyahEnd: range.verseWordEnd >= verse.tokens.length - 1,
      });
    }
    return result.sort((a, b) => a.start - b.start);
  };

  const runWindow = async (
    windowAudioPath: string,
    scopeWords: TimedWord[],
    hedgeAfterMs?: number,
    audioOffsetSec = 0,
  ): Promise<QuranAyahSegment[]> => {
    const winDuration = scopeWords.length
      ? Math.max(0.5, scopeWords[scopeWords.length - 1].end - Math.max(0, audioOffsetSec || scopeWords[0].start))
      : 0;
    const transcriptLines = scopeWords.map((w) => {
      const relStart = Math.max(0, w.start - audioOffsetSec);
      const relEnd = Math.max(relStart, w.end - audioOffsetSec);
      return `[${w.index}] ${relStart.toFixed(2)}-${relEnd.toFixed(2)} ${w.text}`;
    }).join('\n');
    const prompt = `You are a specialist Quran recitation recognition system. Listen to the attached audio and identify every Quranic Ayah that is actually recited, in chronological order. The recitation is expected to use the standard Hafs narration represented by the supplied Quran database. Use the indexed, time-stamped Arabic transcript as an alignment aid, but listen carefully to the audio from the beginning so opening letters/Muqatta'at (such as قٓ, ص, ن, الم, يس) are never omitted.\n\nReturn ONLY valid JSON in this exact structure: {"segments":[{"surah":1,"ayah":1,"startWord":0,"endWord":6,"confidence":0.98}]}. Surah and Ayah are 1-based Quran numbers. startWord/endWord refer to the inclusive word indices in the transcript below, not the array position. Each output item must represent one verse, not a whole passage. Include partial verses when only a portion is recited. Do not guess from meaning, do not invent references, and omit anything you cannot identify with high confidence. Keep repeated recitations as separate timed entries. Confidence must be between 0 and 1.\n\nWINDOW SPAN: ${winDuration.toFixed(2)} seconds\nTIMED ARABIC TRANSCRIPT:\n${transcriptLines}`;

    let parts: any[] | null = null;
    const mimeType = windowAudioPath.toLowerCase().endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav';
    try {
      const audio = await fs.readFile(windowAudioPath);
      if (audio.byteLength > 19_000_000) {
        const uploaded = await ai.files.upload({ file: windowAudioPath, config: { mimeType } });
        parts = [{ fileData: { fileUri: uploaded.uri, mimeType: uploaded.mimeType || mimeType } }, { text: prompt }];
      } else {
        parts = [{ inlineData: { mimeType, data: audio.toString('base64') } }, { text: prompt }];
      }
    } catch {
      parts = null;
    }

    if (parts) {
      try {
        const routed = await callWithModelFallback(
          async (model, abortSignal) => {
            const response: any = await ai.models.generateContent({
              model,
              contents: [{ role: 'user', parts }],
              config: buildGenerateContentConfig(model, {
                responseMimeType: 'application/json',
                responseSchema: AYAH_MATCH_RESPONSE_SCHEMA,
                thinkingLevel: ThinkingLevel.LOW,
                abortSignal,
              }) as any,
            });
            const raw = String(response?.text || '').trim();
            if (!raw) throw new Error(`${model} returned empty audio match response.`);
            const parsed = parseJsonText(raw);
            if (!extractProposedMatchArray(parsed)) {
              throw new Error(`${model} returned malformed audio match JSON.`);
            }
            return parseProposedSegments(raw, scopeWords);
          },
          { models, taskType: 'audio', timeoutPerModelMs: 22_000, maxTotalTimeMs: 36_000, hedgeAfterMs, maxPasses: 1 },
        );
        return routed.value;
      } catch (audioError) {
        console.log('[Quran AI match] Audio window unavailable; using text-only fallback:', audioError instanceof Error ? audioError.message : String(audioError));
      }
    }

    // Text-only transcript identification backup (tiny payload, works on all free text models including Gemma)
    try {
      const textPrompt = `You are a specialist Quran recitation recognition system. Identify every Quranic Ayah in this chronological timed Arabic transcript (Hafs narration). Return ONLY valid JSON: {"segments":[{"surah":1,"ayah":1,"startWord":0,"endWord":6,"confidence":0.95}]}.\n\nWINDOW SPAN: ${winDuration.toFixed(2)} seconds\nTIMED ARABIC TRANSCRIPT:\n${transcriptLines}`;
      const textRouted = await callWithModelFallback(
        async (model, abortSignal) => {
          const response: any = await ai.models.generateContent({
            model,
            contents: !supportsStructuredJsonSchema(model)
              ? `${textPrompt}\n\nIMPORTANT: Return raw JSON only without markdown fences.`
              : [{ role: 'user', parts: [{ text: textPrompt }] }],
            config: buildGenerateContentConfig(model, {
              responseMimeType: 'application/json',
              responseSchema: AYAH_MATCH_RESPONSE_SCHEMA,
              thinkingLevel: ThinkingLevel.LOW,
              abortSignal,
            }) as any,
          });
          const raw = String(response?.text || '').trim();
          const parsed = parseJsonText(raw);
          if (!extractProposedMatchArray(parsed)) {
            throw new Error(`${model} returned invalid text-only match JSON.`);
          }
          return parseProposedSegments(raw, scopeWords);
        },
        { taskType: 'text', timeoutPerModelMs: 18_000, maxTotalTimeMs: 30_000, hedgeAfterMs: 0, maxPasses: 1 },
      );
      return textRouted.value;
    } catch {
      return [];
    }
  };

  const totalDuration = words.length ? words[words.length - 1].end : 0;
  if (words.length <= 130 && totalDuration <= 55) {
    return runWindow(audioPath, words);
  }

  // Long video (> 55s / > 130 words): split into overlapping ~105-word windows so audio & JSON stay fast and never overflow
  const windowWords = 105;
  const stepWords = 90;
  const windows: Array<{ startIdx: number; endIdx: number }> = [];
  for (let i = 0; i < words.length; i += stepWords) {
    const endIdx = Math.min(words.length, i + windowWords);
    windows.push({ startIdx: i, endIdx });
    if (endIdx >= words.length) break;
  }

  const allMatches: QuranAyahSegment[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(MAX_CONCURRENT_AI, windows.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= windows.length) break;
      const win = windows[idx];
      const scope = words.slice(win.startIdx, win.endIdx);
      if (!scope.length) continue;
      const winStartSec = Math.max(0, scope[0].start - 0.15);
      const winDurSec = Math.max(0.5, scope[scope.length - 1].end - winStartSec + 0.15);
      const slicePath = `${audioPath}.match-${idx}-${Date.now()}.mp3`;
      try {
        await run(
          'ffmpeg',
          ['-y', '-ss', winStartSec.toFixed(3), '-t', winDurSec.toFixed(3), '-i', audioPath, '-ac', '1', '-ar', '16000', '-b:a', '32k', slicePath],
          { timeoutMs: 30_000 },
        ).catch(() => {});
        const hasSlice = await fs.access(slicePath).then(() => true).catch(() => false);
        const audioForWindow = hasSlice ? slicePath : audioPath;
        const found = await runWindow(audioForWindow, scope, 0, hasSlice ? winStartSec : 0);
        allMatches.push(...found);
      } finally {
        await fs.unlink(slicePath).catch(() => {});
      }
    }
  });
  await Promise.all(workers);

  allMatches.sort((a, b) => a.start - b.start);
  const deduped: QuranAyahSegment[] = [];
  for (const item of allMatches) {
    const existing = deduped.find(
      (x) => x.surah === item.surah && x.ayah === item.ayah && Math.abs(x.start - item.start) < 4,
    );
    if (existing) {
      if (item.confidence > existing.confidence || (item.wordTimings?.length || 0) > (existing.wordTimings?.length || 0)) {
        existing.confidence = Math.max(existing.confidence, item.confidence);
        existing.start = Math.min(existing.start, item.start);
        existing.end = Math.max(existing.end, item.end);
      }
    } else {
      deduped.push(item);
    }
  }
  return deduped;
}

export function mergeAyahMatches(local: QuranAyahSegment[], ai: QuranAyahSegment[], duration: number): QuranAyahSegment[] {
  const result: QuranAyahSegment[] = local.map((item) => ({
    ...item,
    wordTimings: item.wordTimings ? [...item.wordTimings] : undefined,
    recitedWords: item.recitedWords ? [...item.recitedWords] : undefined,
  }));
  for (const candidate of ai) {
    const localMatch = result.find((x) => x.surah === candidate.surah && x.ayah === candidate.ayah && Math.abs(x.start - candidate.start) < 4);
    if (localMatch) {
      // Keep transcript-derived timing, but let the independent audio model reinforce confidence
      // and pull back start if AI captured an opening word split by STT.
      localMatch.confidence = Math.max(localMatch.confidence, candidate.confidence);
      if (candidate.start < localMatch.start && candidate.start >= 0 && (localMatch.verseWordStart ?? 0) > (candidate.verseWordStart ?? 0)) {
        localMatch.start = candidate.start;
        if (candidate.wordTimings?.length) {
          const existingPos = new Set((localMatch.wordTimings || []).map((h) => h.versePos));
          localMatch.wordTimings = [
            ...candidate.wordTimings.filter((h) => !existingPos.has(h.versePos)),
            ...(localMatch.wordTimings || []),
          ].sort((a, b) => a.versePos - b.versePos || a.start - b.start);
          if (localMatch.wordTimings.length) {
            localMatch.verseWordStart = localMatch.wordTimings[0].versePos;
          }
        } else if (typeof candidate.verseWordStart === 'number') {
          localMatch.verseWordStart = candidate.verseWordStart;
        }
        if (candidate.recitedWords?.length) {
          const existingStarts = new Set((localMatch.recitedWords || []).map((w) => `${w.start}:${w.text}`));
          localMatch.recitedWords = [
            ...candidate.recitedWords.filter((w) => !existingStarts.has(`${w.start}:${w.text}`)),
            ...(localMatch.recitedWords || []),
          ].sort((a, b) => a.start - b.start);
        }
      }
      if ((!localMatch.wordTimings || !localMatch.wordTimings.length) && candidate.wordTimings?.length) {
        localMatch.wordTimings = [...candidate.wordTimings];
        localMatch.verseWordStart = candidate.verseWordStart;
        localMatch.verseWordEnd = candidate.verseWordEnd;
        localMatch.isAyahEnd = candidate.isAyahEnd;
      }
      continue;
    }
    const overlap = result.find((x) => candidate.start < x.end && candidate.end > x.start);
    if (!overlap && candidate.confidence >= 0.72) result.push({ ...candidate });
  }
  result.sort((a, b) => a.start - b.start);
  const deduped: QuranAyahSegment[] = [];
  for (const item of result) {
    const last = deduped[deduped.length - 1];
    if (last && last.surah === item.surah && last.ayah === item.ayah && item.start - last.end < 3) {
      last.end = Math.max(last.end, item.end);
      last.confidence = Math.max(last.confidence, item.confidence);
      if (item.wordTimings?.length) {
        const mergedMap = new Map<number, WordTimingHint>();
        for (const h of [...(last.wordTimings || []), ...item.wordTimings]) {
          if (!mergedMap.has(h.versePos)) mergedMap.set(h.versePos, h);
        }
        last.wordTimings = [...mergedMap.values()].sort((a, b) => a.versePos - b.versePos || a.start - b.start);
      }
      if (item.recitedWords?.length) {
        last.recitedWords = [...(last.recitedWords || []), ...item.recitedWords].sort((a, b) => a.start - b.start);
      }
      if (typeof item.verseWordStart === 'number') {
        last.verseWordStart = typeof last.verseWordStart === 'number' ? Math.min(last.verseWordStart, item.verseWordStart) : item.verseWordStart;
      }
      if (typeof item.verseWordEnd === 'number') {
        last.verseWordEnd = typeof last.verseWordEnd === 'number' ? Math.max(last.verseWordEnd, item.verseWordEnd) : item.verseWordEnd;
      }
      last.isAyahEnd = Boolean(last.isAyahEnd || item.isAyahEnd);
    } else deduped.push({ ...item });
  }
  return deduped.map((item, i) => {
    const next = deduped[i + 1];
    // Preserve true pauses between Ayahs and phrases; clamp only if overlapping the next item's start.
    const resolvedEnd = next && next.start > item.start && item.end > next.start
      ? Math.max(item.start + 0.08, next.start)
      : item.end;
    return { ...item, end: Math.min(duration, Math.max(item.start + 0.08, resolvedEnd)) };
  });
}

export function recoverOpeningAndSpeechContinuity(
  segments: QuranAyahSegment[],
  words: TimedWord[],
  _speechIntervals: Array<{ start: number; end: number }>,
  index: QuranIndex,
): QuranAyahSegment[] {
  if (!segments.length) return [];
  const out: QuranAyahSegment[] = segments.map((s) => ({
    ...s,
    wordTimings: s.wordTimings ? [...s.wordTimings] : undefined,
    recitedWords: s.recitedWords ? [...s.recitedWords] : undefined,
  })).sort((a, b) => a.start - b.start);

  // Independently check EVERY segment (opening and closing) for dropped canonical words
  // that are actually present in adjacent transcript words, without ever inventing missing Ayahs.
  for (let i = 0; i < out.length; i++) {
    const seg = out[i];
    const verse = index.byRef.get(`${seg.surah}:${seg.ayah}`);
    if (!verse) continue;

    const prevEndBound = i > 0 ? out[i - 1].end : 0;
    const nextStartBound = i < out.length - 1 ? out[i + 1].start : Number.POSITIVE_INFINITY;
    const prevSame = Boolean(i > 0 && out[i - 1].surah === seg.surah && out[i - 1].ayah === seg.ayah);
    const nextSame = Boolean(i < out.length - 1 && out[i + 1].surah === seg.surah && out[i + 1].ayah === seg.ayah);

    const needsOpeningCheck = (seg.verseWordStart ?? 0) > 0 || !seg.wordTimings?.some((h) => h.versePos === (seg.verseWordStart ?? 0));
    const needsClosingCheck = (seg.verseWordEnd ?? verse.tokens.length - 1) < verse.tokens.length - 1
      || !seg.wordTimings?.some((h) => h.versePos === (seg.verseWordEnd ?? verse.tokens.length - 1));

    if (!needsOpeningCheck && !needsClosingCheck) continue;

    const candidateWords = words.filter(
      (w) => w.start >= Math.max(0, prevEndBound - 0.08) && w.end <= nextStartBound + 0.08,
    );
    if (!candidateWords.length) continue;

    const dense = alignWordsToSingleVerse(candidateWords, verse);
    if (dense.length > (seg.wordTimings?.length ?? 0)) {
      const range = finalizeWordRange(verse, dense, prevSame, nextSame);
      if (range.wordTimings.length) {
        const matchedWords = candidateWords.filter((w) =>
          range.wordTimings.some((h) => Math.abs(h.start - w.start) < 0.005 && Math.abs(h.end - w.end) < 0.005),
        );
        seg.wordTimings = range.wordTimings;
        seg.verseWordStart = range.verseWordStart;
        seg.verseWordEnd = range.verseWordEnd;
        seg.isAyahEnd = range.verseWordEnd >= verse.tokens.length - 1;
        seg.start = Math.min(seg.start, range.wordTimings[0].start);
        seg.end = Math.min(nextStartBound, Math.max(seg.end, range.wordTimings[range.wordTimings.length - 1].end));
        if (matchedWords.length) {
          seg.recitedWords = matchedWords.map((w) => ({ text: w.text, start: w.start, end: w.end }));
        }
        seg.arabic = verse.arabic;
        seg.english = verse.english;
      }
    }
  }

  // Never invent a sequential Ayah because a speech interval exists between two
  // recognized verses. A missing Ayah is inserted only when grounded in its own words.
  return out;
}

function getVerseDisplayTokens(arabic: string): string[] {
  return arabic
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((tok) => normalizeArabicToken(tok).length > 0);
}

/**
 * Stage 3 forced alignment: aligns verified canonical Arabic words of every matched Ayah
 * independently against the actual PCM waveform using the phonetic Viterbi forced aligner.
 * Replaces AI-guessed / proportional word timings with waveform-grounded start/end timestamps.
 */
export function alignMatchedAyahSegmentsToAudio(
  segments: QuranAyahSegment[],
  index: QuranIndex,
  pcmSamples: Int16Array,
  sampleRate: number,
  speechIntervals: Array<{ start: number; end: number }> = [],
): QuranAyahSegment[] {
  if (!segments.length || pcmSamples.length < Math.max(800, sampleRate * 0.25)) {
    return segments;
  }

  const totalSec = pcmSamples.length / Math.max(8000, sampleRate);
  const globalFrames = extractAcousticFramesFromPcm(pcmSamples, sampleRate);
  const rmsSorted = globalFrames.frames.map((f) => f.rmsDb).sort((a, b) => a - b);
  const speechMedianRmsDb = rmsSorted.length
    ? rmsSorted[Math.min(rmsSorted.length - 1, Math.floor(rmsSorted.length * 0.72))]
    : -20;
  const noiseBaseline: AcousticNoiseBaseline = {
    noiseRmsDb: globalFrames.noiseRmsDb,
    noiseVoiceDb: globalFrames.noiseVoiceDb,
    noiseFricDb: globalFrames.noiseFricDb,
    speechMedianDb: globalFrames.speechMedianDb,
    speechMedianRmsDb,
  };
  const activeIvs = [...speechIntervals]
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start);

  const vadSilences: Array<{ start: number; end: number; mid: number }> = [];
  for (let i = 0; i < activeIvs.length - 1; i++) {
    const gapStart = activeIvs[i].end;
    const gapEnd = activeIvs[i + 1].start;
    if (gapEnd - gapStart >= 0.16) {
      vadSilences.push({ start: gapStart, end: gapEnd, mid: (gapStart + gapEnd) * 0.5 });
    }
  }

  const sorted = [...segments]
    .map((s) => ({
      ...s,
      wordTimings: s.wordTimings ? [...s.wordTimings] : undefined,
      recitedWords: s.recitedWords ? [...s.recitedWords] : undefined,
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  interface PreparedSeg {
    segIndex: number;
    seg: QuranAyahSegment;
    verse: QuranVerse;
    displayTokens: string[];
    totalWords: number;
    vStart: number;
    vEnd: number;
    expandedOpening: boolean;
    origStart: number;
    origEnd: number;
  }

  const prepared: PreparedSeg[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const seg = sorted[i];
    const verse = index.byRef.get(`${seg.surah}:${seg.ayah}`);
    if (!verse) continue;
    const displayTokens = getVerseDisplayTokens(verse.arabic);
    const totalWords = displayTokens.length;
    if (!totalWords) continue;

    const prevEnd = i > 0 ? sorted[i - 1].end : 0;
    const nextOrigStart = i < sorted.length - 1 ? sorted[i + 1].start : totalSec;
    let vStart = Math.max(0, Math.min(totalWords - 1, seg.verseWordStart ?? 0));
    let vEnd = Math.max(vStart, Math.min(totalWords - 1, seg.verseWordEnd ?? totalWords - 1));
    const prevSame = Boolean(i > 0 && sorted[i - 1].surah === seg.surah && sorted[i - 1].ayah === seg.ayah);
    const nextSame = Boolean(i < sorted.length - 1 && sorted[i + 1].surah === seg.surah && sorted[i + 1].ayah === seg.ayah);

    let expandedOpening = false;
    if (!prevSame && vStart === 1) {
      const hasLeadingGap = seg.start - prevEnd >= 0.20;
      const firstHintEnd = seg.wordTimings?.[0]?.end ?? seg.end;
      const openingCrossesTwoIntervals = vadSilences.some(
        (sil) => sil.end - sil.start >= 0.20
          && sil.start >= prevEnd - 0.05
          && sil.start <= firstHintEnd + 0.35
          && seg.end > sil.end + 0.25,
      ) && (vEnd - vStart + 1) <= 3;
      if (hasLeadingGap || openingCrossesTwoIntervals) {
        vStart = 0;
        expandedOpening = true;
      }
    }
    if (!nextSame && vEnd === totalWords - 2 && nextOrigStart - seg.end >= 0.25) {
      vEnd = totalWords - 1;
    }

    prepared.push({
      segIndex: i,
      seg,
      verse,
      displayTokens,
      totalWords,
      vStart,
      vEnd,
      expandedOpening,
      origStart: seg.start,
      origEnd: seg.end,
    });
  }

  if (!prepared.length) return sorted;

  const findCleanCutMidpoint = (left: PreparedSeg, right: PreparedSeg): number | null => {
    // Same-verse partial continuations or expanded boundaries stay strictly separate only at genuine pauses
    const lo = Math.min(left.origEnd, right.origStart);
    const hi = Math.max(left.origEnd, right.origStart);
    const mid = (left.origEnd + right.origStart) * 0.5;
    const touchesSameSpeechInterval = activeIvs.some(
      (iv) => lo > iv.start + 0.14 && hi < iv.end - 0.14,
    );
    if (touchesSameSpeechInterval) {
      return null;
    }

    // Prefer an enclosing or nearby VAD silence midpoint so slight STT edge jitter never clips into a seam
    let bestSil: { mid: number; dist: number } | null = null;
    for (const sil of vadSilences) {
      if (sil.start <= hi + 0.16 && sil.end >= lo - 0.16 && left.origEnd <= sil.end + 0.16 && right.origStart >= sil.start - 0.16) {
        const dist = Math.abs(mid - sil.mid);
        if (!bestSil || dist < bestSil.dist) {
          bestSil = { mid: sil.mid, dist };
        }
      }
    }
    if (bestSil) return bestSil.mid;

    if (!activeIvs.length && right.origStart - left.origEnd >= 0.20) {
      return mid;
    }
    if (right.origStart - left.origEnd >= 0.45) {
      return mid;
    }
    return null;
  };

  interface MacroGroup {
    items: PreparedSeg[];
    leftBoundaryCut: number | null;
    rightBoundaryCut: number | null;
    internalSeamTimes: number[];
  }

  const macroGroups: MacroGroup[] = [];
  let curItems: PreparedSeg[] = [prepared[0]];
  let curLeftCut: number | null = null;
  let curSeamTimes: number[] = [];

  for (let i = 0; i < prepared.length - 1; i++) {
    const left = prepared[i];
    const right = prepared[i + 1];
    const curWordCount = curItems.reduce((sum, it) => sum + (it.vEnd - it.vStart + 1), 0);
    const curSpanSec = left.origEnd - curItems[0].origStart;
    const cleanCut = findCleanCutMidpoint(left, right);

    // Force-split only if group grows large (>55 words or >45s) and has at least a non-overlapping boundary
    const largeGroupFallbackCut =
      (curWordCount >= 55 || curSpanSec >= 45) && cleanCut === null && right.origStart >= left.origEnd - 0.05
        ? (left.origEnd + right.origStart) * 0.5
        : null;
    const cut = cleanCut ?? largeGroupFallbackCut;

    if (cut !== null) {
      macroGroups.push({
        items: curItems,
        leftBoundaryCut: curLeftCut,
        rightBoundaryCut: cut,
        internalSeamTimes: curSeamTimes,
      });
      curItems = [right];
      curLeftCut = cut;
      curSeamTimes = [];
    } else {
      curItems.push(right);
      curSeamTimes.push((left.origEnd + right.origStart) * 0.5);
    }
  }
  macroGroups.push({
    items: curItems,
    leftBoundaryCut: curLeftCut,
    rightBoundaryCut: null,
    internalSeamTimes: curSeamTimes,
  });

  const hintCrossesVadSilence = (hStart: number, hEnd: number): boolean =>
    vadSilences.some((sil) => sil.end - sil.start >= 0.22 && hStart < sil.start - 0.08 && hEnd > sil.end + 0.08);
  const hintInsideVadSilence = (hStart: number, hEnd: number): boolean =>
    vadSilences.some((sil) => sil.end - sil.start >= 0.20 && hStart >= sil.start - 0.04 && hEnd <= sil.end + 0.04);

  for (const group of macroGroups) {
    const firstItem = group.items[0];
    const lastItem = group.items[group.items.length - 1];

    let winStart = group.leftBoundaryCut !== null
      ? group.leftBoundaryCut
      : Math.max(0, firstItem.origStart - 0.65);
    if (group.leftBoundaryCut === null) {
      for (const iv of activeIvs) {
        if (iv.start <= firstItem.origStart + 0.10 && iv.end >= firstItem.origStart && firstItem.origStart - iv.start <= 1.2) {
          winStart = Math.min(winStart, Math.max(0, iv.start - 0.05));
        }
      }
      if (firstItem.expandedOpening) {
        for (const iv of activeIvs) {
          if (iv.end >= firstItem.origStart - 0.05 && iv.start <= firstItem.origStart + 0.15) {
            winStart = Math.min(winStart, Math.max(0, iv.start - 0.06));
          }
        }
        winStart = Math.max(0, Math.min(winStart, firstItem.origStart - 0.35));
      }
    }

    let winEnd = group.rightBoundaryCut !== null
      ? group.rightBoundaryCut
      : Math.min(totalSec, lastItem.origEnd + 0.65);
    if (group.rightBoundaryCut === null) {
      for (const iv of activeIvs) {
        if (iv.start <= lastItem.origEnd && iv.end >= lastItem.origEnd - 0.10 && iv.end - lastItem.origEnd <= 2.4) {
          winEnd = Math.min(totalSec, Math.max(winEnd, iv.end + 0.06));
        }
      }
    }

    winStart = Math.max(0, Math.min(totalSec - 0.15, winStart));
    winEnd = Math.min(totalSec, Math.max(winStart + 0.25, winEnd));

    const alignWords: Array<{
      text: string;
      isPhraseFinal: boolean;
      hintStart?: number;
      hintEnd?: number;
      itemIdx: number;
      versePos: number;
    }> = [];

    for (let itemIdx = 0; itemIdx < group.items.length; itemIdx++) {
      const item = group.items[itemIdx];
      const hintByPos = new Map<number, WordTimingHint>();
      for (const h of item.seg.wordTimings || []) {
        if (!hintByPos.has(h.versePos)) hintByPos.set(h.versePos, h);
      }

      for (let vp = item.vStart; vp <= item.vEnd; vp++) {
        const rawHint = hintByPos.get(vp);
        let hintStart: number | undefined;
        let hintEnd: number | undefined;

        if (rawHint && (!item.expandedOpening || vp > item.vStart) && Number.isFinite(rawHint.start) && Number.isFinite(rawHint.end)) {
          const nearBlurredSeam = group.internalSeamTimes.some(
            (st) => rawHint.start <= st + 1.4 && rawHint.end >= st - 1.4,
          );
          if (
            !nearBlurredSeam
            && !hintCrossesVadSilence(rawHint.start, rawHint.end)
            && !hintInsideVadSilence(rawHint.start, rawHint.end)
          ) {
            hintStart = rawHint.start;
            hintEnd = rawHint.end;
          }
        }

        alignWords.push({
          text: item.displayTokens[vp],
          isPhraseFinal: vp === item.totalWords - 1,
          hintStart,
          hintEnd,
          itemIdx,
          versePos: vp,
        });
      }
    }

    if (!alignWords.length) continue;

    const aligned = forceAlignWordsToPcm(
      pcmSamples,
      sampleRate,
      alignWords.map((w) => ({
        text: w.text,
        isPhraseFinal: w.isPhraseFinal,
        hintStart: w.hintStart,
        hintEnd: w.hintEnd,
      })),
      winStart,
      winEnd,
      noiseBaseline,
      activeIvs.length ? { speechIntervals: activeIvs } : undefined,
    );

    if (!aligned.words.length || aligned.words.length !== alignWords.length) {
      continue;
    }

    let cursor = 0;
    for (const item of group.items) {
      const count = item.vEnd - item.vStart + 1;
      const itemWords = aligned.words.slice(cursor, cursor + count);
      cursor += count;
      if (itemWords.length !== count) continue;

      const goodWords = itemWords.filter((w) => !w.lowConfidence && w.acousticSnrDb >= 2.0).length;
      if (goodWords < Math.ceil(itemWords.length * 0.55) && item.seg.audioRecoveredFromSpeechInterval) {
        item.seg.alignmentProvider = `${aligned.provider}-rejected-low-snr`;
        item.seg.alignmentConfidence = aligned.overallConfidence;
        continue;
      }

      const avgItemConf = itemWords.reduce((sum, w) => sum + w.confidence, 0) / itemWords.length;
      const itemUncertain = itemWords
        .filter((w) => w.lowConfidence)
        .map((_w, idx) => item.vStart + idx);

      item.seg.verseWordStart = item.vStart;
      item.seg.verseWordEnd = item.vEnd;
      item.seg.isAyahEnd = item.vEnd >= item.totalWords - 1;
      item.seg.wordTimings = itemWords.map((w, idx) => ({
        versePos: item.vStart + idx,
        start: w.start,
        end: w.end,
        confidence: w.confidence,
        acousticSnrDb: w.acousticSnrDb,
        voicedRatio: w.voicedRatio,
        lowConfidence: w.lowConfidence,
      }));
      item.seg.start = itemWords[0].start;
      item.seg.end = itemWords[itemWords.length - 1].end;
      item.seg.alignmentProvider = aligned.provider;
      item.seg.alignmentConfidence = Number(avgItemConf.toFixed(3));
      item.seg.uncertainWordIndices = itemUncertain.length ? itemUncertain : undefined;
      item.seg.confidence = Math.max(item.seg.confidence, Number(avgItemConf.toFixed(3)));
    }
  }

  return sorted;
}

export interface LocalCoverageAssessment {
  speechCoverageRatio: number;
  maxUncoveredSpeechSec: number;
  avgConfidence: number;
  uncoveredIntervals: Array<{ start: number; end: number }>;
  uncoveredWords: TimedWord[];
  needsAiMatching: boolean;
  needsFullAiFallback: boolean;
}

/**
 * Evaluates whether deterministic transcript matching + speech continuity recovery already covered
 * the recitation cleanly, or whether Gemini AI matching should inspect uncovered gaps / the full audio.
 */
export function assessLocalAyahCoverage(
  segments: QuranAyahSegment[],
  words: TimedWord[],
  speechIntervals: Array<{ start: number; end: number }>,
): LocalCoverageAssessment {
  const usableSpeech = (speechIntervals || [])
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end - iv.start >= 0.20)
    .sort((a, b) => a.start - b.start);

  const totalSpeechSec = usableSpeech.reduce((acc, iv) => acc + (iv.end - iv.start), 0);
  if (!segments.length) {
    return {
      speechCoverageRatio: 0,
      maxUncoveredSpeechSec: totalSpeechSec,
      avgConfidence: 0,
      uncoveredIntervals: usableSpeech,
      uncoveredWords: words,
      needsAiMatching: true,
      needsFullAiFallback: true,
    };
  }

  const coveredSpans = segments
    .map((s) => ({ start: Math.max(0, s.start - 0.12), end: s.end + 0.15 }))
    .sort((a, b) => a.start - b.start);

  const mergedCovered: Array<{ start: number; end: number }> = [];
  for (const span of coveredSpans) {
    const prev = mergedCovered[mergedCovered.length - 1];
    if (prev && span.start <= prev.end + 0.05) {
      prev.end = Math.max(prev.end, span.end);
    } else {
      mergedCovered.push({ ...span });
    }
  }

  const uncoveredIntervals: Array<{ start: number; end: number }> = [];
  let coveredSpeechSec = 0;

  for (const iv of usableSpeech) {
    let cursor = iv.start;
    for (const cov of mergedCovered) {
      if (cov.end <= cursor) continue;
      if (cov.start >= iv.end) break;
      if (cov.start > cursor + 0.25) {
        uncoveredIntervals.push({ start: Number(cursor.toFixed(3)), end: Number(cov.start.toFixed(3)) });
      }
      const overlapStart = Math.max(cursor, cov.start);
      const overlapEnd = Math.min(iv.end, cov.end);
      if (overlapEnd > overlapStart) coveredSpeechSec += overlapEnd - overlapStart;
      cursor = Math.max(cursor, cov.end);
    }
    if (iv.end > cursor + 0.25) {
      uncoveredIntervals.push({ start: Number(cursor.toFixed(3)), end: Number(iv.end.toFixed(3)) });
    }
  }

  const significantGaps = uncoveredIntervals.filter((g) => g.end - g.start >= 1.2);
  const maxUncoveredSpeechSec = significantGaps.reduce((mx, g) => Math.max(mx, g.end - g.start), 0);
  const speechCoverageRatio = totalSpeechSec > 0 ? Math.min(1, coveredSpeechSec / totalSpeechSec) : 1;
  const avgConfidence = segments.reduce((acc, s) => acc + s.confidence, 0) / segments.length;

  const uncoveredWords = words.filter((w) =>
    significantGaps.some((g) => w.end >= g.start - 0.15 && w.start <= g.end + 0.15),
  );

  const needsFullAiFallback = speechCoverageRatio < 0.88 || avgConfidence < 0.82;
  const needsAiMatching = needsFullAiFallback || maxUncoveredSpeechSec >= 2.2;

  return {
    speechCoverageRatio: Number(speechCoverageRatio.toFixed(3)),
    maxUncoveredSpeechSec: Number(maxUncoveredSpeechSec.toFixed(3)),
    avgConfidence: Number(avgConfidence.toFixed(3)),
    uncoveredIntervals: significantGaps,
    uncoveredWords,
    needsAiMatching,
    needsFullAiFallback,
  };
}

/**
 * Matches verified plain Arabic recitation text (when exact word-level timestamps could not be recovered)
 * against the canonical Hafs Quran database. Produces ONE safe whole-Ayah segment spanning [start, end]
 * without fabricating word-level timestamps or guessing splits across multiple unaligned Ayahs.
 */
export function matchPlainArabicTextToAyahs(
  text: string,
  start: number,
  end: number,
  index: QuranIndex,
): QuranAyahSegment[] {
  const tokens = tokenizeArabic(text);
  if (!tokens.length || !(end > start)) return [];

  // Exact single-token canonical Ayah support (e.g., Muqatta'at / single-word opening Ayah)
  if (tokens.length === 1) {
    const exactSingle = index.verses.find(
      (v) => v.tokens.length === 1 && arabicTokenMatchCost(tokens[0], v.tokens[0]).matched,
    );
    if (!exactSingle) return [];
    return [{
      id: `${exactSingle.surah}:${exactSingle.ayah}:${start.toFixed(2)}:plain-fallback`,
      surah: exactSingle.surah,
      ayah: exactSingle.ayah,
      start: Math.max(0, Number(start.toFixed(3))),
      end: Math.max(start + 0.25, Number(end.toFixed(3))),
      arabic: exactSingle.arabic,
      english: exactSingle.english,
      confidence: 0.9,
      source: 'gemini-audio',
      verseWordStart: 0,
      verseWordEnd: 0,
      isAyahEnd: true,
      audioRecoveredFromSpeechInterval: true,
    }];
  }

  const query = tokens.map((token, sourceIndex) => ({ token, sourceIndex }));
  const uniquePairs = new Map<string, { transcriptIndex: number; quranIndex: number; verseKey: string }>();
  const chunkSize = 24;
  const step = 12;

  for (let offset = 0; offset < query.length; offset += step) {
    const chunk = query.slice(offset, Math.min(query.length, offset + chunkSize));
    if (chunk.length < 2) continue;
    const gram = chunk.length >= 6 ? 3 : 2;
    const votes = new Map<number, number>();
    for (let i = 0; i <= chunk.length - gram; i++) {
      const key = chunk.slice(i, i + gram).map((x) => x.token).join(' ');
      const positions = index.ngrams.get(key);
      if (!positions || positions.length > 50) continue;
      for (const pos of positions) {
        const cand = pos - i;
        votes.set(cand, (votes.get(cand) || 0) + 1);
      }
    }
    const candidates = [...votes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
    const minimumExact = chunk.length <= 4 ? 2 : Math.max(2, Math.floor(chunk.length * 0.4));
    let best: { aligned: ReturnType<typeof alignChunk>; votes: number } | undefined;
    for (const [candidateOffset, voteCount] of candidates) {
      if (voteCount < 1) continue;
      const aligned = alignChunk(chunk, index, candidateOffset);
      if (aligned.exact < minimumExact || aligned.cost > 1.05) continue;
      if (
        !best
        || aligned.exact > best.aligned.exact
        || (aligned.exact === best.aligned.exact && aligned.cost < best.aligned.cost - 0.001)
      ) {
        best = { aligned, votes: voteCount };
      }
    }
    if (best) {
      for (const pair of best.aligned.pairs) {
        uniquePairs.set(`${pair.transcriptIndex}:${pair.quranIndex}`, pair);
      }
    }
    if (offset + chunkSize >= query.length) break;
  }

  if (!uniquePairs.size) return [];

  // Aggregate matched corpus tokens by verseKey
  const byVerse = new Map<string, { verse: QuranVerse; qPositions: Set<number>; queryIndices: Set<number> }>();
  for (const pair of uniquePairs.values()) {
    const verse = index.byRef.get(pair.verseKey);
    if (!verse) continue;
    let entry = byVerse.get(pair.verseKey);
    if (!entry) {
      entry = { verse, qPositions: new Set(), queryIndices: new Set() };
      byVerse.set(pair.verseKey, entry);
    }
    const pos = index.flat[pair.quranIndex]?.versePosition ?? 0;
    entry.qPositions.add(pos);
    entry.queryIndices.add(pair.transcriptIndex);
  }

  // Only permit whole-Ayah single-caption fallback if there is ONE clear dominant canonical Ayah
  // (never split unaligned multiple Ayahs across one speech span proportionally).
  const ranked = [...byVerse.values()].sort((a, b) => b.qPositions.size - a.qPositions.size);
  const top = ranked[0];
  if (!top) return [];

  const totalMatchedQueryTokens = new Set([...uniquePairs.values()].map((p) => p.transcriptIndex)).size;
  const dominance = top.queryIndices.size / Math.max(1, totalMatchedQueryTokens);
  const verseCoverage = top.qPositions.size / Math.max(1, top.verse.tokens.length);
  const queryCoverage = top.queryIndices.size / Math.max(1, tokens.length);
  const minRequiredTokens = top.verse.tokens.length <= 2 ? top.verse.tokens.length : Math.min(3, top.verse.tokens.length);

  if (
    top.qPositions.size < minRequiredTokens
    || dominance < 0.72
    || Math.max(verseCoverage, queryCoverage) < 0.65
  ) {
    return [];
  }

  return [{
    id: `${top.verse.surah}:${top.verse.ayah}:${start.toFixed(2)}:plain-fallback`,
    surah: top.verse.surah,
    ayah: top.verse.ayah,
    start: Math.max(0, Number(start.toFixed(3))),
    end: Math.max(start + 0.25, Number(end.toFixed(3))),
    arabic: top.verse.arabic,
    english: top.verse.english,
    confidence: Number(Math.min(0.95, 0.68 + verseCoverage * 0.27).toFixed(3)),
    source: 'gemini-audio',
    verseWordStart: 0,
    verseWordEnd: Math.max(0, top.verse.tokens.length - 1),
    isAyahEnd: true,
    audioRecoveredFromSpeechInterval: true,
  }];
}

export function canMatchCanonicalQuranAyah(text: string, index: QuranIndex): boolean {
  return matchPlainArabicTextToAyahs(text, 0, 1, index).length > 0;
}

export function toArabicIndic(value: number): string {
  return String(value).replace(/[0-9]/g, (d) => String.fromCharCode(0x0660 + Number(d)));
}
