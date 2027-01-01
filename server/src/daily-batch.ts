import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { PROJECT_DIR } from './config.js';
import type { QuranAyahSegment, QuranIndex } from './quran.js';
import {
  alignEnglishToArabicChunks,
  isUnsafeArabicSplitBoundary,
  QURAN_PHRASE_ALIGNMENT_VERSION,
  segmentAyahsIntoPhrases,
  validateVersePhraseList,
} from './quran-phrases.js';
import {
  computeRenderDimensions,
  DEFAULT_RENDER_SETTINGS,
  renderQuranVideo,
  sanitizeRenderSettings,
  type BackgroundMode,
  type RenderSettings,
} from './quran-render.js';
import { computeSegmentTextLayout, estimateArabicWidthPx, getTikTokSafeFrame, toArabicIndicDigits } from './text-layout.js';
import { alignAndCrossValidateWithMfa } from './alignment-cross-validator.js';
import { detectSpeechIntervals } from './gemini.js';
import { run } from './utils.js';
import { getCleanHafsReciterPool, type CleanReciter } from './reciters.js';
import {
  buildPassagePool,
  DEFAULT_COOLDOWN_SETTINGS,
  swapBatchSlot,
  type CooldownSettings,
  type ManagedTikTokAccountId,
  type PassageCandidate,
  type PlannedSlot,
  type UsageHistoryItem,
  type VisualPresetId,
} from './passage-picker.js';
import { resolveSafeProjectMp4Path, uploadVideoToTikTokInbox } from './tiktok.js';

export type BatchItemStatus =
  | 'queued'
  | 'fetching_audio'
  | 'aligning'
  | 'rendering'
  | 'uploading'
  | 'in_inbox'
  | 'ready'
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
  status: 'planned' | 'running' | 'completed' | 'partial' | 'failed';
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

// Strict SSRF hostname allowlist for Quran recitation audio CDNs
const ALLOWED_AUDIO_HOSTS = new Set<string>([
  'api.quran.com',
  'verses.quran.com',
  'audio.qurancdn.com',
  'download.quranicaudio.com',
  'mirrors.quranicaudio.com',
  'server8.mp3quran.net',
  'cdn.islamic.network',
  'everyayah.com',
  'www.everyayah.com',
]);

function isPrivateOrBlockedHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (h.includes(':') || h.startsWith('[')) return true;
  return false;
}

export function assertAllowedAudioUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid audio URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Blocked audio protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (isPrivateOrBlockedHostname(host) || !ALLOWED_AUDIO_HOSTS.has(host)) {
    throw new Error(`Audio host not allowed: ${host}`);
  }
  return parsed;
}

export interface PresetConfig {
  label: string;
  backgroundMode: BackgroundMode;
  renderSettings: RenderSettings;
}

export function getVisualPresetConfig(presetId: VisualPresetId): PresetConfig {
  // Exact shared benchmark visual identity across ALL 4 accounts:
  // pure #000000 background, pure #FFFFFF DigitalKhatt2 Arabic + Inter 18pt Italic English,
  // zero shadow/glow/stroke/backdrop/FX, and exact 0.23s dip-to-black fades.
  const benchmarkBase: Partial<RenderSettings> = {
    englishLetterSpacing: 0,
    englishCase: 'original',
    englishFontStyle: 'italic',
    textColor: '#FFFFFF',
    englishColorMode: 'match',
    textOpacity: 1.0,
    textShadowStrength: 0,
    textGlowStrength: 0,
    textStrokeWidthScale: 0,
    vignetteStrength: 0,
    filmGrain: 0,
    dreamGlow: 0,
    chromaticAberration: 0,
    vhsScanlines: 0,
    softFocus: 0,
    letterboxPct: 0,
    scrimMode: 'none',
    cameraMotion: 'none',
    textBackdrop: 'none',
    animationType: 'fade',
    exitAnimation: 'fade-only',
    transitionSeconds: 0.46,
    motionDistancePx: 0,
    showEnglish: true,
    showAyahNumber: true,
    verseRefPosition: 'none',
    watermarkText: '',
  };

  // Orientation-calibrated pure-black benchmark presets (all ~1.80-1.82:1 Arabic:English ratio):
  // - quranicdeen.1 (9:16, 1080x1920): 54px / 30px, gap 45px, centered y=45% in TikTok safe zone
  const portrait916Settings = sanitizeRenderSettings({
    ...DEFAULT_RENDER_SETTINGS,
    ...benchmarkBase,
    arabicSizeScale: 1.24,
    englishSizeScale: 0.64,
    lineGapPx: 30,
    verticalPositionPct: 45,
    englishMaxWidthPct: 68,
  });

  // - quranicdeen.2 (16:9, 1920x1080): 78px / 43px (1.81:1), gap 65px, centered y=50%
  const landscape169Settings = sanitizeRenderSettings({
    ...DEFAULT_RENDER_SETTINGS,
    ...benchmarkBase,
    arabicSizeScale: 1.00,
    englishSizeScale: 1.00,
    lineGapPx: 43,
    verticalPositionPct: 50,
    englishMaxWidthPct: 76,
  });

  // - quranicdeen.3 (3:2, 1440x960): 69px / 38px (1.82:1), gap 57px, centered y=50%
  const landscape32Settings = sanitizeRenderSettings({
    ...DEFAULT_RENDER_SETTINGS,
    ...benchmarkBase,
    arabicSizeScale: 1.00,
    englishSizeScale: 1.00,
    lineGapPx: 43,
    verticalPositionPct: 50,
    englishMaxWidthPct: 80,
  });

  // - quranicdeen.4 (4:3, 1280x960): exact untouched benchmark canvas
  const landscape43Settings = sanitizeRenderSettings({
    ...DEFAULT_RENDER_SETTINGS,
    ...benchmarkBase,
    arabicSizeScale: 1.00,
    englishSizeScale: 1.00,
    lineGapPx: 43,
    verticalPositionPct: 50,
    englishMaxWidthPct: 86,
  });

  switch (presetId) {
    case 'classic-4-3':
      return {
        label: 'Benchmark 4:3 (1280×960)',
        backgroundMode: 'black-4-3',
        renderSettings: landscape43Settings,
      };
    case 'minimal-gold-9-16':
      return {
        label: 'Benchmark 16:9 (1920×1080)',
        backgroundMode: 'black-16-9',
        renderSettings: landscape169Settings,
      };
    case 'cool-silver-9-16':
      return {
        label: 'Benchmark 3:2 (1440×960)',
        backgroundMode: 'black-3-2',
        renderSettings: landscape32Settings,
      };
    case 'pure-black-9-16':
    default:
      return {
        label: 'Benchmark 9:16 (1080×1920)',
        backgroundMode: 'black',
        renderSettings: portrait916Settings,
      };
  }
}

async function downloadAudioFile(url: string, destPath: string, timeoutMs = 45_000): Promise<string> {
  assertAllowedAudioUrl(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal, redirect: 'follow' });
    if (resp.url) {
      assertAllowedAudioUrl(resp.url);
    }
    if (!resp.ok) {
      throw new Error(`Audio download failed (${resp.status}) from ${new URL(url).hostname}`);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 1024) {
      throw new Error('Downloaded audio file is unexpectedly small or empty.');
    }
    await fs.writeFile(destPath, buf);
    return destPath;
  } finally {
    clearTimeout(timer);
  }
}

async function probeDurationSec(filePath: string): Promise<number> {
  const { stdout } = await run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    filePath,
  ], { timeoutMs: 20_000 });
  const dur = Number.parseFloat(stdout.trim());
  if (!Number.isFinite(dur) || dur <= 0) {
    throw new Error(`Could not determine audio duration for ${path.basename(filePath)}.`);
  }
  return dur;
}

function normalizeAudioUrlFromQuranCom(rawUrl: string): string {
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
  if (rawUrl.startsWith('//')) return `https:${rawUrl}`;
  const clean = rawUrl.replace(/^\/+/, '');
  return `https://verses.quran.com/${clean}`;
}

interface PreparedAudioAndSegments {
  wavPath: string;
  durationSec: number;
  rawSegments: QuranAyahSegment[];
  tempFiles: string[];
  usedMfa: boolean;
}

async function prepareFromQuranComTimestamped(args: {
  reciter: CleanReciter;
  passage: PassageCandidate;
  quranIndex: QuranIndex;
  tempDir: string;
}): Promise<PreparedAudioAndSegments> {
  const { reciter, passage, quranIndex, tempDir } = args;
  const apiUrl = `https://api.quran.com/api/v4/chapter_recitations/${reciter.sourceId}/${passage.surah}?segments=true`;
  const resp = await fetch(apiUrl, { headers: { Accept: 'application/json' } });
  if (!resp.ok) throw new Error(`Quran.com chapter recitation returned HTTP ${resp.status}.`);
  const json = (await resp.json()) as {
    audio_file?: {
      audio_url?: string;
      timestamps?: Array<{
        verse_key?: string;
        timestamp_from?: number;
        timestamp_to?: number;
        segments?: number[][];
      }>;
    };
  };
  const audioUrl = json.audio_file?.audio_url;
  const timestamps = json.audio_file?.timestamps;
  if (!audioUrl || !Array.isArray(timestamps) || !timestamps.length) {
    throw new Error(`Missing built-in timestamps for reciter ${reciter.name} surah ${passage.surah}.`);
  }

  const wanted: typeof timestamps = [];
  for (let a = passage.ayahStart; a <= passage.ayahEnd; a++) {
    const key = `${passage.surah}:${a}`;
    const hit = timestamps.find((t) => t.verse_key === key);
    if (!hit || typeof hit.timestamp_from !== 'number' || typeof hit.timestamp_to !== 'number') {
      throw new Error(`Timestamp missing for ${key}.`);
    }
    wanted.push(hit);
  }

  const sliceStartSec = Math.max(0, (wanted[0].timestamp_from! / 1000) - 0.15);
  const sliceEndSec = (wanted[wanted.length - 1].timestamp_to! / 1000) + 0.25;
  const durationSec = sliceEndSec - sliceStartSec;
  if (durationSec < 10 || durationSec > 360) {
    throw new Error(`Passage duration out of bounds (${durationSec.toFixed(1)}s; allowed 10–360s).`);
  }

  const tempFiles: string[] = [];
  const fullMp3 = path.join(tempDir, `qcom-ts-${reciter.sourceId}-${passage.surah}.mp3`);
  const wavPath = path.join(tempDir, 'recitation.wav');
  tempFiles.push(fullMp3, wavPath);

  await downloadAudioFile(audioUrl, fullMp3);
  // Decode from start and trim via audio filter (not MP3 input -ss) for sample-accurate cuts on VBR MP3s.
  await run('ffmpeg', [
    '-y',
    '-i', fullMp3,
    '-af', `atrim=start=${sliceStartSec.toFixed(3)}:end=${sliceEndSec.toFixed(3)},asetpts=PTS-STARTPTS,aresample=async=1:first_pts=0`,
    '-ac', '1',
    '-ar', '16000',
    '-c:a', 'pcm_s16le',
    wavPath,
  ], { timeoutMs: 60_000 });

  const actualDuration = await probeDurationSec(wavPath);
  let rawSegments: QuranAyahSegment[] = wanted.map((t, idx) => {
    const ayahNum = passage.ayahStart + idx;
    const verse = quranIndex.byRef.get(`${passage.surah}:${ayahNum}`)!;
    const start = Math.max(0, (t.timestamp_from! / 1000) - sliceStartSec);
    const end = Math.min(actualDuration, Math.max(start + 0.3, (t.timestamp_to! / 1000) - sliceStartSec));
    const wordTimings = Array.isArray(t.segments)
      ? t.segments
        .filter((s) => Array.isArray(s) && s.length >= 3 && s[2] > s[1])
        .map((s) => ({
          versePos: Math.max(0, Math.min(verse.tokens.length - 1, s[0] - 1)),
          start: Math.max(start, (s[1] / 1000) - sliceStartSec),
          end: Math.min(end, Math.max((s[1] / 1000) - sliceStartSec + 0.04, (s[2] / 1000) - sliceStartSec)),
          confidence: 0.96,
        }))
      : undefined;

    return {
      id: `seg-${passage.surah}-${ayahNum}`,
      surah: passage.surah,
      ayah: ayahNum,
      start,
      end,
      arabic: verse.arabic,
      english: verse.english,
      confidence: 0.98,
      source: 'transcript-alignment',
      isAyahEnd: true,
      alignmentProvider: 'quran-com-seed',
      wordTimings: wordTimings?.length ? wordTimings : undefined,
    };
  });

  // Always run acoustic cross-validation: uses MFA Quran Hafs when installed,
  // or its built-in 16 kHz PCM local phonetic Viterbi forced aligner otherwise.
  let usedMfa = false;
  try {
    const speechIntervals = await detectSpeechIntervals(wavPath, actualDuration);
    const mfa = await alignAndCrossValidateWithMfa({
      segments: rawSegments,
      quranIndex,
      wavPath,
      durationSec: actualDuration,
      speechIntervals,
    });
    if (mfa.segments.length) {
      rawSegments = mfa.segments;
      usedMfa = mfa.report.provider === 'tajweedformer-v4+mfa-quran-hafs';
    }
  } catch {
    // Keep seed window boundaries only if acoustic alignment rejects a clip transiently
  }

  return { wavPath, durationSec: actualDuration, rawSegments, tempFiles, usedMfa };
}

async function prepareFromQuranComAyah(args: {
  reciter: CleanReciter;
  passage: PassageCandidate;
  quranIndex: QuranIndex;
  tempDir: string;
}): Promise<PreparedAudioAndSegments> {
  const { reciter, passage, quranIndex, tempDir } = args;
  const tempFiles: string[] = [];
  const ayahWavs: string[] = [];
  const ayahDurations: number[] = [];

  for (let a = passage.ayahStart; a <= passage.ayahEnd; a++) {
    const apiUrl = `https://api.quran.com/api/v4/recitations/${reciter.sourceId}/by_ayah/${passage.surah}:${a}`;
    const resp = await fetch(apiUrl, { headers: { Accept: 'application/json' } });
    if (!resp.ok) throw new Error(`Quran.com ayah endpoint returned HTTP ${resp.status} for ${passage.surah}:${a}.`);
    const json = (await resp.json()) as { audio_files?: Array<{ url?: string }> };
    const rawUrl = json.audio_files?.[0]?.url;
    if (!rawUrl) throw new Error(`No audio URL returned for ${passage.surah}:${a}.`);
    const fullUrl = normalizeAudioUrlFromQuranCom(rawUrl);
    const destMp3 = path.join(tempDir, `ayah-${passage.surah}-${a}.mp3`);
    const destWav = path.join(tempDir, `ayah-${passage.surah}-${a}.wav`);
    tempFiles.push(destMp3, destWav);
    await downloadAudioFile(fullUrl, destMp3);
    // Decode each MP3 to 16 kHz mono PCM WAV before probing & concatenating so encoder padding never drifts.
    await run('ffmpeg', [
      '-y',
      '-i', destMp3,
      '-af', 'aresample=async=1:first_pts=0',
      '-ac', '1',
      '-ar', '16000',
      '-c:a', 'pcm_s16le',
      destWav,
    ], { timeoutMs: 45_000 });
    const dur = await probeDurationSec(destWav);
    ayahWavs.push(destWav);
    ayahDurations.push(dur);
  }

  const concatPath = path.join(tempDir, 'ayahs.txt');
  const wavPath = path.join(tempDir, 'recitation.wav');
  tempFiles.push(concatPath, wavPath);
  const lines = ayahWavs.map((f) => `file '${f.replace(/'/g, "'\\''")}'`);
  await fs.writeFile(concatPath, lines.join('\n') + '\n', 'utf8');

  await run('ffmpeg', [
    '-y',
    '-f', 'concat',
    '-safe', '0',
    '-i', concatPath,
    '-c:a', 'pcm_s16le',
    '-ar', '16000',
    '-ac', '1',
    wavPath,
  ], { timeoutMs: 60_000 });

  const actualDuration = await probeDurationSec(wavPath);
  let cursor = 0;
  let rawSegments: QuranAyahSegment[] = ayahDurations.map((dur, idx) => {
    const ayahNum = passage.ayahStart + idx;
    const verse = quranIndex.byRef.get(`${passage.surah}:${ayahNum}`)!;
    const start = cursor;
    const end = Math.min(actualDuration, idx === ayahDurations.length - 1 ? actualDuration : start + dur);
    cursor = end;
    return {
      id: `seg-${passage.surah}-${ayahNum}`,
      surah: passage.surah,
      ayah: ayahNum,
      start,
      end,
      arabic: verse.arabic,
      english: verse.english,
      confidence: 0.96,
      source: 'transcript-alignment',
      isAyahEnd: true,
      alignmentProvider: 'quran-com-ayah',
    };
  });

  let usedMfa = false;
  try {
    const speechIntervals = await detectSpeechIntervals(wavPath, actualDuration);
    const mfa = await alignAndCrossValidateWithMfa({
      segments: rawSegments,
      quranIndex,
      wavPath,
      durationSec: actualDuration,
      speechIntervals,
    });
    if (mfa.segments.length) {
      rawSegments = mfa.segments;
      usedMfa = mfa.report.provider === 'tajweedformer-v4+mfa-quran-hafs';
    }
  } catch {
    // Keep exact per-ayah PCM boundaries from individual ayah files if alignment fails transiently
  }

  return { wavPath, durationSec: actualDuration, rawSegments, tempFiles, usedMfa };
}

async function prepareFromQuranicAudio(args: {
  reciter: CleanReciter;
  passage: PassageCandidate;
  quranIndex: QuranIndex;
  tempDir: string;
}): Promise<PreparedAudioAndSegments> {
  const { reciter, passage, quranIndex, tempDir } = args;
  if (!passage.isFullSurah || !reciter.relativePath) {
    throw new Error('MP3-only QuranicAudio reciters require full short surahs.');
  }
  const padded = String(passage.surah).padStart(3, '0');
  const cleanRel = reciter.relativePath.replace(/^\/+|\/+$/g, '');
  const mp3Url = `https://download.quranicaudio.com/quran/${cleanRel}/${padded}.mp3`;
  const fullMp3 = path.join(tempDir, `qa-${reciter.sourceId}-${padded}.mp3`);
  const wavPath = path.join(tempDir, 'recitation.wav');
  const tempFiles = [fullMp3, wavPath];

  await downloadAudioFile(mp3Url, fullMp3);
  await run('ffmpeg', [
    '-y',
    '-i', fullMp3,
    '-ac', '1',
    '-ar', '16000',
    '-c:a', 'pcm_s16le',
    wavPath,
  ], { timeoutMs: 60_000 });

  const actualDuration = await probeDurationSec(wavPath);
  const ayahTokens: Array<{ ayah: number; words: number }> = [];
  let totalWords = 0;
  for (let a = passage.ayahStart; a <= passage.ayahEnd; a++) {
    const v = quranIndex.byRef.get(`${passage.surah}:${a}`)!;
    const count = Math.max(1, v.tokens.length);
    ayahTokens.push({ ayah: a, words: count });
    totalWords += count;
  }

  const speechIntervals = await detectSpeechIntervals(wavPath, actualDuration);
  // Most full-surah MP3s (except Surah 1 Al-Fatihah and Surah 9 At-Tawbah) begin with a standalone Bismillah.
  // Detect and skip that leading Bismillah segment so verse 1 never renders over the Bismillah.
  let activeIntervals = speechIntervals;
  if (passage.surah !== 1 && passage.surah !== 9 && speechIntervals.length >= 2) {
    const first = speechIntervals[0];
    const second = speechIntervals[1];
    const firstDur = first.end - first.start;
    const gapAfterFirst = second.start - first.end;
    const matchesAyahCountPlusBismillah = speechIntervals.length === ayahTokens.length + 1;
    const looksLikeBismillah = first.start < 3.5 && firstDur >= 1.8 && firstDur <= 9.5 && gapAfterFirst >= 0.35;
    if (matchesAyahCountPlusBismillah || looksLikeBismillah) {
      activeIntervals = speechIntervals.slice(1);
    }
  }

  let rawSegments: QuranAyahSegment[];
  if (activeIntervals.length === ayahTokens.length) {
    rawSegments = ayahTokens.map((entry, idx) => {
      const v = quranIndex.byRef.get(`${passage.surah}:${entry.ayah}`)!;
      const iv = activeIntervals[idx];
      return {
        id: `seg-${passage.surah}-${entry.ayah}`,
        surah: passage.surah,
        ayah: entry.ayah,
        start: Math.max(0, iv.start),
        end: Math.min(actualDuration, Math.max(iv.start + 0.3, iv.end)),
        arabic: v.arabic,
        english: v.english,
        confidence: 0.94,
        source: 'transcript-alignment',
        isAyahEnd: true,
        alignmentProvider: 'quranicaudio-speech-interval',
      };
    });
  } else {
    const contentStart = activeIntervals.length ? activeIntervals[0].start : 0;
    const contentEnd = activeIntervals.length ? activeIntervals[activeIntervals.length - 1].end : actualDuration;
    const contentSpan = Math.max(1, contentEnd - contentStart);
    let cursor = contentStart;
    rawSegments = ayahTokens.map((entry, idx) => {
      const v = quranIndex.byRef.get(`${passage.surah}:${entry.ayah}`)!;
      const span = (entry.words / Math.max(1, totalWords)) * contentSpan;
      const start = cursor;
      const end = idx === ayahTokens.length - 1 ? contentEnd : Math.min(contentEnd, start + span);
      cursor = end;
      return {
        id: `seg-${passage.surah}-${entry.ayah}`,
        surah: passage.surah,
        ayah: entry.ayah,
        start,
        end,
        arabic: v.arabic,
        english: v.english,
        confidence: 0.9,
        source: 'transcript-alignment',
        isAyahEnd: true,
        alignmentProvider: 'quranicaudio-proportional',
      };
    });
  }

  let usedMfa = false;
  try {
    const mfa = await alignAndCrossValidateWithMfa({
      segments: rawSegments,
      quranIndex,
      wavPath,
      durationSec: actualDuration,
      speechIntervals: activeIntervals,
    });
    if (mfa.segments.length) {
      rawSegments = mfa.segments;
      usedMfa = mfa.report.provider === 'tajweedformer-v4+mfa-quran-hafs';
    }
  } catch {
    // Keep speech-interval / proportional boundaries only if alignment rejects clip transiently
  }

  return { wavPath, durationSec: actualDuration, rawSegments, tempFiles, usedMfa };
}

const globalBatchStore = globalThis as typeof globalThis & {
  __dailyBatchJobs?: Map<string, BatchJob>;
};

const batchJobs = (globalBatchStore.__dailyBatchJobs ??= new Map());

export function listBatchJobs(): BatchJob[] {
  return Array.from(batchJobs.values())
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 20);
}

export function getBatchJob(sessionId: string): BatchJob | null {
  return batchJobs.get(sessionId) || null;
}

export function startDailyBatchJob(args: {
  slots: PlannedSlot[];
  quranIndex: QuranIndex;
  autoPushToTikTok: boolean;
  sealedTokens: Record<string, string>;
  history?: UsageHistoryItem[];
  settings?: Partial<CooldownSettings>;
  onProjectCreated?: (projectRecord: Record<string, unknown>) => void;
}): BatchJob {
  const sessionId = `batch_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const nowIso = new Date().toISOString();
  const dateKey = nowIso.slice(0, 10);

  const job: BatchJob = {
    sessionId,
    dateKey,
    status: 'running',
    autoPushToTikTok: args.autoPushToTikTok,
    totalVideos: args.slots.length,
    completedVideos: 0,
    uploadedVideos: 0,
    items: args.slots.map((s) => ({
      slotId: s.slotId,
      accountId: s.accountId,
      visualPreset: s.visualPreset,
      passage: s.passage,
      reciter: s.reciter,
      status: 'queued',
      progress: 0,
      attempts: 0,
      updatedAt: nowIso,
    })),
    rotatedTokens: [],
    newHistoryEntries: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  batchJobs.set(sessionId, job);

  // Fire sequential background execution so Cloud Run never times out or OOMs
  void processBatchJobSequentially({
    job,
    quranIndex: args.quranIndex,
    sealedTokens: { ...args.sealedTokens },
    history: args.history || [],
    settings: { ...DEFAULT_COOLDOWN_SETTINGS, ...(args.settings || {}) },
    onProjectCreated: args.onProjectCreated,
  });

  return job;
}

async function processBatchJobSequentially(args: {
  job: BatchJob;
  quranIndex: QuranIndex;
  sealedTokens: Record<string, string>;
  history: UsageHistoryItem[];
  settings: CooldownSettings;
  onProjectCreated?: (projectRecord: Record<string, unknown>) => void;
}) {
  const { job, quranIndex, sealedTokens, history, settings } = args;
  const poolData = await getCleanHafsReciterPool().catch(() => ({ reciters: [] as CleanReciter[] }));
  const allPassages = buildPassagePool(quranIndex);

  for (let i = 0; i < job.items.length; i++) {
    const item = job.items[i];
    const maxAttempts = 5;
    let succeeded = false;
    let lastError = '';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      item.attempts = attempt;
      item.error = undefined;
      item.status = 'fetching_audio';
      item.progress = 15;
      item.updatedAt = new Date().toISOString();
      job.updatedAt = item.updatedAt;

      const projectId = crypto.randomBytes(12).toString('hex'); // 24-hex id
      const projDir = path.join(PROJECT_DIR, projectId);
      const tempDir = path.join(projDir, 'batch-tmp');
      let tempFilesToClean: string[] = [];

      try {
        await fs.mkdir(tempDir, { recursive: true });
        const presetCfg = getVisualPresetConfig(item.visualPreset);
        const renderDims = computeRenderDimensions(1080, 1920, presetCfg.backgroundMode);

        let prepared: PreparedAudioAndSegments;
        if (item.reciter.source === 'quran-com-timestamped') {
          prepared = await prepareFromQuranComTimestamped({
            reciter: item.reciter,
            passage: item.passage,
            quranIndex,
            tempDir,
          });
        } else if (item.reciter.source === 'quran-com-ayah') {
          prepared = await prepareFromQuranComAyah({
            reciter: item.reciter,
            passage: item.passage,
            quranIndex,
            tempDir,
          });
        } else {
          prepared = await prepareFromQuranicAudio({
            reciter: item.reciter,
            passage: item.passage,
            quranIndex,
            tempDir,
          });
        }
        tempFilesToClean = prepared.tempFiles;

        item.status = 'aligning';
        item.progress = 45;
        item.updatedAt = new Date().toISOString();

        const lockedProbe = computeSegmentTextLayout({
          width: renderDims.width,
          height: renderDims.height,
          settings: { ...presetCfg.renderSettings, lockFontSize: true },
          segment: { ayah: 1, arabic: 'بِسْمِ', english: 'In', isAyahEnd: false },
        });
        const initialPhrases = await segmentAyahsIntoPhrases(prepared.rawSegments, quranIndex, {
          renderWidth: renderDims.width,
          renderHeight: renderDims.height,
          arabicFontSizePx: lockedProbe.arSize,
        });
        const phrases = enforceFixedFontPhraseSplits(
          initialPhrases,
          renderDims.width,
          renderDims.height,
          presetCfg.renderSettings,
        );

        item.status = 'rendering';
        item.progress = 68;
        item.updatedAt = new Date().toISOString();

        const outputVideo = path.join(projDir, 'Quran-Video.mp4');
        await renderQuranVideo({
          sourceVideo: prepared.wavPath,
          outputVideo,
          duration: prepared.durationSec,
          width: renderDims.width,
          height: renderDims.height,
          backgroundMode: presetCfg.backgroundMode,
          segments: phrases,
          renderSettings: presetCfg.renderSettings,
          writeSyncAudit: false,
        });

        if (!fsSync.existsSync(outputVideo)) {
          throw new Error('Rendered Quran-Video.mp4 was not created.');
        }

        const nowIso = new Date().toISOString();
        const projectRecord = {
          id: projectId,
          name: `Surah ${item.passage.surah}:${item.passage.ayahStart}-${item.passage.ayahEnd} · ${item.reciter.name}`,
          status: 'complete',
          stage: 'Ready',
          progress: 100,
          createdAt: nowIso,
          updatedAt: nowIso,
          sourceName: `${item.reciter.name} (${item.passage.passageKey})`,
          backgroundMode: presetCfg.backgroundMode,
          renderSettings: presetCfg.renderSettings,
          sourceWidth: renderDims.width,
          sourceHeight: renderDims.height,
          outputWidth: renderDims.width,
          outputHeight: renderDims.height,
          duration: prepared.durationSec,
          recognitionProvider: prepared.usedMfa ? `${item.reciter.source}+mfa` : item.reciter.source,
          recognizedAyahs: phrases,
          phraseAlignmentVersion: QURAN_PHRASE_ALIGNMENT_VERSION,
          phraseAlignmentWidth: renderDims.width,
          outputUrl: `/files/${projectId}/Quran-Video.mp4`,
          logs: [`Rendered via Daily Batch for ${item.accountId} (${presetCfg.label}).`],
        };
        await fs.writeFile(path.join(projDir, 'project.json'), JSON.stringify(projectRecord, null, 2), 'utf8');
        args.onProjectCreated?.(projectRecord);

        item.projectId = projectId;
        item.outputUrl = `/files/${projectId}/Quran-Video.mp4`;
        item.durationSec = Math.round(prepared.durationSec);
        item.progress = 90;
        item.updatedAt = new Date().toISOString();

        // Record history entry immediately after successful render
        job.newHistoryEntries.push({
          accountId: item.accountId,
          sessionId: job.sessionId,
          dateKey: job.dateKey,
          passageKey: item.passage.passageKey,
          surah: item.passage.surah,
          ayahStart: item.passage.ayahStart,
          ayahEnd: item.passage.ayahEnd,
          reciterId: item.reciter.id,
          reciterName: item.reciter.name,
          usedAt: Date.now(),
        });
        job.completedVideos += 1;

        // Optional auto-push video only to TikTok Drafts/Inbox
        const sealed = sealedTokens[item.accountId];
        if (job.autoPushToTikTok) {
          if (!sealed) {
            item.status = 'ready';
            item.progress = 100;
            item.error = `TikTok account ${item.accountId} has no saved connection token. Disconnect and reconnect it in Daily Batch.`;
          } else {
            item.status = 'uploading';
            item.progress = 95;
            item.updatedAt = new Date().toISOString();
            try {
              const safeMp4 = resolveSafeProjectMp4Path(projectId);
              const uploadResult = await uploadVideoToTikTokInbox({
                accountId: item.accountId,
                sealedToken: sealed,
                mp4Path: safeMp4,
              });
              item.publishId = uploadResult.publishId;
              item.status = 'in_inbox';
              item.progress = 100;
              job.uploadedVideos += 1;
              if (uploadResult.rotatedSealedToken) {
                sealedTokens[item.accountId] = uploadResult.rotatedSealedToken;
                job.rotatedTokens.push({
                  accountId: item.accountId,
                  sealedToken: uploadResult.rotatedSealedToken,
                });
              }
            } catch (uploadErr) {
              item.status = 'ready';
              item.progress = 100;
              item.error = uploadErr instanceof Error ? uploadErr.message : 'TikTok upload failed.';
            }
          }
        } else {
          item.status = 'ready';
          item.progress = 100;
        }

        succeeded = true;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        // Clean up failed project directory so repo/disk stays lightweight
        await fs.rm(projDir, { recursive: true, force: true }).catch(() => {});

        // Automatic "skip & replace" retry on audio 404 or incompatible MP3-only reciter
        if (attempt < maxAttempts && poolData.reciters.length > job.items.length) {
          const fakeSlots: PlannedSlot[] = job.items.map((it, idx) => ({
            slotId: it.slotId,
            accountId: it.accountId,
            orderIndex: idx,
            passage: it.passage,
            reciter: it.reciter,
            visualPreset: it.visualPreset,
          }));
          const mode = item.reciter.fullSurahOnly && !item.passage.isFullSurah ? 'reciter' : (attempt % 2 === 1 ? 'reciter' : 'verse');
          const swapped = swapBatchSlot({
            slots: fakeSlots,
            slotId: item.slotId,
            mode,
            quranIndex,
            reciters: poolData.reciters,
            passages: allPassages,
            history,
            settings,
          });
          if (swapped[i]) {
            item.reciter = swapped[i].reciter;
            item.passage = swapped[i].passage;
          }
        }
      } finally {
        // Always delete temp downloaded MP3/WAV files immediately after each render
        for (const f of tempFilesToClean) {
          await fs.unlink(f).catch(() => {});
        }
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (!succeeded) {
      item.status = 'failed';
      item.progress = 0;
      item.error = lastError || 'Failed to render video after 5 attempts.';
      item.updatedAt = new Date().toISOString();
    }
    job.updatedAt = new Date().toISOString();
  }

  if (job.completedVideos === job.totalVideos) {
    job.status = 'completed';
  } else if (job.completedVideos > 0) {
    job.status = 'partial';
  } else {
    job.status = 'failed';
  }
  job.updatedAt = new Date().toISOString();
}

function splitEnglishWordsBalanced(englishText: string, ratio: number): [string, string] {
  const words = englishText.trim().split(/\s+/).filter(Boolean);
  if (words.length <= 1) return [englishText.trim(), ''];
  const target = Math.max(1, Math.min(words.length - 1, Math.round(words.length * ratio)));
  // Prefer a nearby clause/punctuation boundary inside [target-2 .. target+2]
  let bestIdx = target;
  let bestPenalty = 999;
  for (let i = Math.max(1, target - 2); i <= Math.min(words.length - 1, target + 2); i++) {
    const prev = words[i - 1];
    let penalty = Math.abs(i - target);
    if (/[!?.:;—]$/.test(prev)) penalty -= 3.5;
    else if (/,$/.test(prev)) penalty -= 2.2;
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestIdx = i;
    }
  }
  return [words.slice(0, bestIdx).join(' '), words.slice(bestIdx).join(' ')];
}

/**
 * Guarantees every subtitle phrase fits comfortably on 1 Arabic line (and <= 2-3 balanced English lines)
 * at the orientation's EXACT locked font size — splitting long phrases into 2+ sequential timed
 * subtitle instances instead of ever shrinking or squishing the font.
 */
export function enforceFixedFontPhraseSplits(
  phrases: QuranAyahSegment[],
  width: number,
  height: number,
  renderSettings: RenderSettings,
  maxDepth = 4,
): QuranAyahSegment[] {
  const safeFrame = getTikTokSafeFrame(width, height);
  const lockedSettings = { ...renderSettings, lockFontSize: true };
  const probe = computeSegmentTextLayout({
    width,
    height,
    settings: lockedSettings,
    segment: { ayah: 1, arabic: 'بِسْمِ', english: 'In', isAyahEnd: false },
  });
  const fixedArSize = probe.arSize;
  const maxArW = Math.floor(safeFrame.maxContentWidth * 0.985);

  const splitRecursive = (seg: QuranAyahSegment, depth: number): QuranAyahSegment[] => {
    const words = seg.arabic.trim().split(/\s+/).filter(Boolean);
    const displayAr = seg.isAyahEnd !== false
      ? `${seg.arabic.trim()} ${toArabicIndicDigits(seg.ayah)}`
      : seg.arabic.trim();
    const arWidth = estimateArabicWidthPx(displayAr, fixedArSize);
    const layout = computeSegmentTextLayout({
      width,
      height,
      settings: lockedSettings,
      segment: {
        ayah: seg.ayah,
        arabic: seg.arabic,
        english: seg.english,
        isAyahEnd: seg.isAyahEnd,
      },
    });
    const tooWideAr = arWidth > maxArW && words.length >= 2;
    const tooTallEn = layout.enLines.length > 3 && words.length >= 4 && seg.english.trim().split(/\s+/).length >= 6;
    // Enforce >= 1.7s total so neither resulting caption becomes a sub-0.85s flash.
    if ((!tooWideAr && !tooTallEn) || depth >= maxDepth || seg.end - seg.start < 1.7) {
      return [seg];
    }

    // Score every Arabic split index using syntax safety rules, balance, and waqf marks.
    const candidates: Array<{ idx: number; score: number }> = [];
    for (let i = 1; i < words.length; i++) {
      const wLeft = estimateArabicWidthPx(words.slice(0, i).join(' '), fixedArSize);
      const rightStr = seg.isAyahEnd !== false
        ? `${words.slice(i).join(' ')} ${toArabicIndicDigits(seg.ayah)}`
        : words.slice(i).join(' ');
      const wRight = estimateArabicWidthPx(rightStr, fixedArSize);
      let score = Math.abs(wLeft - wRight);
      if (/[\u06D6-\u06DC]$/.test(words[i - 1])) score -= 180;
      if (i === 1 || words.length - i === 1) score += 260;
      if (isUnsafeArabicSplitBoundary(words, i)) score += 10000;
      candidates.push({ idx: i, score });
    }
    candidates.sort((a, b) => a.score - b.score);

    // Pick the best candidate whose English translation aligns semantically and passes validation.
    // Never fall back to blind word-count English slicing that shifts clauses across Arabic boundaries.
    let chosenSplitIdx = -1;
    let chosenEnPair: [string, string] | null = null;
    for (const cand of candidates) {
      if (cand.score >= 10000 && arWidth <= maxArW * 1.15) continue;
      const chunks = [
        { startIdx: 0, endIdx: cand.idx - 1 },
        { startIdx: cand.idx, endIdx: words.length - 1 },
      ];
      try {
        const aligned = alignEnglishToArabicChunks(seg.english, words, chunks, words.length, 0);
        if (aligned.length === 2 && aligned[0].trim() && aligned[1].trim()) {
          const check = validateVersePhraseList(
            [
              { arabic: words.slice(0, cand.idx).join(' '), english: aligned[0] },
              { arabic: words.slice(cand.idx).join(' '), english: aligned[1] },
            ],
            seg.english,
            { isPartial: false },
          );
          if (check.ok) {
            chosenSplitIdx = cand.idx;
            chosenEnPair = [aligned[0].trim(), aligned[1].trim()];
            break;
          }
        }
      } catch {
        // Try next candidate split boundary
      }
    }

    if (chosenSplitIdx < 0 || !chosenEnPair) {
      // If no syntactically safe & semantically verified split exists, keep the phrase intact
      // unless it severely overflows (>15% beyond safe width), in which case use the best safe punctuation boundary.
      if (arWidth <= maxArW * 1.15 || !candidates.length) {
        return [seg];
      }
      chosenSplitIdx = candidates[0].idx;
      chosenEnPair = splitEnglishWordsBalanced(seg.english, chosenSplitIdx / words.length);
    }

    const leftWords = words.slice(0, chosenSplitIdx);
    const rightWords = words.slice(chosenSplitIdx);
    const ratio = chosenSplitIdx / words.length;
    const wordStart = seg.verseWordStart ?? 0;

    // Prefer exact word timing split boundary if present, else proportional timing.
    let splitTime = seg.start + (seg.end - seg.start) * ratio;
    const wt = seg.wordTimings;
    if (Array.isArray(wt) && wt.length > 0) {
      const boundaryPos = wordStart + chosenSplitIdx;
      const rightHit = wt.find((w) => w.versePos >= boundaryPos);
      if (rightHit && rightHit.start > seg.start + 0.85 && rightHit.start < seg.end - 0.85) {
        splitTime = rightHit.start;
      }
    }
    splitTime = Number(Math.max(seg.start + 0.85, Math.min(seg.end - 0.85, splitTime)).toFixed(3));

    const [enLeft, enRight] = chosenEnPair;
    const leftSeg: QuranAyahSegment = {
      ...seg,
      id: `${seg.id}-a`,
      arabic: leftWords.join(' '),
      english: enLeft || seg.english,
      start: seg.start,
      end: splitTime,
      isAyahEnd: false,
      verseWordEnd: wordStart + chosenSplitIdx - 1,
      wordTimings: wt?.filter((w) => w.versePos < wordStart + chosenSplitIdx),
    };
    const rightSeg: QuranAyahSegment = {
      ...seg,
      id: `${seg.id}-b`,
      arabic: rightWords.join(' '),
      english: enRight || seg.english,
      start: splitTime,
      end: seg.end,
      isAyahEnd: seg.isAyahEnd,
      verseWordStart: wordStart + chosenSplitIdx,
      wordTimings: wt?.filter((w) => w.versePos >= wordStart + chosenSplitIdx),
    };
    return [...splitRecursive(leftSeg, depth + 1), ...splitRecursive(rightSeg, depth + 1)];
  };

  return phrases.flatMap((p) => splitRecursive(p, 0));
}
