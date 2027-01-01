import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  AUTH_TOKEN, CLIENT_DIST, HOST, MAX_UPLOAD_MB, MAX_VIDEO_SECONDS, NODE_ENV, PORT,
  PROJECT_DIR, ROOT, UPLOAD_DIR, getGeminiApiKey, getQuranLabKey,
} from './config.js';
import { acquireSource } from './downloader.js';
import { resolveBinary, run, safeName } from './utils.js';
import { alignQuranPhraseTranslationsWithGemini, decodePcm16kMono, detectSpeechIntervals } from './gemini.js';
import {
  alignMatchedAyahSegmentsToAudio,
  loadQuranIndex,
  matchTimedTranscript,
  recoverOpeningAndSpeechContinuity,
  type QuranAyahSegment,
} from './quran.js';
import { matchTajweedRecognitionToQuran, type TajweedRecognitionInput } from './tajweed-quran-matcher.js';
import { alignAndCrossValidateWithMfa } from './alignment-cross-validator.js';
import { ensureMfaReady, getMfaHealth, isMfaRuntimeAvailable } from './mfa-client.js';
import { QURAN_PHRASE_ALIGNMENT_VERSION, segmentAyahsIntoPhrases, validateStoredProjectSegments } from './quran-phrases.js';
import {
  buildVideoOriginAudioFilter,
  computeRenderDimensions,
  DEFAULT_RENDER_SETTINGS,
  renderQuranTestClip,
  renderQuranVideo,
  sanitizeRenderSettings,
  type RenderSettings,
} from './quran-render.js';
import { validateRenderedProject } from './validation.js';
import { createGeminiClient, discoverFreeGeminiModels, getAdaptiveModelCandidates, getModelStatus, pingModel } from './modelRouter.js';
import type { TimedWord } from './types.js';
import {
  buildYasinTemplateSegments,
  YASIN_TEMPLATE_ASSET_FILENAME,
  YASIN_TEMPLATE_DURATION_SEC,
  YASIN_TEMPLATE_HEIGHT,
  YASIN_TEMPLATE_NAME,
  YASIN_TEMPLATE_PROJECT_ID,
  YASIN_TEMPLATE_RENDER_SETTINGS,
  YASIN_TEMPLATE_SOURCE_NAME,
  YASIN_TEMPLATE_WIDTH,
} from './templates.js';
import {
  buildTikTokStateCookieOptions,
  clearTikTokStateCookie,
  consumeTikTokOAuthState,
  createTikTokAuthRequest,
  exchangeTikTokCode,
  getTikTokPublicConfig,
  isAllowedMutationOrigin,
  isManagedTikTokAccountId,
  MANAGED_TIKTOK_ACCOUNTS,
  renderTikTokCallbackHtml,
  resolveSafeProjectMp4Path,
  takeRecentConnectedAccount,
  TIKTOK_STATE_COOKIE_NAME,
  uploadVideoToTikTokInbox,
} from './tiktok.js';
import { getCleanHafsReciterPool } from './reciters.js';
import {
  buildPassagePool,
  DEFAULT_ACCOUNT_PRESETS,
  DEFAULT_COOLDOWN_SETTINGS,
  maybeEnrichPassagesWithGemini,
  planDailyBatchSlots,
  swapBatchSlot,
  type PlannedSlot,
  type UsageHistoryItem,
  type VisualPresetId,
} from './passage-picker.js';
import {
  cancelDailyBatchJob,
  getBatchJob,
  listBatchJobs,
  startDailyBatchJob,
} from './daily-batch.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(cookieParser());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
});
app.use(cors({
  origin: true,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Range'],
  exposedHeaders: ['Content-Range', 'Accept-Ranges', 'Content-Length', 'Content-Disposition'],
}));
const defaultJsonParser = express.json({ limit: '2mb' });
app.use((req, res, next) => {
  if (req.path.endsWith('/recognize')) return next();
  return defaultJsonParser(req, res, next);
});

const CHUNK_UPLOAD_DIR = path.join(UPLOAD_DIR, 'chunks');

await Promise.all([
  fs.mkdir(PROJECT_DIR, { recursive: true }),
  fs.mkdir(UPLOAD_DIR, { recursive: true }),
  fs.mkdir(CHUNK_UPLOAD_DIR, { recursive: true }),
  fs.mkdir(path.join(ROOT, 'data/fonts'), { recursive: true }),
]);
const quranIndex = await loadQuranIndex();

interface ProjectState {
  id: string;
  name: string;
  status: 'queued' | 'processing' | 'awaiting_recognition' | 'complete' | 'error' | 'cancelled';
  stage: string;
  progress: number;
  createdAt: string;
  updatedAt: string;
  sourceName: string;
  sourceUrl?: string;
  sourcePath?: string;
  backgroundMode: 'original' | 'black' | 'black-16-9' | 'black-3-2' | 'black-4-3';
  renderSettings?: RenderSettings;
  sourceWidth?: number;
  sourceHeight?: number;
  outputWidth?: number;
  outputHeight?: number;
  duration?: number;
  transcript?: string;
  recognitionProvider?: string;
  alignmentSummary?: {
    mfaProvider: string;
    matchedAyahsCount: number;
    alignedWordsCount: number;
    flaggedWordsCount: number;
    avgLikelihoodPerFrame: number;
    maxBoundaryDeltaMs: number;
  };
  recognizedAyahs?: QuranAyahSegment[];
  phraseAlignmentVersion?: number;
  phraseAlignmentWidth?: number;
  isTemplate?: boolean;
  captionsEdited?: boolean;
  outputUrl?: string;
  error?: string;
  logs: string[];
}
const queue: Array<{ id: string; phase: 'prepare' | 'finalize' }> = [];
const running = new Set<string>();
const controllers = new Map<string, AbortController>();
const active = new Map<string, ProjectState>();

function projectDir(id: string) { return path.join(PROJECT_DIR, id); }
function projectFile(id: string) { return path.join(projectDir(id), 'project.json'); }
function now() { return new Date().toISOString(); }
function addLog(project: ProjectState, text: string) {
  project.logs = [...(project.logs || []), `[${new Date().toLocaleTimeString()}] ${text}`].slice(-100);
}
function serializeProject(project: ProjectState) {
  const hasSource = Boolean(project.sourcePath && fsSync.existsSync(project.sourcePath));
  const testClipPath = path.join(projectDir(project.id), 'test-preview.mp4');
  const hasTestClip = fsSync.existsSync(testClipPath);
  const wavPath = path.join(projectDir(project.id), 'recitation.wav');
  const hasWav = fsSync.existsSync(wavPath);
  return {
    ...project,
    renderSettings: sanitizeRenderSettings(project.renderSettings),
    sourceFileUrl: hasSource && project.sourcePath
      ? `/files/${encodeURIComponent(project.id)}/${encodeURIComponent(path.basename(project.sourcePath))}`
      : undefined,
    recitationWavUrl: hasWav
      ? `/files/${encodeURIComponent(project.id)}/recitation.wav`
      : undefined,
    testClipUrl: hasTestClip
      ? `/files/${encodeURIComponent(project.id)}/test-preview.mp4`
      : undefined,
  };
}
async function persist(project: ProjectState) {
  project.updatedAt = now();
  active.set(project.id, project);
  await fs.writeFile(projectFile(project.id), JSON.stringify(project, null, 2), 'utf8');
}
async function readProject(id: string): Promise<ProjectState> {
  if (!/^[a-f0-9]{20,40}$/i.test(id)) throw new Error('Project not found.');
  const cached = active.get(id);
  if (cached) return cached;
  const parsed = JSON.parse(await fs.readFile(projectFile(id), 'utf8')) as Partial<ProjectState>;
  if (!parsed || typeof parsed.id !== 'string') throw new Error('Project not found.');
  const project: ProjectState = {
    id: parsed.id,
    name: parsed.name || 'quran-video',
    status: parsed.status || 'error',
    stage: parsed.stage || 'Waiting to process',
    progress: Number.isFinite(parsed.progress) ? Number(parsed.progress) : 0,
    createdAt: parsed.createdAt || now(),
    updatedAt: parsed.updatedAt || now(),
    sourceName: parsed.sourceName || 'video',
    sourceUrl: parsed.sourceUrl,
    sourcePath: parsed.sourcePath,
    backgroundMode: parsed.backgroundMode === 'black-4-3' || parsed.backgroundMode === 'black-16-9' || parsed.backgroundMode === 'black-3-2' || parsed.backgroundMode === 'black' ? parsed.backgroundMode : 'original',
    renderSettings: sanitizeRenderSettings(parsed.renderSettings),
    sourceWidth: parsed.sourceWidth,
    sourceHeight: parsed.sourceHeight,
    outputWidth: parsed.outputWidth,
    outputHeight: parsed.outputHeight,
    duration: parsed.duration,
    transcript: parsed.transcript,
    recognitionProvider: parsed.recognitionProvider,
    alignmentSummary: parsed.alignmentSummary,
    recognizedAyahs: (parsed.captionsEdited === true || parsed.isTemplate === true || parsed.phraseAlignmentVersion === QURAN_PHRASE_ALIGNMENT_VERSION)
      ? parsed.recognizedAyahs
      : undefined,
    phraseAlignmentVersion: parsed.phraseAlignmentVersion,
    phraseAlignmentWidth: parsed.phraseAlignmentWidth,
    isTemplate: parsed.isTemplate === true ? true : undefined,
    captionsEdited: parsed.captionsEdited === true ? true : undefined,
    outputUrl: parsed.outputUrl,
    error: parsed.error,
    logs: Array.isArray(parsed.logs) ? parsed.logs : [],
  };
  active.set(id, project);
  return project;
}
async function listProjects(): Promise<ProjectState[]> {
  const names = await fs.readdir(PROJECT_DIR).catch(() => [] as string[]);
  const projects: ProjectState[] = [];
  for (const name of names) {
    if (!/^[a-f0-9]{20,40}$/i.test(name)) continue;
    try { projects.push(await readProject(name)); } catch {}
  }
  return projects.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
function abortCheck(project: ProjectState, signal: AbortSignal) {
  if (signal.aborted || project.status === 'cancelled') throw new Error('Job cancelled.');
}

async function probeVideo(file: string) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { timeoutMs: 30_000 });
  const parsed = JSON.parse(stdout) as any;
  const video = parsed.streams?.find((s: any) => s.codec_type === 'video');
  const audio = parsed.streams?.find((s: any) => s.codec_type === 'audio');
  if (!video) throw new Error('The supplied file does not contain a video stream.');
  if (!audio) throw new Error('The supplied video has no audio stream. A Quran recitation audio track is required.');
  const duration = Number(parsed.format?.duration || video.duration || audio.duration || 0);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Could not read the video duration.');
  if (duration > MAX_VIDEO_SECONDS) throw new Error(`The video is ${duration.toFixed(1)} seconds. The configured maximum is ${MAX_VIDEO_SECONDS} seconds.`);
  let width = Number(video.width || 0);
  let height = Number(video.height || 0);
  const rotation = Number(video.tags?.rotate || video.side_data_list?.find((x: any) => x.rotation !== undefined)?.rotation || 0);
  if (Math.abs(rotation) % 180 === 90) [width, height] = [height, width];
  if (width < 160 || height < 160) throw new Error('The source video dimensions are invalid or too small.');
  const rawVideoStart = Number(video.start_time);
  const rawAudioStart = Number(audio.start_time);
  const videoStartSec = Number.isFinite(rawVideoStart) ? rawVideoStart : 0;
  const audioStartSec = Number.isFinite(rawAudioStart) ? rawAudioStart : 0;
  return {
    duration,
    width,
    height,
    format: String(parsed.format?.format_name || ''),
    videoCodec: String(video.codec_name || ''),
    audioCodec: String(audio.codec_name || ''),
    videoStartSec,
    audioStartSec,
    audioToVideoOffsetSec: Number((audioStartSec - videoStartSec).toFixed(6)),
  };
}

async function prepareProjectAudio(id: string) {
  const project = await readProject(id);
  const controller = controllers.get(id) || new AbortController();
  controllers.set(id, controller);
  const signal = controller.signal;
  const dir = projectDir(id);
  try {
    abortCheck(project, signal);
    project.status = 'processing'; project.stage = 'Preparing source video'; project.progress = 5;
    addLog(project, 'Preparing the source video.'); await persist(project);

    let sourcePath = project.sourcePath;
    if (!sourcePath || !(await fs.access(sourcePath).then(() => true).catch(() => false))) {
      if (!project.sourceUrl) throw new Error('The source video is no longer available. Please submit it again.');
      project.stage = 'Downloading video from the supplied social-media link'; project.progress = 10;
      addLog(project, 'Downloading the source video.'); await persist(project);
      sourcePath = await acquireSource(project.sourceUrl, dir, signal);
      project.sourcePath = sourcePath;
    }

    abortCheck(project, signal);
    project.stage = 'Checking source video and audio'; project.progress = 16; await persist(project);
    const media = await probeVideo(sourcePath);
    project.duration = media.duration; project.sourceWidth = media.width; project.sourceHeight = media.height;
    addLog(project, `Source checked: ${media.width}×${media.height}, ${media.duration.toFixed(1)} seconds, audio ${media.audioCodec}.`);
    await fs.writeFile(path.join(dir, 'media-probe.json'), JSON.stringify(media, null, 2), 'utf8').catch(() => {});
    await persist(project);

    abortCheck(project, signal);
    project.stage = 'Extracting 16 kHz mono audio anchored to video frame 0'; project.progress = 23;
    addLog(project, 'Extracting 16 kHz mono WAV aligned to video frame 0.'); await persist(project);
    const wavPath = path.join(dir, 'recitation.wav');
    const wavExtractFilter = buildVideoOriginAudioFilter(media.videoStartSec, media.audioStartSec);
    await run(
      'ffmpeg',
      ['-y', '-hide_banner', '-i', sourcePath, '-vn', '-af', wavExtractFilter, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath],
      { timeoutMs: 240_000, signal },
    );
    const speechIntervals = await detectSpeechIntervals(wavPath, media.duration);
    await fs.writeFile(path.join(dir, 'speech-intervals.json'), JSON.stringify(speechIntervals, null, 2), 'utf8').catch(() => {});

    // Warm up MFA Quran Hafs acoustic model in parallel while browser prepares TajweedFormer V4 analysis.
    void ensureMfaReady().catch(() => {});

    abortCheck(project, signal);
    project.status = 'awaiting_recognition';
    project.stage = 'Ready for TajweedFormer V4 recitation analysis';
    project.progress = 28;
    addLog(project, `Audio extracted (${speechIntervals.length} active speech interval(s)). Waiting for TajweedFormer V4 analysis.`);
    await persist(project);
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    if (signal.aborted || rawMessage.toLowerCase().includes('cancel')) {
      project.status = 'cancelled'; project.stage = 'Cancelled'; project.error = 'Processing was cancelled.';
      addLog(project, 'Processing cancelled.');
    } else {
      project.status = 'error'; project.stage = 'Could not finish video'; project.error = rawMessage;
      addLog(project, `Error: ${rawMessage}`);
      console.error(`[Project ${id}]`, error);
    }
    await persist(project).catch(() => {});
  } finally {
    controllers.delete(id);
  }
}

async function finalizeProjectAfterRecognition(id: string) {
  const project = await readProject(id);
  const controller = controllers.get(id) || new AbortController();
  controllers.set(id, controller);
  const signal = controller.signal;
  const dir = projectDir(id);
  try {
    abortCheck(project, signal);
    const wavPath = path.join(dir, 'recitation.wav');
    const tfRaw = await fs.readFile(path.join(dir, 'tajweed-recognition.json'), 'utf8');
    const tfPayload = JSON.parse(tfRaw) as TajweedRecognitionInput;
    const speechRaw = await fs.readFile(path.join(dir, 'speech-intervals.json'), 'utf8').catch(() => '[]');
    let speechIntervals: Array<{ start: number; end: number }> = [];
    try {
      const parsed = JSON.parse(speechRaw);
      if (Array.isArray(parsed)) speechIntervals = parsed;
    } catch {}

    const sourcePath = project.sourcePath;
    if (!sourcePath || !fsSync.existsSync(sourcePath)) {
      throw new Error('The source video file is unavailable.');
    }
    const duration = project.duration || tfPayload.durationSec || 0;
    const width = project.sourceWidth || 1080;
    const height = project.sourceHeight || 1920;

    project.status = 'processing';
    project.stage = 'Identifying recited Surahs & Ayahs from TajweedFormer V4 output';
    project.progress = 45;
    addLog(project, `Matching ${tfPayload.words.length} TajweedFormer V4 phonetic word(s) against canonical Hafs Quran.`);
    await persist(project);

    const { segments: matchedAyahs, diagnostics: matchDiag } = matchTajweedRecognitionToQuran(
      tfPayload,
      quranIndex,
      speechIntervals,
    );
    await fs.writeFile(path.join(dir, 'tajweed-match-diagnostics.json'), JSON.stringify(matchDiag, null, 2), 'utf8').catch(() => {});

    if (!matchedAyahs.length) {
      throw new Error('TajweedFormer V4 analyzed the audio, but no canonical Hafs Ayah could be matched reliably. Try a clearer Quran recitation clip.');
    }

    const matchedSurahs = Array.from(new Set(matchedAyahs.map((m) => m.surah)));
    addLog(
      project,
      `TajweedFormer V4 matched ${matchedAyahs.length} Ayah segment(s) in Surah(s) ${matchedSurahs.join(', ')} (${matchDiag.matchedTfWordCount}/${matchDiag.tfWordCount} words, ${matchDiag.omittedWordsCount} omitted/verified, ${matchDiag.repeatedSegmentsCount} repeated).`,
    );

    abortCheck(project, signal);
    const hasMfaRuntime = isMfaRuntimeAvailable();
    project.stage = hasMfaRuntime
      ? 'MFA Quran Hafs is aligning words and phonemes'
      : 'Local phonetic Viterbi aligner is calibrating word boundaries';
    project.progress = 56;
    await persist(project);

    const { segments: alignedAyahs, report: cvReport } = await alignAndCrossValidateWithMfa({
      segments: matchedAyahs,
      quranIndex,
      wavPath,
      durationSec: duration,
      speechIntervals,
      signal,
      onProgress: (msg) => {
        addLog(project, msg);
        void persist(project).catch(() => {});
      },
    });
    await fs.writeFile(path.join(dir, 'mfa-cross-validation.json'), JSON.stringify(cvReport, null, 2), 'utf8').catch(() => {});

    project.alignmentSummary = {
      mfaProvider: cvReport.provider,
      matchedAyahsCount: alignedAyahs.length,
      alignedWordsCount: cvReport.alignedWordsCount,
      flaggedWordsCount: cvReport.flaggedWordsCount,
      avgLikelihoodPerFrame: cvReport.avgLikelihoodPerFrame,
      maxBoundaryDeltaMs: cvReport.maxBoundaryDeltaMs,
    };
    const isMfaProvider = cvReport.provider === 'tajweedformer-v4+mfa-quran-hafs';
    addLog(
      project,
      isMfaProvider
        ? `MFA Quran Hafs aligned ${cvReport.alignedWordsCount} canonical word(s) across ${cvReport.utteranceCount} utterance(s) (avg log-lik/frame ${cvReport.avgLikelihoodPerFrame}, ${cvReport.retriedUtterancesCount} retried, ${cvReport.flaggedWordsCount} flagged).`
        : `Local phonetic Viterbi aligned ${cvReport.alignedWordsCount} canonical word(s) across ${cvReport.utteranceCount} utterance(s) (MFA runtime not installed; ${cvReport.flaggedWordsCount} flagged).`,
    );

    abortCheck(project, signal);
    project.stage = 'Synchronizing canonical Arabic phrases & Mustafa Khattab English translation';
    project.progress = 68;
    await persist(project);

    const targetDims = computeRenderDimensions(width, height, project.backgroundMode);
    const recognized = await segmentAyahsIntoPhrases(alignedAyahs, quranIndex, {
      speechIntervals,
      translationAligner: getGeminiApiKey() ? alignQuranPhraseTranslationsWithGemini : undefined,
      renderWidth: targetDims.width,
      renderHeight: targetDims.height,
    });
    const phraseIntegrity = validateStoredProjectSegments(recognized, quranIndex);
    if (!phraseIntegrity.ok) {
      throw new Error(`Quran caption integrity validation failed; rendering stopped to prevent incorrect source text: ${phraseIntegrity.reason || 'unknown integrity error'}`);
    }
    project.recognizedAyahs = recognized;
    project.phraseAlignmentVersion = QURAN_PHRASE_ALIGNMENT_VERSION;
    project.phraseAlignmentWidth = targetDims.width;
    await fs.writeFile(path.join(dir, 'recognized-ayahs.json'), JSON.stringify(recognized, null, 2), 'utf8');
    const ayahCount = new Set(recognized.map((x) => `${x.surah}:${x.ayah}`)).size;
    addLog(project, `Prepared ${recognized.length} synchronized recitation-phrase caption(s) across ${ayahCount} Ayah(s) and ${matchedSurahs.length} Surah(s).`);
    await persist(project);

    abortCheck(project, signal);
    project.stage = project.backgroundMode === 'original'
      ? 'Rendering over the original video background'
      : project.backgroundMode === 'black-4-3'
        ? 'Rendering a clean 4:3 black background'
        : project.backgroundMode === 'black-3-2'
          ? 'Rendering a clean 3:2 black background'
          : project.backgroundMode === 'black-16-9'
            ? 'Rendering a clean 16:9 black background'
            : 'Rendering a clean 9:16 black background';
    project.progress = 78; addLog(project, 'Rendering the Quran Arabic text and supplied English translation.'); await persist(project);
    const outputPath = path.join(dir, 'Quran-Video.mp4');
    const renderSettings = sanitizeRenderSettings(project.renderSettings);
    const rendered = await renderQuranVideo({
      sourceVideo: sourcePath,
      outputVideo: outputPath,
      duration,
      width,
      height,
      backgroundMode: project.backgroundMode,
      segments: recognized,
      renderSettings,
      signal,
    });
    const stat = await fs.stat(outputPath);
    const validationReport = await validateRenderedProject({
      segments: recognized,
      index: quranIndex,
      duration,
      renderSettings,
      renderWidth: rendered.width,
      renderHeight: rendered.height,
      layoutReportPath: path.join(dir, 'layout-report.json'),
      speechIntervals,
      outputVideoPath: outputPath,
    });
    await fs.writeFile(path.join(dir, 'validation-report.json'), JSON.stringify(validationReport, null, 2), 'utf8').catch(() => {});
    for (const warning of validationReport.warnings) {
      addLog(project, `Validation notice: ${warning}`);
    }
    if (!validationReport.passed) {
      throw new Error(`Rendered video failed quality & sync verification: ${validationReport.issues.join(' | ')}`);
    }
    project.outputWidth = rendered.width; project.outputHeight = rendered.height;
    project.outputUrl = `/files/${encodeURIComponent(id)}/Quran-Video.mp4?v=${Date.now()}`;
    project.status = 'complete'; project.stage = 'Video ready'; project.progress = 100; project.error = undefined;
    addLog(
      project,
      `Finished MP4: ${rendered.width}×${rendered.height}, ${Math.round(stat.size / 1024 / 1024 * 10) / 10} MB. Aligned by ${isMfaProvider ? 'TajweedFormer V4 + MFA Quran Hafs' : 'TajweedFormer V4 + Local Phonetic Viterbi (MFA not installed)'}.`,
    );
    await persist(project);
  } catch (error) {
    const baseMessage = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined;
    const causeDetail = cause instanceof Error
      ? `${(cause as NodeJS.ErrnoException).code ? `[${(cause as NodeJS.ErrnoException).code}] ` : ''}${cause.message}`
      : cause ? String(cause) : '';
    const rawMessage = causeDetail ? `${baseMessage} (cause: ${causeDetail})` : baseMessage;
    if (signal.aborted || rawMessage.toLowerCase().includes('cancel')) {
      project.status = 'cancelled'; project.stage = 'Cancelled'; project.error = 'Processing was cancelled.';
      addLog(project, 'Processing cancelled.');
    } else {
      project.status = 'error'; project.stage = 'Could not finish video'; project.error = rawMessage;
      addLog(project, `Error: ${rawMessage}`);
      console.error(`[Project ${id}]`, error);
    }
    await persist(project).catch(() => {});
  } finally {
    controllers.delete(id);
  }
}

function pumpQueue() {
  while (running.size < 1 && queue.length) {
    const job = queue.shift()!;
    running.add(job.id);
    const runner = job.phase === 'finalize' ? finalizeProjectAfterRecognition(job.id) : prepareProjectAudio(job.id);
    void runner.finally(() => { running.delete(job.id); pumpQueue(); });
  }
}
function enqueue(id: string, phase: 'prepare' | 'finalize' = 'prepare') {
  if (!running.has(id) && !queue.some((q) => q.id === id)) {
    queue.push({ id, phase });
    pumpQueue();
  }
}

function auth(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!AUTH_TOKEN) return next();
  const header = String(req.headers.authorization || '');
  const query = typeof req.query.token === 'string' ? req.query.token : '';
  const candidate = header.startsWith('Bearer ') ? header.slice(7) : query;
  if (candidate !== AUTH_TOKEN) return res.status(401).json({ error: 'Authentication required.' });
  next();
}

const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 1 } });

function parseRenderSettingsField(raw: unknown): RenderSettings {
  if (!raw) return { ...DEFAULT_RENDER_SETTINGS };
  if (typeof raw === 'string') {
    try {
      return sanitizeRenderSettings(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_RENDER_SETTINGS };
    }
  }
  if (typeof raw === 'object') return sanitizeRenderSettings(raw as Partial<RenderSettings>);
  return { ...DEFAULT_RENDER_SETTINGS };
}

function normalizeUrlMatchKey(raw?: string): { exact: string; tiktokId?: string } {
  const cleaned = String(raw || '').trim();
  const base = cleaned.split('?')[0].replace(/\/+$/, '').toLowerCase();
  const tiktokMatch = cleaned.match(/tiktok\.com\/(?:@[^/]+\/video\/|v\/)(\d+)/i);
  return { exact: base, tiktokId: tiktokMatch?.[1] };
}

app.get('/fonts/arabic.ttf', (_req, res) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('font/otf');
  res.sendFile(path.join(ROOT, 'data/fonts/Quran-Arabic-DigitalKhatt.otf'));
});
app.get('/fonts/arabic.otf', (_req, res) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.type('font/otf');
  res.sendFile(path.join(ROOT, 'data/fonts/Quran-Arabic-DigitalKhatt.otf'));
});
app.get('/fonts/english.ttf', (_req, res) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(ROOT, 'data/fonts/English-Inter-Italic.ttf'));
});

let geminiHealthCache: { ok: boolean; checkedAt: number; error?: string } | null = null;
let tajweedHealthCache: { ok: boolean; checkedAt: number; sdkVersion?: string; error?: string } | null = null;
const HEALTH_CACHE_TTL_MS = 60_000;

async function checkGeminiRuntimeReady(forceRefresh = false): Promise<{ ok: boolean; error?: string }> {
  const apiKey = getGeminiApiKey();
  if (!apiKey) return { ok: false, error: 'GEMINI_API_KEY is not configured.' };
  const nowMs = Date.now();
  if (!forceRefresh && geminiHealthCache && nowMs - geminiHealthCache.checkedAt < HEALTH_CACHE_TTL_MS) {
    return { ok: geminiHealthCache.ok, error: geminiHealthCache.error };
  }
  try {
    const ai = createGeminiClient(apiKey);
    const pager = await Promise.race([
      ai.models.list({ config: { pageSize: 1 } }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Gemini API probe timed out')), 5000)),
    ]);
    const hasEntry = Boolean(pager?.page?.length || pager);
    geminiHealthCache = { ok: hasEntry, checkedAt: Date.now() };
    return { ok: hasEntry };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    geminiHealthCache = { ok: false, checkedAt: Date.now(), error };
    return { ok: false, error };
  }
}

async function checkTajweedFormerRuntimeReady(forceRefresh = false): Promise<{ ok: boolean; sdkVersion?: string; error?: string }> {
  const pkgPath = path.join(ROOT, 'node_modules/@quran-lab/tajweedformer/package.json');
  if (!fsSync.existsSync(pkgPath)) {
    return { ok: false, error: '@quran-lab/tajweedformer package is not installed.' };
  }
  let sdkVersion = 'unknown';
  try {
    sdkVersion = String(JSON.parse(fsSync.readFileSync(pkgPath, 'utf8')).version || 'unknown');
  } catch {}
  const qlKey = getQuranLabKey();
  if (!qlKey.startsWith('qlk_')) {
    return { ok: false, sdkVersion, error: 'VITE_QURANLAB_KEY is not configured.' };
  }
  const nowMs = Date.now();
  if (!forceRefresh && tajweedHealthCache && nowMs - tajweedHealthCache.checkedAt < HEALTH_CACHE_TTL_MS) {
    return { ok: tajweedHealthCache.ok, sdkVersion, error: tajweedHealthCache.error };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch('https://web.quranlab.ai/4/loader.js', {
      method: 'HEAD',
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    const ok = res.ok;
    tajweedHealthCache = {
      ok,
      sdkVersion,
      checkedAt: Date.now(),
      error: ok ? undefined : `Quran Lab loader HTTP ${res.status}`,
    };
    return { ok, sdkVersion, error: tajweedHealthCache.error };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    tajweedHealthCache = { ok: false, sdkVersion, checkedAt: Date.now(), error };
    return { ok: false, sdkVersion, error };
  }
}

app.get('/api/health', async (req, res) => {
  const forceRefresh = req.query.fresh === '1' || req.query.probe === '1';
  const [mfa, geminiCheck, tajweedCheck] = await Promise.all([
    getMfaHealth(),
    checkGeminiRuntimeReady(forceRefresh),
    checkTajweedFormerRuntimeReady(forceRefresh),
  ]);
  const nodePythonCommunicationReady = Boolean(
    mfa.ok && mfa.mode === 'local' && typeof mfa.mfaVersion === 'string' && mfa.mfaVersion.length > 0,
  );
  const mfaModelLoaded = Boolean(mfa.ok && mfa.modelLoaded && (mfa.phoneCount ?? 0) > 0);
  const mfaDictionaryReady = Boolean(mfa.ok && (mfa.dictionaryEntries ?? 0) >= 19000);
  const mfaReady = Boolean(nodePythonCommunicationReady && mfaModelLoaded && mfaDictionaryReady);
  const geminiReady = Boolean(geminiCheck.ok);
  const tajweedFormerReady = Boolean(tajweedCheck.ok);
  const quranArabicFont = fsSync.existsSync(path.join(ROOT, 'data/fonts/Quran-Arabic-DigitalKhatt.otf'));
  const quranEnglishFont = fsSync.existsSync(path.join(ROOT, 'data/fonts/English-Inter-Italic.ttf'));
  const ffmpegReady = spawnSync(resolveBinary('ffmpeg'), ['-version'], { stdio: 'ignore' }).status === 0;
  const dualModelPipelineReady = Boolean(tajweedFormerReady && mfaReady && quranIndex.verses.length === 6236);
  const productionReady = Boolean(
    geminiReady &&
    tajweedFormerReady &&
    mfaReady &&
    mfaModelLoaded &&
    mfaDictionaryReady &&
    nodePythonCommunicationReady &&
    dualModelPipelineReady &&
    quranArabicFont &&
    quranEnglishFont &&
    ffmpegReady,
  );
  res.json({
    ok: true,
    geminiReady,
    tajweedFormerReady,
    mfaReady,
    mfaModelLoaded,
    mfaDictionaryReady,
    nodePythonCommunicationReady,
    dualModelPipelineReady,
    productionReady,
    mfa,
    gemini: geminiCheck,
    tajweedFormer: tajweedCheck,
    geminiConfigured: Boolean(getGeminiApiKey()),
    quranAyahs: quranIndex.verses.length,
    quranArabicFont,
    quranEnglishFont,
    ffmpegReady,
  });
});
app.get('/api/models/status', auth, async (_req, res) => {
  await discoverFreeGeminiModels().catch(() => []);
  res.json(getModelStatus());
});
app.post('/api/models/probe', auth, async (_req, res) => {
  const candidates = await getAdaptiveModelCandidates('text');
  const results = [];
  for (let i = 0; i < Math.min(candidates.length, 12); i += 4) {
    const wave = await Promise.all(candidates.slice(i, i + 4).map((m) => pingModel(m, 6_000)));
    results.push(...wave);
  }
  res.json({ probed: results, status: getModelStatus() });
});
app.get('/api/quran/summary', auth, (_req, res) => res.json({ surahs: 114, ayahs: quranIndex.verses.length, translation: 'Mustafa Khattab 2018', narration: 'Hafs (standard Quran database supplied)' }));
app.get('/api/quran/surahs', auth, (_req, res) => {
  const map = new Map<number, { surah: number; name: string; verseCount: number }>();
  for (const v of quranIndex.verses) {
    const existing = map.get(v.surah);
    if (existing) {
      existing.verseCount += 1;
    } else {
      map.set(v.surah, { surah: v.surah, name: v.surahName, verseCount: 1 });
    }
  }
  res.json([...map.values()].sort((a, b) => a.surah - b.surah));
});
app.get('/api/quran/ayah', auth, (req, res) => {
  const surah = Number(req.query.surah);
  const ayah = Number(req.query.ayah);
  if (!Number.isInteger(surah) || !Number.isInteger(ayah) || surah < 1 || ayah < 1) {
    res.status(400).json({ error: 'Valid surah and ayah integers are required.' });
    return;
  }
  const verse = quranIndex.byRef.get(`${surah}:${ayah}`);
  if (!verse) {
    res.status(404).json({ error: `Ayah ${surah}:${ayah} not found.` });
    return;
  }
  res.json({
    surah: verse.surah,
    ayah: verse.ayah,
    surahName: verse.surahName,
    arabic: verse.arabic,
    english: verse.english,
  });
});
app.get('/api/projects', auth, async (_req, res) => res.json((await listProjects()).map(serializeProject)));
app.get('/api/projects/:id', auth, async (req, res) => { try { res.json(serializeProject(await readProject(String(req.params.id)))); } catch { res.status(404).json({ error: 'Project not found.' }); } });

const ALLOWED_VIDEO_EXT_RE = /\.(mp4|mov|m4v|webm|mkv|avi)$/i;
const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

interface ChunkUploadMeta {
  uploadId: string;
  filename: string;
  expectedSize: number;
  receivedBytes: number;
  createdAt: string;
}

function getChunkUploadPaths(uploadId: string) {
  if (!/^[a-f0-9]{20,40}$/i.test(uploadId)) {
    throw new Error('Invalid upload identifier.');
  }
  const dir = path.resolve(CHUNK_UPLOAD_DIR, uploadId);
  if (!dir.startsWith(`${path.resolve(CHUNK_UPLOAD_DIR)}${path.sep}`)) {
    throw new Error('Invalid upload path.');
  }
  return {
    dir,
    metaPath: path.join(dir, 'meta.json'),
    partPath: path.join(dir, 'part.bin'),
  };
}

async function consumeChunkUpload(uploadId: string, destDir: string): Promise<{ sourcePath: string; sourceName: string }> {
  const { dir, metaPath, partPath } = getChunkUploadPaths(uploadId);
  let meta: ChunkUploadMeta;
  try {
    meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as ChunkUploadMeta;
  } catch {
    throw new Error('Uploaded video session was not found or expired. Please upload the video again.');
  }
  if (!meta.filename || !ALLOWED_VIDEO_EXT_RE.test(meta.filename)) {
    throw new Error('Upload an MP4, MOV, M4V, WebM, MKV or AVI video.');
  }
  const stat = await fs.stat(partPath).catch(() => null);
  if (!stat || !stat.isFile() || stat.size <= 0) {
    throw new Error('Uploaded video file is empty or incomplete.');
  }
  if (meta.expectedSize > 0 && stat.size !== meta.expectedSize) {
    throw new Error(`Uploaded video is incomplete (${stat.size} of ${meta.expectedSize} bytes received). Please try uploading again.`);
  }
  const ext = path.extname(meta.filename).toLowerCase() || '.mp4';
  const sourcePath = path.join(destDir, `source${ext}`);
  await fs.rename(partPath, sourcePath).catch(async () => {
    await fs.copyFile(partPath, sourcePath);
    await fs.unlink(partPath).catch(() => {});
  });
  await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  return { sourcePath, sourceName: meta.filename };
}

app.post('/api/uploads/init', auth, async (req, res) => {
  try {
    const filename = typeof req.body?.filename === 'string' ? path.basename(req.body.filename.trim()) : '';
    const size = Number(req.body?.size);
    if (!filename || !ALLOWED_VIDEO_EXT_RE.test(filename)) {
      throw new Error('Upload an MP4, MOV, M4V, WebM, MKV or AVI video.');
    }
    if (!Number.isFinite(size) || size <= 0) {
      throw new Error('The selected video file is empty or unreadable.');
    }
    const maxBytes = MAX_UPLOAD_MB * 1024 * 1024;
    if (size > maxBytes) {
      throw new Error(`Video exceeds the ${MAX_UPLOAD_MB} MB upload limit.`);
    }
    const uploadId = randomUUID().replace(/-/g, '');
    const { dir, metaPath, partPath } = getChunkUploadPaths(uploadId);
    await fs.mkdir(dir, { recursive: true });
    const meta: ChunkUploadMeta = {
      uploadId,
      filename,
      expectedSize: Math.round(size),
      receivedBytes: 0,
      createdAt: now(),
    };
    await Promise.all([
      fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8'),
      fs.writeFile(partPath, Buffer.alloc(0)),
    ]);
    res.status(201).json({ uploadId, chunkSizeBytes: UPLOAD_CHUNK_BYTES, maxUploadMb: MAX_UPLOAD_MB });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not initialize chunked upload.' });
  }
});

app.post('/api/uploads/:uploadId/chunk', auth, express.raw({ type: 'application/octet-stream', limit: '16mb' }), async (req, res) => {
  try {
    const { metaPath, partPath } = getChunkUploadPaths(String(req.params.uploadId));
    const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (buf.length === 0) {
      throw new Error('Empty upload chunk received.');
    }
    let meta: ChunkUploadMeta;
    try {
      meta = JSON.parse(await fs.readFile(metaPath, 'utf8')) as ChunkUploadMeta;
    } catch {
      return res.status(404).json({ error: 'Upload session not found.' });
    }
    const offsetParam = req.query.offset !== undefined ? Number(req.query.offset) : meta.receivedBytes;
    if (!Number.isInteger(offsetParam) || offsetParam < 0) {
      throw new Error('Invalid chunk byte offset.');
    }
    const maxBytes = MAX_UPLOAD_MB * 1024 * 1024;
    if (offsetParam !== meta.receivedBytes) {
      return res.status(409).json({
        error: `Chunk offset mismatch (expected ${meta.receivedBytes}, got ${offsetParam}).`,
        receivedBytes: meta.receivedBytes,
      });
    }
    if (meta.receivedBytes + buf.length > maxBytes || (meta.expectedSize > 0 && meta.receivedBytes + buf.length > meta.expectedSize)) {
      return res.status(413).json({ error: 'Uploaded data exceeds expected video file size or limit.' });
    }
    await fs.appendFile(partPath, buf);
    meta.receivedBytes += buf.length;
    await fs.writeFile(metaPath, JSON.stringify(meta, null, 2), 'utf8');
    res.json({ ok: true, uploadId: meta.uploadId, receivedBytes: meta.receivedBytes, expectedSize: meta.expectedSize });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not store upload chunk.' });
  }
});

app.post('/api/projects', auth, upload.single('video'), async (req, res) => {
  try {
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const uploadId = typeof req.body?.uploadId === 'string' ? req.body.uploadId.trim() : '';
    if (!req.file && !uploadId && !url) throw new Error('Paste a social-media link or upload a video.');
    if (req.file && !ALLOWED_VIDEO_EXT_RE.test(req.file.originalname)) throw new Error('Upload an MP4, MOV, M4V, WebM, MKV or AVI video.');
    if (req.file && req.file.size <= 0) throw new Error('The uploaded video file is empty.');
    const backgroundMode: ProjectState['backgroundMode'] = req.body.backgroundMode === 'black-4-3' || req.body.backgroundMode === 'black-16-9' || req.body.backgroundMode === 'black-3-2' || req.body.backgroundMode === 'black' ? req.body.backgroundMode : 'original';
    const renderSettings = parseRenderSettingsField(req.body.renderSettings);
    const id = randomUUID().replace(/-/g, '');
    const dir = projectDir(id);
    await fs.mkdir(dir, { recursive: true });
    let sourcePath: string | undefined;
    let sourceName = req.file?.originalname || url.split('?')[0].split('/').pop() || 'social-video';
    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase() || '.mp4';
      sourcePath = path.join(dir, `source${ext}`);
      await fs.copyFile(req.file.path, sourcePath);
      await fs.unlink(req.file.path).catch(() => {});
    } else if (uploadId) {
      const consumed = await consumeChunkUpload(uploadId, dir);
      sourcePath = consumed.sourcePath;
      sourceName = consumed.sourceName;
    }
    const project: ProjectState = {
      id, name: safeName(sourceName.replace(/\.[^.]+$/, '') || 'quran-video'),
      status: 'queued', stage: 'Waiting to process', progress: 0,
      createdAt: now(), updatedAt: now(), sourceName, sourceUrl: url || undefined,
      sourcePath, backgroundMode, renderSettings, logs: [],
    };
    addLog(project, `Job created with ${backgroundMode === 'original' ? 'original background' : backgroundMode === 'black-4-3' ? 'black 4:3 background (1280×960)' : backgroundMode === 'black-3-2' ? 'black 3:2 background (1440×960)' : backgroundMode === 'black-16-9' ? 'black 16:9 background (1920×1080)' : 'black 9:16 background (1080×1920)'}.`);
    await persist(project);
    enqueue(id);
    res.status(202).json(serializeProject(project));
  } catch (error) {
    if (req.file) await fs.unlink(req.file.path).catch(() => {});
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not create the project.' });
  }
});

app.post('/api/studio/prepare', auth, upload.single('video'), async (req, res) => {
  try {
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const uploadId = typeof req.body?.uploadId === 'string' ? req.body.uploadId.trim() : '';
    if (!req.file && !uploadId && !url) throw new Error('Paste a social-media link or upload a video.');
    if (req.file && !ALLOWED_VIDEO_EXT_RE.test(req.file.originalname)) throw new Error('Upload an MP4, MOV, M4V, WebM, MKV or AVI video.');
    if (req.file && req.file.size <= 0) throw new Error('The uploaded video file is empty.');
    const backgroundMode: ProjectState['backgroundMode'] = req.body.backgroundMode === 'black-4-3' || req.body.backgroundMode === 'black-16-9' || req.body.backgroundMode === 'black-3-2' || req.body.backgroundMode === 'black' ? req.body.backgroundMode : 'original';
    const renderSettings = parseRenderSettingsField(req.body.renderSettings);

    if (url && !req.file && !uploadId) {
      const targetKey = normalizeUrlMatchKey(url);
      const existingList = await listProjects();
      const matched = existingList.find((item) => {
        if (!item.sourcePath || !fsSync.existsSync(item.sourcePath)) return false;
        const itemKey = normalizeUrlMatchKey(item.sourceUrl);
        if (itemKey.exact && itemKey.exact === targetKey.exact) return true;
        if (targetKey.tiktokId && itemKey.tiktokId && targetKey.tiktokId === itemKey.tiktokId) return true;
        return false;
      });
      if (matched) {
        return res.json({ reused: true, project: serializeProject(matched) });
      }
    }

    const id = randomUUID().replace(/-/g, '');
    const dir = projectDir(id);
    await fs.mkdir(dir, { recursive: true });
    let sourcePath: string | undefined;
    let sourceName = req.file?.originalname || url.split('?')[0].split('/').pop() || 'social-video';
    if (req.file) {
      const ext = path.extname(req.file.originalname).toLowerCase() || '.mp4';
      sourcePath = path.join(dir, `source${ext}`);
      await fs.copyFile(req.file.path, sourcePath);
      await fs.unlink(req.file.path).catch(() => {});
    } else if (uploadId) {
      const consumed = await consumeChunkUpload(uploadId, dir);
      sourcePath = consumed.sourcePath;
      sourceName = consumed.sourceName;
    }
    const project: ProjectState = {
      id, name: safeName(sourceName.replace(/\.[^.]+$/, '') || 'quran-video'),
      status: 'queued', stage: 'Waiting to process', progress: 0,
      createdAt: now(), updatedAt: now(), sourceName, sourceUrl: url || undefined,
      sourcePath, backgroundMode, renderSettings, logs: [],
    };
    addLog(project, 'Loaded into Testing Studio and queued for verse alignment.');
    await persist(project);
    enqueue(id);
    res.status(202).json({ reused: false, project: serializeProject(project) });
  } catch (error) {
    if (req.file) await fs.unlink(req.file.path).catch(() => {});
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not prepare video in Studio.' });
  }
});

const TajweedRecognitionSchema = z.object({
  text: z.string().max(250_000),
  durationSec: z.number().positive().max(MAX_VIDEO_SECONDS + 120).optional(),
  modelVersion: z.string().max(64).optional(),
  context: z.string().max(512).optional(),
  words: z.array(z.object({
    index: z.number().int().nonnegative().optional(),
    text: z.string().min(1).max(4000),
    firstMs: z.number().min(0),
    lastMs: z.number().min(0),
    confidence: z.number().nullable().optional(),
    tokens: z.array(z.object({
      id: z.number().int().nonnegative().optional(),
      name: z.string().min(1).max(32),
      firstMs: z.number().min(0),
      peakMs: z.number().min(0).optional(),
      lastMs: z.number().min(0),
      confidence: z.number().nullable().optional(),
    })).optional(),
  })).min(1).max(16000),
});

app.post('/api/projects/:id/recognize', auth, express.json({ limit: '16mb' }), async (req, res) => {
  try {
    const project = await readProject(String(req.params.id));
    if (project.status === 'cancelled') throw new Error('This project was cancelled.');
    if (running.has(project.id)) throw new Error('This project is already being processed.');
    const parsed = TajweedRecognitionSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      const issuePath = firstIssue?.path?.length ? `${firstIssue.path.join('.')}: ` : '';
      throw new Error(`Invalid TajweedFormer recognition payload: ${issuePath}${firstIssue?.message || 'validation failed'}`);
    }
    const dir = projectDir(project.id);
    const wavPath = path.join(dir, 'recitation.wav');
    if (!fsSync.existsSync(wavPath)) {
      throw new Error('Extracted audio recitation.wav is missing for this project.');
    }

    await fs.writeFile(path.join(dir, 'tajweed-recognition.json'), JSON.stringify(parsed.data, null, 2), 'utf8');
    project.transcript = parsed.data.text;
    project.recognitionProvider = parsed.data.modelVersion
      ? `tajweedformer-${parsed.data.modelVersion}`
      : 'tajweedformer-v4';
    const hasMfaRuntime = isMfaRuntimeAvailable();
    project.status = 'processing';
    project.stage = hasMfaRuntime
      ? 'Queued for canonical Quran matching & MFA alignment'
      : 'Queued for canonical Quran matching & local forced alignment';
    project.progress = 38;
    addLog(
      project,
      `Received TajweedFormer V4 output (${parsed.data.words.length} phonetic words). Starting canonical matching + ${hasMfaRuntime ? 'MFA Quran Hafs' : 'local phonetic Viterbi'} alignment.`,
    );
    await persist(project);
    enqueue(project.id, 'finalize');
    res.status(202).json(serializeProject(project));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not accept TajweedFormer recognition.' });
  }
});

app.post('/api/projects/:id/recognition-failed', auth, async (req, res) => {
  try {
    const project = await readProject(String(req.params.id));
    if (project.status === 'complete' || project.status === 'cancelled') {
      return res.json(serializeProject(project));
    }
    const reason = typeof req.body?.error === 'string' && req.body.error.trim()
      ? req.body.error.trim().slice(0, 600)
      : 'TajweedFormer V4 browser recognition failed.';
    project.status = 'error';
    project.stage = 'Recitation analysis failed';
    project.error = reason;
    addLog(project, `Browser recognition error: ${reason}`);
    await persist(project);
    res.json(serializeProject(project));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not record recognition failure.' });
  }
});

app.post('/api/projects/:id/retry-recognition', auth, async (req, res) => {
  try {
    const project = await readProject(String(req.params.id));
    if (project.status === 'cancelled') {
      throw new Error('This project was cancelled.');
    }
    if (running.has(project.id) || project.status === 'processing' || project.status === 'queued') {
      throw new Error('This project is already being processed.');
    }
    const wavPath = path.join(projectDir(project.id), 'recitation.wav');
    if (!fsSync.existsSync(wavPath)) {
      throw new Error('Extracted audio recitation.wav is missing. Please re-submit the video.');
    }
    project.status = 'awaiting_recognition';
    project.stage = 'Ready for TajweedFormer V4 recitation analysis';
    project.progress = 28;
    project.error = undefined;
    addLog(project, 'Retrying TajweedFormer V4 on-device recitation analysis.');
    await persist(project);
    res.json(serializeProject(project));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not retry recitation analysis.' });
  }
});

async function resolveProjectSegments(
  project: ProjectState,
  options: {
    forceRealign?: boolean;
    useGemini?: boolean;
    backgroundMode?: 'original' | 'black' | 'black-16-9' | 'black-3-2' | 'black-4-3';
    sourceWidth?: number;
    sourceHeight?: number;
  } = {},
): Promise<QuranAyahSegment[]> {
  const dir = projectDir(project.id);
  const targetMode = options.backgroundMode ?? project.backgroundMode;
  const srcWidth = options.sourceWidth ?? project.sourceWidth ?? 1080;
  const srcHeight = options.sourceHeight ?? project.sourceHeight ?? 1920;
  const targetDims = computeRenderDimensions(srcWidth, srcHeight, targetMode);
  const previousDims = project.outputWidth && project.outputHeight
    ? { width: project.outputWidth, height: project.outputHeight }
    : computeRenderDimensions(srcWidth, srcHeight, project.backgroundMode);
  const aspectWidthChanged = targetDims.width !== (project.phraseAlignmentWidth ?? previousDims.width);

  const hasPreservedManualSegments = (project.captionsEdited === true || project.isTemplate === true)
    && Array.isArray(project.recognizedAyahs)
    && project.recognizedAyahs.length > 0;
  if (options.forceRealign !== true && hasPreservedManualSegments) {
    return project.recognizedAyahs!;
  }

  const cacheVersionMatches = project.phraseAlignmentVersion === QURAN_PHRASE_ALIGNMENT_VERSION;
  let segments: QuranAyahSegment[] = cacheVersionMatches && Array.isArray(project.recognizedAyahs)
    ? project.recognizedAyahs
    : [];

  if (cacheVersionMatches && !segments.length) {
    const savedPath = path.join(dir, 'recognized-ayahs.json');
    const saved = await fs.readFile(savedPath, 'utf8').catch(() => '');
    if (saved) {
      try { segments = JSON.parse(saved) as QuranAyahSegment[]; }
      catch { segments = []; }
    }
  }

  const cachedIntegrity = segments.length ? validateStoredProjectSegments(segments, quranIndex) : { ok: false, reason: 'missing or outdated phrase cache' };
  const mustRebuild = options.forceRealign === true || !cacheVersionMatches || !cachedIntegrity.ok || aspectWidthChanged;
  if (!mustRebuild) return segments;

  const speechRaw = await fs.readFile(path.join(dir, 'speech-intervals.json'), 'utf8').catch(() => '');
  let speechIntervals: Array<{ start: number; end: number }> = [];
  if (speechRaw) {
    try {
      const parsed = JSON.parse(speechRaw);
      if (Array.isArray(parsed)) speechIntervals = parsed;
    } catch {}
  }

  const useGeminiAligner = options.useGemini ?? Boolean(getGeminiApiKey());
  const translationAligner = useGeminiAligner && getGeminiApiKey() ? alignQuranPhraseTranslationsWithGemini : undefined;
  const tfRaw = await fs.readFile(path.join(dir, 'tajweed-recognition.json'), 'utf8').catch(() => '');
  const wavPath = path.join(dir, 'recitation.wav');

  if (tfRaw && fsSync.existsSync(wavPath)) {
    const tfPayload = JSON.parse(tfRaw) as TajweedRecognitionInput;
    const { segments: matched } = matchTajweedRecognitionToQuran(tfPayload, quranIndex, speechIntervals);
    if (!matched.length) {
      throw new Error('Could not match canonical Quranic Ayahs from saved TajweedFormer output.');
    }
    const { segments: aligned } = await alignAndCrossValidateWithMfa({
      segments: matched,
      quranIndex,
      wavPath,
      durationSec: project.duration || tfPayload.durationSec || 60,
      speechIntervals,
    });
    segments = await segmentAyahsIntoPhrases(aligned, quranIndex, {
      useGemini: useGeminiAligner,
      speechIntervals,
      translationAligner,
      renderWidth: targetDims.width,
      renderHeight: targetDims.height,
    });
  } else {
    const wordsRaw = await fs.readFile(path.join(dir, 'timed-words.json'), 'utf8').catch(() => '');
    if (!wordsRaw) {
      throw new Error('The saved subtitle alignment is unavailable. Reprocess the source video with TajweedFormer V4 + MFA Quran Hafs.');
    }
    const timedWords = JSON.parse(wordsRaw) as TimedWord[];
    const localMatched = matchTimedTranscript(timedWords, quranIndex);
    const recovered = recoverOpeningAndSpeechContinuity(localMatched, timedWords, speechIntervals, quranIndex);
    if (!recovered.length) {
      throw new Error('Could not rebuild subtitle alignment from saved timed words. Reprocess the source video.');
    }
    const pcmSamples = fsSync.existsSync(wavPath) ? await decodePcm16kMono(wavPath).catch(() => null) : null;
    const alignedRecovered = pcmSamples
      ? alignMatchedAyahSegmentsToAudio(recovered, quranIndex, pcmSamples, 16000, speechIntervals)
      : recovered;
    segments = await segmentAyahsIntoPhrases(alignedRecovered, quranIndex, {
      useGemini: useGeminiAligner,
      speechIntervals,
      translationAligner,
      renderWidth: targetDims.width,
      renderHeight: targetDims.height,
    });
  }

  const rebuiltIntegrity = validateStoredProjectSegments(segments, quranIndex);
  if (!rebuiltIntegrity.ok) {
    throw new Error(`Rebuilt Quran caption integrity validation failed; rendering stopped to prevent incorrect source text: ${rebuiltIntegrity.reason || 'unknown integrity error'}`);
  }

  project.recognizedAyahs = segments;
  project.phraseAlignmentVersion = QURAN_PHRASE_ALIGNMENT_VERSION;
  project.phraseAlignmentWidth = targetDims.width;
  await fs.writeFile(path.join(dir, 'recognized-ayahs.json'), JSON.stringify(segments, null, 2), 'utf8');
  addLog(project, `Rebuilt ${segments.length} synchronized recitation-phrase caption(s) using alignment version ${QURAN_PHRASE_ALIGNMENT_VERSION} (${targetDims.width}×${targetDims.height}).`);
  await persist(project);
  return segments;
}

app.post('/api/projects/:id/test-clip', auth, async (req, res) => {
  try {
    const project = await readProject(String(req.params.id));
    if (!project.sourcePath || !fsSync.existsSync(project.sourcePath)) {
      throw new Error('The original source video file is not available for testing.');
    }
    let width = project.sourceWidth;
    let height = project.sourceHeight;
    let duration = project.duration;
    if (!width || !height || !duration) {
      const media = await probeVideo(project.sourcePath);
      width = media.width;
      height = media.height;
      duration = media.duration;
      project.sourceWidth = width;
      project.sourceHeight = height;
      project.duration = duration;
    }

    const backgroundMode: ProjectState['backgroundMode'] = req.body.backgroundMode === 'black-4-3' || req.body.backgroundMode === 'black-16-9' || req.body.backgroundMode === 'black-3-2' || req.body.backgroundMode === 'black' || req.body.backgroundMode === 'original' ? req.body.backgroundMode : project.backgroundMode;
    const settings = sanitizeRenderSettings({ ...project.renderSettings, ...(req.body.renderSettings || {}) });
    const clipStart = Number.isFinite(Number(req.body.clipStart)) ? Number(req.body.clipStart) : 0;
    const clipDuration = Number.isFinite(Number(req.body.clipDuration)) ? Number(req.body.clipDuration) : 8;

    const segments = await resolveProjectSegments(project, {
      forceRealign: req.body.realign === true,
      backgroundMode,
      sourceWidth: width,
      sourceHeight: height,
    });

    const testOut = path.join(projectDir(project.id), 'test-preview.mp4');
    const rendered = await renderQuranTestClip({
      sourceVideo: project.sourcePath,
      outputVideo: testOut,
      totalDuration: duration,
      width,
      height,
      clipStart,
      clipDuration,
      backgroundMode,
      segments,
      renderSettings: settings,
    });

    res.json({
      previewUrl: `/files/${encodeURIComponent(project.id)}/test-preview.mp4?t=${Date.now()}`,
      clipStart: rendered.clipStart,
      clipDuration: rendered.clipDuration,
      width: rendered.width,
      height: rendered.height,
      settings: rendered.settings,
    });
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not render the test clip.' });
  }
});

const editableSegmentSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  surah: z.coerce.number().int().min(1).max(114).default(1),
  ayah: z.coerce.number().int().min(1).max(286).default(1),
  start: z.coerce.number().finite().min(0),
  end: z.coerce.number().finite().min(0),
  arabic: z.string().max(1500),
  english: z.string().max(1500).default(''),
  isAyahEnd: z.boolean().optional(),
  confidence: z.coerce.number().finite().min(0).max(1).optional(),
  source: z.enum(['transcript-alignment', 'gemini-audio']).optional(),
});

function sanitizeEditedSegments(rawSegments: unknown, maxDuration?: number): QuranAyahSegment[] {
  const parsed = z.array(editableSegmentSchema).min(1).max(500).safeParse(rawSegments);
  if (!parsed.success) {
    throw new Error('Please provide at least one valid caption with valid start and end times.');
  }
  const upperBound = Number.isFinite(maxDuration) && (maxDuration as number) > 0
    ? Number((maxDuration as number).toFixed(3))
    : undefined;
  const cleaned: QuranAyahSegment[] = parsed.data.map((seg, idx) => {
    const arabic = seg.arabic.trim();
    const english = seg.english.trim();
    if (!arabic && !english) {
      throw new Error(`Caption #${idx + 1} needs Arabic or English text.`);
    }
    let start = Number(Math.max(0, seg.start).toFixed(3));
    let end = Number(Math.max(0, seg.end).toFixed(3));
    if (upperBound !== undefined) {
      start = Math.min(start, Math.max(0, Number((upperBound - 0.05).toFixed(3))));
      end = Math.min(end, upperBound);
    }
    if (end <= start) {
      throw new Error(`Caption #${idx + 1} end time (${end.toFixed(2)}s) must be after its start time (${start.toFixed(2)}s).`);
    }
    return {
      id: seg.id?.trim() || `edited-${Date.now()}-${idx}`,
      surah: seg.surah,
      ayah: seg.ayah,
      start,
      end,
      arabic,
      english,
      isAyahEnd: seg.isAyahEnd === true,
      confidence: seg.confidence ?? 1,
      source: seg.source ?? 'transcript-alignment',
    };
  });
  cleaned.sort((a, b) => a.start - b.start || a.end - b.end);
  return cleaned;
}

async function resolveYasinTemplateAsset(): Promise<string> {
  const candidates = [
    path.join(ROOT, 'public', YASIN_TEMPLATE_ASSET_FILENAME),
    path.join(CLIENT_DIST, YASIN_TEMPLATE_ASSET_FILENAME),
  ];
  for (const candidate of candidates) {
    if (fsSync.existsSync(candidate)) return candidate;
  }
  throw new Error('The built-in Yasin template video file is missing.');
}

async function writeYasinTemplateToProject(id: string, options: { isTemplate: boolean; sourceName: string; name: string }): Promise<ProjectState> {
  const assetPath = await resolveYasinTemplateAsset();
  const dir = projectDir(id);
  await fs.mkdir(dir, { recursive: true });
  const sourcePath = path.join(dir, 'source.mp4');
  const outputPath = path.join(dir, 'Quran-Video.mp4');
  await fs.copyFile(assetPath, sourcePath);
  await fs.copyFile(assetPath, outputPath);
  const segments = buildYasinTemplateSegments();
  await fs.writeFile(path.join(dir, 'recognized-ayahs.json'), JSON.stringify(segments, null, 2), 'utf8');
  const timestamp = now();
  const project: ProjectState = {
    id,
    name: options.name,
    status: 'complete',
    stage: 'Template ready to edit',
    progress: 100,
    createdAt: timestamp,
    updatedAt: timestamp,
    sourceName: options.sourceName,
    sourcePath,
    backgroundMode: 'black-4-3',
    renderSettings: sanitizeRenderSettings(YASIN_TEMPLATE_RENDER_SETTINGS),
    sourceWidth: YASIN_TEMPLATE_WIDTH,
    sourceHeight: YASIN_TEMPLATE_HEIGHT,
    outputWidth: YASIN_TEMPLATE_WIDTH,
    outputHeight: YASIN_TEMPLATE_HEIGHT,
    duration: YASIN_TEMPLATE_DURATION_SEC,
    recognitionProvider: 'Verified Template',
    recognizedAyahs: segments,
    phraseAlignmentVersion: QURAN_PHRASE_ALIGNMENT_VERSION,
    phraseAlignmentWidth: YASIN_TEMPLATE_WIDTH,
    isTemplate: options.isTemplate ? true : undefined,
    captionsEdited: true,
    outputUrl: `/files/${encodeURIComponent(id)}/Quran-Video.mp4?v=${Date.now()}`,
    logs: [`[${new Date().toLocaleTimeString()}] Loaded Surah Yasin 36:59–65 fixed template (${segments.length} synced captions).`],
  };
  await persist(project);
  return project;
}

async function ensureYasinTemplateProject(options: { reset?: boolean } = {}): Promise<ProjectState | null> {
  try {
    if (!options.reset) {
      const existing = await readProject(YASIN_TEMPLATE_PROJECT_ID).catch(() => null);
      if (
        existing &&
        existing.sourcePath &&
        fsSync.existsSync(existing.sourcePath) &&
        fsSync.existsSync(path.join(projectDir(YASIN_TEMPLATE_PROJECT_ID), 'Quran-Video.mp4'))
      ) {
        return existing;
      }
    }
    return await writeYasinTemplateToProject(YASIN_TEMPLATE_PROJECT_ID, {
      isTemplate: true,
      name: YASIN_TEMPLATE_NAME,
      sourceName: YASIN_TEMPLATE_SOURCE_NAME,
    });
  } catch (err) {
    console.warn('[Template] Could not seed Yasin template:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

app.post('/api/templates/yasin', auth, async (req, res) => {
  try {
    const mode = req.body?.mode === 'copy' ? 'copy' : req.body?.mode === 'reset' ? 'reset' : 'open';
    if (mode === 'copy') {
      const id = randomUUID().replace(/-/g, '');
      const project = await writeYasinTemplateToProject(id, {
        isTemplate: false,
        name: `${YASIN_TEMPLATE_NAME}-Copy`,
        sourceName: 'Surah Yasin 36:59–65 (Editable Copy)',
      });
      res.status(201).json(serializeProject(project));
      return;
    }
    const project = await ensureYasinTemplateProject({ reset: mode === 'reset' });
    if (!project) throw new Error('Could not load the Surah Yasin template.');
    res.json(serializeProject(project));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not load template.' });
  }
});

app.put('/api/projects/:id/captions', auth, async (req, res) => {
  try {
    const project = await readProject(String(req.params.id));
    if (project.status === 'processing' || project.status === 'queued' || running.has(project.id)) {
      throw new Error('Wait for processing to finish before editing captions.');
    }
    const cleaned = sanitizeEditedSegments(req.body?.segments, project.duration);
    project.recognizedAyahs = cleaned;
    project.captionsEdited = true;
    project.phraseAlignmentVersion = QURAN_PHRASE_ALIGNMENT_VERSION;
    await fs.writeFile(path.join(projectDir(project.id), 'recognized-ayahs.json'), JSON.stringify(cleaned, null, 2), 'utf8');
    addLog(project, `Saved ${cleaned.length} edited caption(s) from the Caption Editor.`);
    await persist(project);
    res.json(serializeProject(project));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not save captions.' });
  }
});

app.post('/api/projects/:id/rerender', auth, async (req, res) => {
  try {
    const project = await readProject(String(req.params.id));
    if (project.status === 'processing' || project.status === 'queued' || running.has(project.id)) {
      throw new Error('This project is already rendering.');
    }
    if (!project.sourcePath || !fsSync.existsSync(project.sourcePath)) {
      throw new Error('The original source video is missing.');
    }
    let width = project.sourceWidth;
    let height = project.sourceHeight;
    let duration = project.duration;
    if (!width || !height || !duration) {
      const media = await probeVideo(project.sourcePath);
      width = media.width;
      height = media.height;
      duration = media.duration;
      project.sourceWidth = width;
      project.sourceHeight = height;
      project.duration = duration;
    }

    const backgroundMode: ProjectState['backgroundMode'] = req.body.backgroundMode === 'black-4-3' || req.body.backgroundMode === 'black-16-9' || req.body.backgroundMode === 'black-3-2' || req.body.backgroundMode === 'black' || req.body.backgroundMode === 'original' ? req.body.backgroundMode : project.backgroundMode;
    const settings = sanitizeRenderSettings({ ...project.renderSettings, ...(req.body.renderSettings || {}) });

    let segments: QuranAyahSegment[];
    const suppliedCustomSegments = Array.isArray(req.body?.segments);
    if (suppliedCustomSegments) {
      segments = sanitizeEditedSegments(req.body.segments, duration);
      project.recognizedAyahs = segments;
      project.captionsEdited = true;
      project.phraseAlignmentVersion = QURAN_PHRASE_ALIGNMENT_VERSION;
      await fs.writeFile(path.join(projectDir(project.id), 'recognized-ayahs.json'), JSON.stringify(segments, null, 2), 'utf8');
    } else {
      segments = await resolveProjectSegments(project, {
        forceRealign: req.body.realign === true,
        backgroundMode,
        sourceWidth: width,
        sourceHeight: height,
      });
    }
    if (!segments.length) {
      throw new Error('No aligned Ayah segments are stored for this project yet.');
    }

    const preserveManualEdits = suppliedCustomSegments
      || req.body?.preserveCaptions === true
      || project.captionsEdited === true
      || project.isTemplate === true;

    project.backgroundMode = backgroundMode;
    project.renderSettings = settings;
    const dir = projectDir(project.id);
    const outputPath = path.join(dir, 'Quran-Video.mp4');
    const rendered = await renderQuranVideo({
      sourceVideo: project.sourcePath,
      outputVideo: outputPath,
      duration,
      width,
      height,
      backgroundMode,
      segments,
      renderSettings: settings,
    });
    const stat = await fs.stat(outputPath);
    if (preserveManualEdits) {
      const mp4Probe = await probeVideo(outputPath);
      if (!mp4Probe.width || !mp4Probe.height || !mp4Probe.duration) {
        throw new Error('The updated MP4 failed basic playback verification.');
      }
      addLog(project, `Rendered updated video with ${segments.length} edited caption(s) (${mp4Probe.width}×${mp4Probe.height}, ${mp4Probe.duration.toFixed(1)}s).`);
    } else {
      const speechRaw = await fs.readFile(path.join(dir, 'speech-intervals.json'), 'utf8').catch(() => '[]');
      let speechIntervals: Array<{ start: number; end: number }> = [];
      try {
        const parsedSpeech = JSON.parse(speechRaw);
        if (Array.isArray(parsedSpeech)) speechIntervals = parsedSpeech;
      } catch {}
      const validationReport = await validateRenderedProject({
        segments,
        index: quranIndex,
        duration,
        renderSettings: settings,
        renderWidth: rendered.width,
        renderHeight: rendered.height,
        layoutReportPath: path.join(dir, 'layout-report.json'),
        speechIntervals,
        outputVideoPath: outputPath,
      });
      await fs.writeFile(path.join(dir, 'validation-report.json'), JSON.stringify(validationReport, null, 2), 'utf8').catch(() => {});
      for (const warning of validationReport.warnings) {
        addLog(project, `Validation notice: ${warning}`);
      }
      if (!validationReport.passed) {
        throw new Error(`Re-rendered video failed quality & sync verification: ${validationReport.issues.join(' | ')}`);
      }
    }
    project.outputWidth = rendered.width;
    project.outputHeight = rendered.height;
    project.phraseAlignmentWidth = rendered.width;
    project.outputUrl = `/files/${encodeURIComponent(project.id)}/Quran-Video.mp4?v=${Date.now()}`;
    project.status = 'complete';
    project.stage = 'Video ready';
    project.progress = 100;
    project.error = undefined;
    addLog(
      project,
      `Re-rendered (${backgroundMode}, ${rendered.width}×${rendered.height}, ${Math.round(stat.size / 1024 / 1024 * 10) / 10} MB).`,
    );
    await persist(project);
    res.json(serializeProject(project));
  } catch (error) {
    res.status(400).json({ error: error instanceof Error ? error.message : 'Could not re-render video.' });
  }
});

app.post('/api/projects/:id/cancel', auth, async (req, res) => {
  try {
    const project = await readProject(String(req.params.id));
    if (project.status === 'complete') throw new Error('The completed video cannot be cancelled.');
    project.status = 'cancelled'; project.stage = 'Cancelled'; project.error = 'Processing was cancelled.';
    const controller = controllers.get(project.id); controller?.abort();
    const queuedIndex = queue.findIndex((q) => q.id === project.id); if (queuedIndex >= 0) queue.splice(queuedIndex, 1);
    addLog(project, 'Cancellation requested.'); await persist(project);
    res.json(serializeProject(project));
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Could not cancel job.' }); }
});

app.delete('/api/projects/:id', auth, async (req, res) => {
  try {
    const project = await readProject(String(req.params.id));
    if (project.status === 'processing' || project.status === 'queued') throw new Error('Cancel the job before deleting it.');
    await fs.rm(projectDir(project.id), { recursive: true, force: true });
    active.delete(project.id);
    res.json({ ok: true });
  } catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : 'Could not delete project.' }); }
});

app.get('/files/:id/:name', auth, async (req, res) => {
  try {
    const id = String(req.params.id).replace(/[^a-f0-9]/gi, '');
    const name = path.basename(String(req.params.name));
    const base = path.resolve(projectDir(id));
    const target = path.resolve(base, name);
    if (!target.startsWith(`${base}${path.sep}`)) return res.status(403).json({ error: 'Forbidden.' });
    const stat = await fs.stat(target);
    if (!stat.isFile()) return res.status(404).json({ error: 'File not found.' });
    const ext = path.extname(target).toLowerCase();
    const type = ext === '.mp4' || ext === '.m4v'
      ? 'video/mp4'
      : ext === '.mov'
        ? 'video/quicktime'
        : ext === '.webm'
          ? 'video/webm'
          : ext === '.mkv'
            ? 'video/x-matroska'
            : ext === '.wav'
              ? 'audio/wav'
              : ext === '.json'
                ? 'application/json'
                : 'text/plain; charset=utf-8';
    const isDownload = req.query.download === '1' || req.query.download === 'true';
    const isTestClip = name === 'test-preview.mp4';
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', isDownload || isTestClip ? 'no-store' : 'private, max-age=3600');
    if (ext === '.mp4' || ext === '.mov' || ext === '.m4v' || ext === '.webm') {
      const requestedName = typeof req.query.filename === 'string'
        ? path.basename(req.query.filename).replace(/[^\w.\- ]+/g, '_')
        : '';
      const downloadName = requestedName && requestedName.toLowerCase().endsWith(ext) ? requestedName : name;
      res.setHeader('Content-Disposition', isDownload ? `attachment; filename="${downloadName}"` : 'inline');
    }
    res.sendFile(target, { acceptRanges: true }, (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: 'File not found.' });
    });
  } catch { res.status(404).json({ error: 'File not found.' }); }
});

function injectClientRuntimeEnv(html: string): string {
  const qlKey = getQuranLabKey();
  const payload = JSON.stringify({ VITE_QURANLAB_KEY: qlKey }).replace(/</g, '\\u003c');
  const scriptTag = `<script>window.__RUNTIME_ENV__=${payload};</script>`;
  return html.includes('</head>') ? html.replace('</head>', `  ${scriptTag}\n  </head>`) : `${scriptTag}${html}`;
}

function renderLegalPageHtml(title: string, sections: Array<{ heading: string; body: string }>): string {
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const bodyHtml = sections
    .map((sec) => `<section><h2>${esc(sec.heading)}</h2><p>${esc(sec.body)}</p></section>`)
    .join('\n');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(title)} · Quran Video Creator</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0b100e; color: #f2f0e8; line-height: 1.65; }
    main { max-width: 720px; margin: 0 auto; padding: 48px 24px 64px; }
    h1 { font-size: 28px; color: #ebd099; margin: 0 0 8px; }
    .meta { font-size: 12px; color: #9aa498; margin: 0 0 32px; }
    section { background: #141c17; border: 1px solid rgba(192,157,91,.22); border-radius: 10px; padding: 20px 22px; margin-bottom: 16px; }
    h2 { font-size: 16px; color: #f0d7a0; margin: 0 0 8px; }
    p { margin: 0; font-size: 14px; color: #d5d9ce; }
    a { color: #e2c58d; }
  </style>
</head>
<body>
  <main>
    <h1>${esc(title)}</h1>
    <p class="meta">Quran Video Creator · Effective ${new Date().toISOString().slice(0, 10)}</p>
    ${bodyHtml}
    <p class="meta" style="margin-top:24px;"><a href="/">← Back to Quran Video Creator</a> · <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></p>
  </main>
</body>
</html>`;
}

app.get('/terms', (_req, res) => {
  res
    .status(200)
    .set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=3600' })
    .send(
      renderLegalPageHtml('Terms of Service', [
        {
          heading: 'Personal Quran Video Production',
          body: 'Quran Video Creator is a personal video production studio for rendering synced Arabic and English Quran recitation MP4 videos and optionally sending those MP4 files to TikTok Drafts/Inbox for the account owner to review before posting.',
        },
        {
          heading: 'User Responsibility & TikTok Drafts',
          body: 'Videos sent via TikTok Content Posting API are placed strictly in your TikTok Drafts/Inbox (video.upload scope). Nothing is published publicly without your manual review and action inside TikTok.',
        },
        {
          heading: 'Acceptable Use & Disconnect',
          body: 'Only connect TikTok accounts you own and control. You may disconnect any linked account at any time from the Daily Batch tab or revoke access in your TikTok account security settings.',
        },
      ]),
    );
});

app.get('/privacy', (_req, res) => {
  res
    .status(200)
    .set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'public, max-age=3600' })
    .send(
      renderLegalPageHtml('Privacy Policy', [
        {
          heading: 'Data We Access',
          body: 'When you sign in with Google or connect a TikTok account, we access your basic account identity (Google email/UID; TikTok open_id, display name, and username) and use TikTok video.upload solely to upload rendered MP4 videos to your TikTok Drafts/Inbox.',
        },
        {
          heading: 'Encrypted Token Storage',
          body: 'TikTok access and refresh tokens are encrypted on the server using AES-256-GCM before being saved to your private per-user Firestore record. Plaintext tokens are never exposed to browser JavaScript, localStorage, or postMessage.',
        },
        {
          heading: 'Temporary Audio & Deletion',
          body: 'Downloaded recitation audio files used during rendering are deleted immediately after each MP4 finishes rendering. Disconnecting an account removes its stored encrypted token, and you may clear your batch history at any time in the Daily Batch settings panel.',
        },
      ]),
    );
});

// ---- TikTok OAuth & Drafts/Inbox API ----
app.get('/api/tiktok/config', (_req, res) => {
  res.json(getTikTokPublicConfig());
});

app.get('/api/tiktok/auth/:accountId', (req, res) => {
  const accountId = String(req.params.accountId || '').trim();
  if (!isManagedTikTokAccountId(accountId)) {
    return res.status(400).json({ error: `Unsupported TikTok account ID: ${accountId}` });
  }
  try {
    const authReq = createTikTokAuthRequest(accountId);
    res.cookie(TIKTOK_STATE_COOKIE_NAME, authReq.nonce, buildTikTokStateCookieOptions(req));
    return res.json({ url: authReq.url, redirectUri: authReq.redirectUri });
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : 'Could not start TikTok OAuth.' });
  }
});

app.get(['/api/tiktok/callback', '/api/tiktok/callback/'], async (req, res) => {
  const cookieNonce = typeof req.cookies?.[TIKTOK_STATE_COOKIE_NAME] === 'string'
    ? req.cookies[TIKTOK_STATE_COOKIE_NAME]
    : undefined;
  clearTikTokStateCookie(res, req);

  const errorParam = typeof req.query.error_description === 'string'
    ? req.query.error_description
    : typeof req.query.error === 'string'
      ? req.query.error
      : '';
  if (errorParam) {
    return res
      .status(200)
      .set('Content-Type', 'text/html; charset=utf-8')
      .send(renderTikTokCallbackHtml({ ok: false, error: `TikTok returned an error: ${errorParam}` }));
  }

  const stateParam = typeof req.query.state === 'string' ? req.query.state : undefined;
  const codeParam = typeof req.query.code === 'string' ? req.query.code : '';
  const pending = consumeTikTokOAuthState(stateParam, cookieNonce);
  if (!pending) {
    return res
      .status(200)
      .set('Content-Type', 'text/html; charset=utf-8')
      .send(renderTikTokCallbackHtml({ ok: false, error: 'Authorization session expired or failed CSRF check. Please try again.' }));
  }
  if (!codeParam) {
    return res
      .status(200)
      .set('Content-Type', 'text/html; charset=utf-8')
      .send(renderTikTokCallbackHtml({ ok: false, error: 'Missing authorization code from TikTok.' }));
  }

  try {
    const account = await exchangeTikTokCode(codeParam, pending);
    return res
      .status(200)
      .set('Content-Type', 'text/html; charset=utf-8')
      .send(renderTikTokCallbackHtml({ ok: true, accountId: account.accountId }));
  } catch (error) {
    return res
      .status(200)
      .set('Content-Type', 'text/html; charset=utf-8')
      .send(renderTikTokCallbackHtml({
        ok: false,
        error: error instanceof Error ? error.message : 'Failed to exchange TikTok authorization code.',
      }));
  }
});

app.get('/api/tiktok/accounts/:accountId/sync', (req, res) => {
  const accountId = String(req.params.accountId || '').trim();
  if (!isManagedTikTokAccountId(accountId)) {
    return res.status(400).json({ error: `Unsupported TikTok account ID: ${accountId}` });
  }
  const account = takeRecentConnectedAccount(accountId);
  return res.json({ account });
});

app.post('/api/tiktok/disconnect/:accountId', (req, res) => {
  if (!isAllowedMutationOrigin(req)) {
    return res.status(403).json({ error: 'Forbidden origin.' });
  }
  const accountId = String(req.params.accountId || '').trim();
  if (!isManagedTikTokAccountId(accountId)) {
    return res.status(400).json({ error: `Unsupported TikTok account ID: ${accountId}` });
  }
  return res.json({ ok: true, accountId });
});

const uploadInboxSchema = z.object({
  accountId: z.enum(MANAGED_TIKTOK_ACCOUNTS),
  projectId: z.string().regex(/^[a-f0-9]{20,40}$/i),
  sealedToken: z.string().min(10).max(8192),
});

app.post('/api/tiktok/upload-inbox', async (req, res) => {
  if (!isAllowedMutationOrigin(req)) {
    return res.status(403).json({ error: 'Forbidden origin.' });
  }
  const parsed = uploadInboxSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid upload request payload.' });
  }
  try {
    const mp4Path = resolveSafeProjectMp4Path(parsed.data.projectId);
    const result = await uploadVideoToTikTokInbox({
      accountId: parsed.data.accountId,
      sealedToken: parsed.data.sealedToken,
      mp4Path,
    });
    return res.json(result);
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : 'Failed to upload video to TikTok Inbox.' });
  }
});

// ---- Daily Batch Automation API ----
const visualPresetSchema = z.enum(['pure-black-9-16', 'minimal-gold-9-16', 'cool-silver-9-16', 'classic-4-3']);
const historyItemSchema = z.object({
  accountId: z.string().min(1).max(64),
  sessionId: z.string().min(1).max(120),
  dateKey: z.string().max(32).optional(),
  passageKey: z.string().min(1).max(40),
  surah: z.number().int().min(1).max(114),
  ayahStart: z.number().int().min(1).max(286),
  ayahEnd: z.number().int().min(1).max(286),
  reciterId: z.string().min(1).max(120),
  usedAt: z.number().finite(),
});
const cooldownSettingsSchema = z.object({
  verseAccountCooldownSessions: z.number().int().min(0).max(200).optional(),
  verseGlobalCooldownSessions: z.number().int().min(0).max(200).optional(),
  reciterAccountCooldownSessions: z.number().int().min(0).max(200).optional(),
  targetDurationMinSec: z.number().int().min(10).max(300).optional(),
  targetDurationMaxSec: z.number().int().min(10).max(300).optional(),
  hardMaxDurationSec: z.number().int().min(30).max(360).optional(),
  autoPushToTikTok: z.boolean().optional(),
}).optional();
const reciterSchema = z.object({
  id: z.string().min(1).max(120),
  name: z.string().min(1).max(200),
  arabicName: z.string().max(200).optional(),
  style: z.enum(['Murattal', 'Mujawwad', 'General']),
  source: z.enum(['quran-com-timestamped', 'quran-com-ayah', 'quranicaudio']),
  sourceId: z.number().int().nonnegative(),
  hasWordTimestamps: z.boolean(),
  fullSurahOnly: z.boolean(),
  relativePath: z.string().max(300).optional(),
});
const passageSchema = z.object({
  passageKey: z.string().min(1).max(40),
  surah: z.number().int().min(1).max(114),
  ayahStart: z.number().int().min(1).max(286),
  ayahEnd: z.number().int().min(1).max(286),
  title: z.string().min(1).max(120),
  isFullSurah: z.boolean(),
  estimatedSec: z.number().finite().positive(),
});
const plannedSlotSchema = z.object({
  slotId: z.string().min(1).max(80),
  accountId: z.enum(MANAGED_TIKTOK_ACCOUNTS),
  orderIndex: z.number().int().min(0).max(23),
  passage: passageSchema,
  reciter: reciterSchema,
  visualPreset: visualPresetSchema,
});

const batchPlanRequestSchema = z.object({
  mode: z.enum(['full', 'quick']).optional(),
  enrichWithGemini: z.boolean().optional(),
  history: z.array(historyItemSchema).max(1000).optional(),
  settings: cooldownSettingsSchema,
  accountPresets: z.record(z.string(), visualPresetSchema).optional(),
});

const batchSwapRequestSchema = z.object({
  slots: z.array(plannedSlotSchema).min(1).max(24),
  slotId: z.string().min(1).max(80),
  mode: z.enum(['reciter', 'verse']),
  history: z.array(historyItemSchema).max(1000).optional(),
  settings: cooldownSettingsSchema,
});

const batchStartJobSchema = z.object({
  slots: z.array(plannedSlotSchema).min(1).max(24),
  autoPushToTikTok: z.boolean().optional(),
  sealedTokens: z.record(z.string(), z.string().max(8192)).optional(),
  history: z.array(historyItemSchema).max(1000).optional(),
  settings: cooldownSettingsSchema,
});

app.get('/api/daily-batch/reciters', async (req, res) => {
  try {
    const fresh = req.query.fresh === '1' || req.query.fresh === 'true';
    const pool = await getCleanHafsReciterPool({ fresh });
    return res.json(pool);
  } catch (error) {
    return res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to load clean Hafs reciter pool.' });
  }
});

app.post('/api/daily-batch/plan', async (req, res) => {
  if (!isAllowedMutationOrigin(req)) {
    return res.status(403).json({ error: 'Forbidden origin.' });
  }
  const parsed = batchPlanRequestSchema.safeParse(req.body || {});
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid batch plan request.' });
  }
  try {
    const { mode, enrichWithGemini, history, settings, accountPresets } = parsed.data;
    const pool = await getCleanHafsReciterPool();
    let passages = buildPassagePool(quranIndex);
    if (enrichWithGemini) {
      passages = await maybeEnrichPassagesWithGemini(quranIndex, passages);
    }
    const mergedPresets: Record<string, VisualPresetId> = { ...DEFAULT_ACCOUNT_PRESETS };
    if (accountPresets) {
      for (const acct of MANAGED_TIKTOK_ACCOUNTS) {
        if (accountPresets[acct]) mergedPresets[acct] = accountPresets[acct];
      }
    }
    const slots = planDailyBatchSlots({
      quranIndex,
      reciters: pool.reciters,
      passages,
      history: (history || []) as UsageHistoryItem[],
      settings: { ...DEFAULT_COOLDOWN_SETTINGS, ...(settings || {}) },
      accountPresets: mergedPresets,
      videosPerAccount: mode === 'quick' ? 1 : 3,
    });
    return res.json({
      slots,
      reciterCounts: pool.counts,
      passagePoolSize: passages.length,
    });
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : 'Could not plan daily batch.' });
  }
});

app.post('/api/daily-batch/swap-slot', async (req, res) => {
  if (!isAllowedMutationOrigin(req)) {
    return res.status(403).json({ error: 'Forbidden origin.' });
  }
  const parsed = batchSwapRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid swap slot request.' });
  }
  try {
    const pool = await getCleanHafsReciterPool();
    const passages = buildPassagePool(quranIndex);
    const nextSlots = swapBatchSlot({
      slots: parsed.data.slots as PlannedSlot[],
      slotId: parsed.data.slotId,
      mode: parsed.data.mode,
      quranIndex,
      reciters: pool.reciters,
      passages,
      history: (parsed.data.history || []) as UsageHistoryItem[],
      settings: { ...DEFAULT_COOLDOWN_SETTINGS, ...(parsed.data.settings || {}) },
    });
    return res.json({ slots: nextSlots });
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : 'Could not swap batch slot.' });
  }
});

app.post('/api/daily-batch/jobs', (req, res) => {
  if (!isAllowedMutationOrigin(req)) {
    return res.status(403).json({ error: 'Forbidden origin.' });
  }
  const parsed = batchStartJobSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid batch job request.' });
  }
  const filteredTokens: Record<string, string> = {};
  if (parsed.data.sealedTokens) {
    for (const acct of MANAGED_TIKTOK_ACCOUNTS) {
      const tok = parsed.data.sealedTokens[acct];
      if (tok && tok.startsWith('v1.')) filteredTokens[acct] = tok;
    }
  }
  const job = startDailyBatchJob({
    slots: parsed.data.slots as PlannedSlot[],
    quranIndex,
    autoPushToTikTok: Boolean(parsed.data.autoPushToTikTok),
    sealedTokens: filteredTokens,
    history: (parsed.data.history || []) as UsageHistoryItem[],
    settings: { ...DEFAULT_COOLDOWN_SETTINGS, ...(parsed.data.settings || {}) },
    onProjectCreated: (record) => {
      if (typeof record.id === 'string') {
        active.set(record.id, record as unknown as ProjectState);
      }
    },
  });
  return res.status(202).json(job);
});

app.get('/api/daily-batch/jobs', (_req, res) => {
  return res.json({ jobs: listBatchJobs() });
});

app.get('/api/daily-batch/jobs/:sessionId', (req, res) => {
  const sessionId = String(req.params.sessionId || '').trim();
  const job = getBatchJob(sessionId);
  if (!job) return res.status(404).json({ error: 'Batch session not found.' });
  return res.json(job);
});

app.post('/api/daily-batch/jobs/:sessionId/cancel', (req, res) => {
  if (!isAllowedMutationOrigin(req)) {
    return res.status(403).json({ error: 'Forbidden origin.' });
  }
  const sessionId = String(req.params.sessionId || '').trim();
  if (!sessionId) {
    return res.status(400).json({ error: 'Missing batch session ID.' });
  }
  try {
    const job = cancelDailyBatchJob(sessionId);
    if (!job) return res.status(404).json({ error: 'Batch session not found.' });
    return res.json(job);
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'Could not cancel batch render.' });
  }
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.originalUrl}` });
});
app.use('/files', (req, res) => {
  res.status(404).json({ error: `File not found: ${req.method} ${req.originalUrl}` });
});

const hasClientDist = NODE_ENV === 'production' && await fs.access(path.join(CLIENT_DIST, 'index.html')).then(() => true).catch(() => false);
if (hasClientDist) {
  app.use(express.static(CLIENT_DIST, { index: false, maxAge: 0 }));
  app.use(async (_req, res) => {
    const rawHtml = await fs.readFile(path.join(CLIENT_DIST, 'index.html'), 'utf8');
    res.status(200).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(injectClientRuntimeEnv(rawHtml));
  });
} else {
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true, hmr: false, ws: false, host: '0.0.0.0' }, appType: 'custom', root: ROOT, configFile: path.join(ROOT, 'client/vite.config.ts') });
  app.use(vite.middlewares);
  app.use(async (req, res, next) => {
    try {
      const template = await fs.readFile(path.join(ROOT, 'index.html'), 'utf8');
      const html = await vite.transformIndexHtml(req.originalUrl, template);
      res.status(200).set({ 'Content-Type': 'text/html' }).end(injectClientRuntimeEnv(html));
    } catch (error) { vite.ssrFixStacktrace(error as Error); next(error); }
  });
}

app.use((err: any, req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) return;
  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? `Uploaded video exceeds the ${MAX_UPLOAD_MB} MB limit.`
      : err.message || 'Invalid file upload.';
    return res.status(status).json({ error: message });
  }
  if (err?.type === 'entity.too.large' || err?.status === 413 || err?.statusCode === 413) {
    return res.status(413).json({ error: 'Request payload is too large for this endpoint.' });
  }
  if (err instanceof SyntaxError && ('body' in err || (err as { type?: string }).type === 'entity.parse.failed')) {
    return res.status(400).json({ error: 'Invalid JSON request body.' });
  }
  const status = typeof err?.status === 'number' && err.status >= 400 && err.status < 600
    ? err.status
    : (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500);
  const message = err instanceof Error && err.message ? err.message : 'Unexpected server error.';
  if (req.path.startsWith('/api') || req.path.startsWith('/files')) {
    return res.status(status).json({ error: message });
  }
  return res.status(status).json({ error: message });
});

async function recoverInterruptedProjects() {
  const names = await fs.readdir(PROJECT_DIR).catch(() => [] as string[]);
  for (const name of names) {
    if (!/^[a-f0-9]{20,40}$/i.test(name)) continue;
    try {
      const project = await readProject(name);
      if (project.status === 'queued' || project.status === 'processing') {
        project.status = 'error';
        project.stage = 'Interrupted by server restart';
        project.error = 'The server restarted before this video finished. Submit the source again to create a new video.';
        addLog(project, 'An unfinished job was marked interrupted during startup recovery.');
        await persist(project);
      }
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        console.warn(`[Recovery] Could not inspect project ${name}:`, error instanceof Error ? error.message : String(error));
      }
    }
  }
}

await recoverInterruptedProjects();
await ensureYasinTemplateProject();
app.listen(PORT, HOST, () => {
  console.log(`Quran Video Creator listening on http://${HOST}:${PORT}`);
  void ensureMfaReady()
    .then((mfa) => console.log(`[MFA Startup] Ready (${mfa.mode}, ${mfa.dictionaryEntries ?? 0} dictionary words)`))
    .catch((err) => console.warn('[MFA Startup] Warmup skipped:', err instanceof Error ? err.message : String(err)));
  if (getGeminiApiKey()) {
    void discoverFreeGeminiModels().catch(() => {});
  }
});
