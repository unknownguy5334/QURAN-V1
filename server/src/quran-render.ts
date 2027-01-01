import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { run } from './utils.js';
import type { QuranAyahSegment } from './quran.js';
import type { SyncAuditPhraseEntry, SyncAuditReport } from './types.js';
import {
  applyEnglishCase,
  computeSegmentTextLayout,
  formatArabicForDigitalKhatt,
  getTikTokSafeFrame,
} from './text-layout.js';

const ROOT = process.cwd();
const ARABIC_FONT = path.join(ROOT, 'data/fonts/Quran-Arabic-DigitalKhatt.otf');
const ENGLISH_FONT = path.join(ROOT, 'data/fonts/English-Inter-Italic.ttf');
const OVERLAY_SCRIPT = path.join(ROOT, 'scripts/render-quran-overlay.py');

export type BackgroundMode = 'original' | 'black' | 'black-16-9' | 'black-3-2' | 'black-4-3';

export function isBlackBackgroundMode(mode: BackgroundMode | string | undefined): boolean {
  return mode === 'black' || mode === 'black-16-9' || mode === 'black-3-2' || mode === 'black-4-3';
}

function pythonExecutable() {
  return process.env.PYTHON_EXECUTABLE || (process.platform === 'win32' ? 'python' : 'python3');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

import {
  buildAnimatedOverlayTimings,
  computeEffectiveMotionDistance,
  computeSmoothMotionDistance,
  normalizeRenderSegments,
  type AnimatedTimingWindow,
  type AnimationType,
  type ExitAnimationType,
} from './animation-math.js';

export type { AnimationType, ExitAnimationType };
export { buildAnimatedOverlayTimings, computeEffectiveMotionDistance, computeSmoothMotionDistance, normalizeRenderSegments };
export type EnglishCaseMode = 'original' | 'lowercase' | 'uppercase';
export type EnglishFontStyle = 'italic' | 'regular';
export type EnglishColorMode = 'match' | 'pure-white' | 'muted-silver' | 'soft-gold';
export type ColorFilterId =
  | 'none'
  | 'warm-vintage'
  | 'teal-orange'
  | 'emerald-night'
  | 'golden-hour'
  | 'cool-mist'
  | 'sepia-archival';
export type CameraMotionType = 'none' | 'slow-zoom-in' | 'slow-zoom-out' | 'gentle-pan';
export type ScrimMode = 'none' | 'center-band' | 'bottom-gradient' | 'top-bottom';
export type TextBackdropMode = 'none' | 'soft-pill' | 'glass-card';
export type VerseRefPosition = 'none' | 'above-arabic' | 'below-english' | 'top-corner' | 'bottom-corner';

export interface RenderSettings {
  // Typography & Layout
  arabicSizeScale: number;
  englishSizeScale: number;
  lineGapPx: number;
  verticalPositionPct: number;
  englishMaxWidthPct: number;
  englishLetterSpacing: number;
  englishCase: EnglishCaseMode;
  englishFontStyle: EnglishFontStyle;
  showEnglish: boolean;
  showAyahNumber: boolean;
  verseRefPosition: VerseRefPosition;
  watermarkText: string;
  watermarkOpacity: number;

  // Text Style & Glow
  textColor: string;
  englishColorMode: EnglishColorMode;
  textOpacity: number;
  textShadowStrength: number;
  textGlowStrength: number;
  textGlowColor: string;
  textStrokeWidthScale: number;
  textBackdrop: TextBackdropMode;
  textBackdropOpacity: number;

  // Video Color Grading
  colorFilter: ColorFilterId;
  videoExposure: number;
  videoContrast: number;
  videoFade: number;
  videoDimOpacity: number;
  videoSaturation: number;
  videoWarmth: number;
  videoTint: number;
  videoSharpen: number;

  // Retro & Cinematic Video FX
  vignetteStrength: number;
  filmGrain: number;
  dreamGlow: number;
  chromaticAberration: number;
  vhsScanlines: number;
  softFocus: number;
  letterboxPct: number;
  scrimMode: ScrimMode;
  scrimStrength: number;
  cameraMotion: CameraMotionType;
  cameraMotionIntensity: number;
  mirrorVideo: boolean;

  // Verse Animation
  animationType: AnimationType;
  exitAnimation: ExitAnimationType;
  transitionSeconds: number;
  motionDistancePx: number;
}

export const DEFAULT_RENDER_SETTINGS: RenderSettings = {
  arabicSizeScale: 1.00,
  englishSizeScale: 0.95,
  lineGapPx: 10,
  verticalPositionPct: 50,
  englishMaxWidthPct: 58,
  englishLetterSpacing: 0,
  englishCase: 'original',
  englishFontStyle: 'italic',
  showEnglish: true,
  showAyahNumber: true,
  verseRefPosition: 'none',
  watermarkText: '',
  watermarkOpacity: 0.55,

  textColor: '#FFFFFF',
  englishColorMode: 'match',
  textOpacity: 1.0,
  textShadowStrength: 0.72,
  textGlowStrength: 0.0,
  textGlowColor: 'auto',
  textStrokeWidthScale: 0.65,
  textBackdrop: 'none',
  textBackdropOpacity: 0.42,

  colorFilter: 'none',
  videoExposure: 0.72,
  videoContrast: 1.12,
  videoFade: 0.0,
  videoDimOpacity: 0.46,
  videoSaturation: 1.0,
  videoWarmth: 0.0,
  videoTint: 0.0,
  videoSharpen: 0.0,

  vignetteStrength: 0.0,
  filmGrain: 0.0,
  dreamGlow: 0.0,
  chromaticAberration: 0.0,
  vhsScanlines: 0.0,
  softFocus: 0.0,
  letterboxPct: 0,
  scrimMode: 'none',
  scrimStrength: 0.45,
  cameraMotion: 'none',
  cameraMotionIntensity: 0.5,
  mirrorVideo: false,

  animationType: 'fade',
  exitAnimation: 'fade-only',
  transitionSeconds: 0.46,
  motionDistancePx: 0,
};

function clampNum(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function sanitizeHexColor(value: unknown, fallback = '#FFFFFF'): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim().toUpperCase();
  return /^#[0-9A-F]{6}$/.test(trimmed) ? trimmed : fallback;
}

function sanitizeGlowColor(value: unknown): string {
  if (typeof value !== 'string') return 'auto';
  const trimmed = value.trim();
  if (trimmed.toLowerCase() === 'auto') return 'auto';
  return /^#[0-9A-F]{6}$/i.test(trimmed) ? trimmed.toUpperCase() : 'auto';
}

function sanitizeAnimationType(value: unknown): AnimationType {
  switch (value) {
    case 'smooth-motion':
    case 'fade-rise':
    case 'scale-in':
    case 'blur-reveal':
    case 'arabic-first':
    case 'fade':
    case 'fade-drop':
    case 'slide-tight':
    case 'slide-horizontal':
    case 'instant':
      return value;
    default:
      return DEFAULT_RENDER_SETTINGS.animationType;
  }
}

function sanitizeExitAnimation(value: unknown): ExitAnimationType {
  if (value === 'mirror' || value === 'fade-only' || value === 'instant') return value;
  return DEFAULT_RENDER_SETTINGS.exitAnimation;
}

function sanitizeEnglishCase(value: unknown): EnglishCaseMode {
  if (value === 'lowercase' || value === 'uppercase' || value === 'original') return value;
  return DEFAULT_RENDER_SETTINGS.englishCase;
}

function sanitizeEnglishFontStyle(value: unknown): EnglishFontStyle {
  if (value === 'italic' || value === 'regular') return value;
  return DEFAULT_RENDER_SETTINGS.englishFontStyle;
}

function sanitizeEnglishColorMode(value: unknown): EnglishColorMode {
  if (value === 'match' || value === 'pure-white' || value === 'muted-silver' || value === 'soft-gold') return value;
  return DEFAULT_RENDER_SETTINGS.englishColorMode;
}

function sanitizeColorFilter(value: unknown): ColorFilterId {
  switch (value) {
    case 'none':
    case 'warm-vintage':
    case 'teal-orange':
    case 'emerald-night':
    case 'golden-hour':
    case 'cool-mist':
    case 'sepia-archival':
      return value;
    default:
      return DEFAULT_RENDER_SETTINGS.colorFilter;
  }
}

function sanitizeCameraMotion(value: unknown): CameraMotionType {
  switch (value) {
    case 'none':
    case 'slow-zoom-in':
    case 'slow-zoom-out':
    case 'gentle-pan':
      return value;
    default:
      return DEFAULT_RENDER_SETTINGS.cameraMotion;
  }
}

function sanitizeScrimMode(value: unknown): ScrimMode {
  switch (value) {
    case 'none':
    case 'center-band':
    case 'bottom-gradient':
    case 'top-bottom':
      return value;
    default:
      return DEFAULT_RENDER_SETTINGS.scrimMode;
  }
}

function sanitizeTextBackdrop(value: unknown): TextBackdropMode {
  switch (value) {
    case 'none':
    case 'soft-pill':
    case 'glass-card':
      return value;
    default:
      return DEFAULT_RENDER_SETTINGS.textBackdrop;
  }
}

function sanitizeVerseRefPosition(value: unknown): VerseRefPosition {
  switch (value) {
    case 'none':
    case 'above-arabic':
    case 'below-english':
    case 'top-corner':
    case 'bottom-corner':
      return value;
    default:
      return DEFAULT_RENDER_SETTINGS.verseRefPosition;
  }
}

function sanitizeWatermarkText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t<>]/g, '').trim().slice(0, 32);
}

export function sanitizeRenderSettings(raw?: Partial<RenderSettings> | null): RenderSettings {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    arabicSizeScale: Number(clampNum(src.arabicSizeScale, 0.60, 1.50, DEFAULT_RENDER_SETTINGS.arabicSizeScale).toFixed(2)),
    englishSizeScale: Number(clampNum(src.englishSizeScale, 0.50, 1.50, DEFAULT_RENDER_SETTINGS.englishSizeScale).toFixed(2)),
    lineGapPx: Math.round(clampNum(src.lineGapPx, 2, 48, DEFAULT_RENDER_SETTINGS.lineGapPx)),
    verticalPositionPct: Math.round(clampNum(src.verticalPositionPct, 18, 82, DEFAULT_RENDER_SETTINGS.verticalPositionPct)),
    englishMaxWidthPct: Math.round(clampNum(src.englishMaxWidthPct, 44, 94, DEFAULT_RENDER_SETTINGS.englishMaxWidthPct)),
    englishLetterSpacing: Number(clampNum(src.englishLetterSpacing, -0.5, 4.0, DEFAULT_RENDER_SETTINGS.englishLetterSpacing).toFixed(1)),
    englishCase: sanitizeEnglishCase(src.englishCase),
    englishFontStyle: sanitizeEnglishFontStyle(src.englishFontStyle),
    showEnglish: typeof src.showEnglish === 'boolean' ? src.showEnglish : DEFAULT_RENDER_SETTINGS.showEnglish,
    showAyahNumber: typeof src.showAyahNumber === 'boolean' ? src.showAyahNumber : DEFAULT_RENDER_SETTINGS.showAyahNumber,
    verseRefPosition: sanitizeVerseRefPosition(src.verseRefPosition),
    watermarkText: sanitizeWatermarkText(src.watermarkText),
    watermarkOpacity: Number(clampNum(src.watermarkOpacity, 0.10, 0.90, DEFAULT_RENDER_SETTINGS.watermarkOpacity).toFixed(2)),

    textColor: sanitizeHexColor(src.textColor, DEFAULT_RENDER_SETTINGS.textColor),
    englishColorMode: sanitizeEnglishColorMode(src.englishColorMode),
    textOpacity: Number(clampNum(src.textOpacity, 0.50, 1.0, DEFAULT_RENDER_SETTINGS.textOpacity).toFixed(2)),
    textShadowStrength: Number(clampNum(src.textShadowStrength, 0.0, 2.0, DEFAULT_RENDER_SETTINGS.textShadowStrength).toFixed(2)),
    textGlowStrength: Number(clampNum(src.textGlowStrength, 0.0, 1.5, DEFAULT_RENDER_SETTINGS.textGlowStrength).toFixed(2)),
    textGlowColor: sanitizeGlowColor(src.textGlowColor),
    textStrokeWidthScale: Number(clampNum(src.textStrokeWidthScale, 0.0, 2.5, DEFAULT_RENDER_SETTINGS.textStrokeWidthScale).toFixed(2)),
    textBackdrop: sanitizeTextBackdrop(src.textBackdrop),
    textBackdropOpacity: Number(clampNum(src.textBackdropOpacity, 0.0, 0.85, DEFAULT_RENDER_SETTINGS.textBackdropOpacity).toFixed(2)),

    colorFilter: sanitizeColorFilter(src.colorFilter),
    videoExposure: Number(clampNum(src.videoExposure, 0.30, 1.40, DEFAULT_RENDER_SETTINGS.videoExposure).toFixed(2)),
    videoContrast: Number(clampNum(src.videoContrast, 0.70, 1.50, DEFAULT_RENDER_SETTINGS.videoContrast).toFixed(2)),
    videoFade: Number(clampNum(src.videoFade, 0.0, 0.45, DEFAULT_RENDER_SETTINGS.videoFade).toFixed(2)),
    videoDimOpacity: Number(clampNum(src.videoDimOpacity, 0.0, 0.85, DEFAULT_RENDER_SETTINGS.videoDimOpacity).toFixed(2)),
    videoSaturation: Number(clampNum(src.videoSaturation, 0.0, 1.80, DEFAULT_RENDER_SETTINGS.videoSaturation).toFixed(2)),
    videoWarmth: Number(clampNum(src.videoWarmth, -0.50, 0.50, DEFAULT_RENDER_SETTINGS.videoWarmth).toFixed(2)),
    videoTint: Number(clampNum(src.videoTint, -0.40, 0.40, DEFAULT_RENDER_SETTINGS.videoTint).toFixed(2)),
    videoSharpen: Number(clampNum(src.videoSharpen, 0.0, 1.0, DEFAULT_RENDER_SETTINGS.videoSharpen).toFixed(2)),

    vignetteStrength: Number(clampNum(src.vignetteStrength, 0.0, 1.0, DEFAULT_RENDER_SETTINGS.vignetteStrength).toFixed(2)),
    filmGrain: Number(clampNum(src.filmGrain, 0.0, 1.0, DEFAULT_RENDER_SETTINGS.filmGrain).toFixed(2)),
    dreamGlow: Number(clampNum(src.dreamGlow, 0.0, 1.0, DEFAULT_RENDER_SETTINGS.dreamGlow).toFixed(2)),
    chromaticAberration: Number(clampNum(src.chromaticAberration, 0.0, 1.0, DEFAULT_RENDER_SETTINGS.chromaticAberration).toFixed(2)),
    vhsScanlines: Number(clampNum(src.vhsScanlines, 0.0, 1.0, DEFAULT_RENDER_SETTINGS.vhsScanlines).toFixed(2)),
    softFocus: Number(clampNum(src.softFocus, 0.0, 1.0, DEFAULT_RENDER_SETTINGS.softFocus).toFixed(2)),
    letterboxPct: Math.round(clampNum(src.letterboxPct, 0, 18, DEFAULT_RENDER_SETTINGS.letterboxPct)),
    scrimMode: sanitizeScrimMode(src.scrimMode),
    scrimStrength: Number(clampNum(src.scrimStrength, 0.0, 0.85, DEFAULT_RENDER_SETTINGS.scrimStrength).toFixed(2)),
    cameraMotion: sanitizeCameraMotion(src.cameraMotion),
    cameraMotionIntensity: Number(clampNum(src.cameraMotionIntensity, 0.10, 1.0, DEFAULT_RENDER_SETTINGS.cameraMotionIntensity).toFixed(2)),
    mirrorVideo: typeof src.mirrorVideo === 'boolean' ? src.mirrorVideo : DEFAULT_RENDER_SETTINGS.mirrorVideo,

    animationType: sanitizeAnimationType(src.animationType),
    exitAnimation: sanitizeExitAnimation(src.exitAnimation),
    transitionSeconds: Number(clampNum(src.transitionSeconds, 0.15, 1.10, DEFAULT_RENDER_SETTINGS.transitionSeconds).toFixed(2)),
    motionDistancePx: Math.round(clampNum(src.motionDistancePx, 0, 64, DEFAULT_RENDER_SETTINGS.motionDistancePx)),
  };
}

export function resolveEnglishColor(settings: RenderSettings): string {
  switch (settings.englishColorMode) {
    case 'pure-white':
      return '#FFFFFF';
    case 'muted-silver':
      return '#CBD5E1';
    case 'soft-gold':
      return '#E8D4A2';
    case 'match':
    default:
      return settings.textColor;
  }
}

export function resolveGlowColor(settings: RenderSettings): string {
  if (!settings.textGlowColor || settings.textGlowColor === 'auto') {
    return settings.textColor;
  }
  return settings.textGlowColor;
}

type Matrix3x3 = [
  [number, number, number],
  [number, number, number],
  [number, number, number],
];

const IDENTITY_3X3: Matrix3x3 = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];

const FILTER_MATRICES: Record<ColorFilterId, Matrix3x3> = {
  none: IDENTITY_3X3,
  'warm-vintage': [
    [1.08, 0.04, -0.02],
    [0.02, 1.00, -0.02],
    [-0.03, 0.02, 0.86],
  ],
  'teal-orange': [
    [1.10, -0.04, -0.04],
    [-0.02, 1.02, 0.04],
    [-0.06, 0.06, 1.04],
  ],
  'emerald-night': [
    [0.94, 0.02, -0.02],
    [0.01, 1.06, 0.02],
    [-0.04, 0.04, 0.94],
  ],
  'golden-hour': [
    [1.14, 0.06, -0.04],
    [0.03, 1.02, -0.02],
    [-0.06, 0.00, 0.82],
  ],
  'cool-mist': [
    [0.90, 0.02, 0.04],
    [0.00, 0.98, 0.04],
    [0.02, 0.04, 1.12],
  ],
  'sepia-archival': [
    [0.605, 0.500, 0.123],
    [0.227, 0.796, 0.109],
    [0.177, 0.347, 0.435],
  ],
};

function multiplyMatrices3x3(a: Matrix3x3, b: Matrix3x3): Matrix3x3 {
  const out: Matrix3x3 = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, 0],
  ];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r][c] = a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c];
    }
  }
  return out;
}

export function computeServerColorMatrix(settings: RenderSettings): Matrix3x3 {
  const s = clampNum(settings.videoSaturation, 0, 1.8, 1.0);
  const inv = 1 - s;
  const satMat: Matrix3x3 = [
    [0.2126 * inv + s, 0.7152 * inv, 0.0722 * inv],
    [0.2126 * inv, 0.7152 * inv + s, 0.0722 * inv],
    [0.2126 * inv, 0.7152 * inv, 0.0722 * inv + s],
  ];
  const warmth = clampNum(settings.videoWarmth, -0.5, 0.5, 0);
  const tint = clampNum(settings.videoTint, -0.4, 0.4, 0);
  const rGain = clampNum(1 + warmth * 0.35 + tint * 0.12, 0.5, 1.65, 1);
  const gGain = clampNum(1 - tint * 0.28, 0.5, 1.65, 1);
  const bGain = clampNum(1 - warmth * 0.35 + tint * 0.12, 0.5, 1.65, 1);
  const tempMat: Matrix3x3 = [
    [rGain, 0, 0],
    [0, gGain, 0],
    [0, 0, bGain],
  ];
  const lutMat = FILTER_MATRICES[settings.colorFilter] || IDENTITY_3X3;
  return multiplyMatrices3x3(lutMat, multiplyMatrices3x3(tempMat, satMat));
}

function isMatrixIdentity(m: Matrix3x3, eps = 0.004): boolean {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const target = r === c ? 1 : 0;
      if (Math.abs(m[r][c] - target) > eps) return false;
    }
  }
  return true;
}

export interface SourceColorInfo {
  inMatrix: 'bt709' | 'bt601' | 'bt2020';
  inRange: 'tv' | 'pc';
  videoStartSec?: number;
  audioStartSec?: number;
}

export async function probeSourceColorInfo(file: string, fallbackWidth = 720, fallbackHeight = 1280): Promise<SourceColorInfo> {
  try {
    const { stdout } = await run(
      'ffprobe',
      [
        '-v', 'error',
        '-show_entries', 'stream=codec_type,width,height,pix_fmt,color_space,color_range,start_time',
        '-of', 'json',
        file,
      ],
      { timeoutMs: 15_000 },
    );
    const parsed = JSON.parse(stdout) as { streams?: Array<Record<string, unknown>> };
    const streams = parsed.streams || [];
    const stream = streams.find((s) => s.codec_type === 'video') || streams[0] || {};
    const audioStream = streams.find((s) => s.codec_type === 'audio');
    const cs = String(stream.color_space || '').toLowerCase();
    const cr = String(stream.color_range || '').toLowerCase();
    const pix = String(stream.pix_fmt || '').toLowerCase();
    const w = Number(stream.width || fallbackWidth);
    const h = Number(stream.height || fallbackHeight);
    const rawStart = Number(stream.start_time);
    const videoStartSec = Number.isFinite(rawStart) ? rawStart : 0;
    const rawAudioStart = Number(audioStream?.start_time);
    const audioStartSec = Number.isFinite(rawAudioStart) ? rawAudioStart : 0;

    let inMatrix: SourceColorInfo['inMatrix'] = Math.max(w, h) >= 720 ? 'bt709' : 'bt601';
    if (cs === 'bt470bg' || cs === 'smpte170m' || cs === 'fcc' || cs === 'bt470') {
      inMatrix = 'bt601';
    } else if (cs === 'bt2020nc' || cs === 'bt2020c') {
      inMatrix = 'bt2020';
    } else if (cs === 'bt709') {
      inMatrix = 'bt709';
    }

    const inRange: SourceColorInfo['inRange'] = cr === 'pc' || pix.startsWith('yuvj') ? 'pc' : 'tv';
    return { inMatrix, inRange, videoStartSec, audioStartSec };
  } catch {
    return {
      inMatrix: Math.max(fallbackWidth, fallbackHeight) >= 720 ? 'bt709' : 'bt601',
      inRange: 'tv',
      videoStartSec: 0,
      audioStartSec: 0,
    };
  }
}

/**
 * Aligns container audio timestamps strictly to the video-stream frame-0 origin clock
 * (`t = 0` corresponds to container `videoStartSec`), used identically by extraction,
 * single-pass render, and chunked concat muxing so audio and captions share one master clock.
 */
export function buildVideoOriginAudioFilter(
  videoStartSec = 0,
  audioStartSec = 0,
  totalDurationSec?: number,
): string {
  const vStart = Number.isFinite(videoStartSec) ? videoStartSec : 0;
  const aStart = Number.isFinite(audioStartSec) ? audioStartSec : 0;
  const delta = aStart - vStart;
  const parts: string[] = [];
  if (delta < -0.002) {
    // Audio starts BEFORE video frame 0: trim leading pre-video audio so output starts at video frame 0.
    parts.push(`atrim=start=${(-delta).toFixed(6)}`, 'asetpts=PTS-STARTPTS');
  } else if (Math.abs(vStart) > 0.002) {
    // Shift audio timestamps by -videoStartSec so PTS=0 is video frame 0; aresample first_pts=0 then pads
    // exact (aStart - vStart) silence automatically without double-delaying via adelay.
    parts.push(`asetpts=PTS${vStart > 0 ? `-${vStart.toFixed(6)}` : `+${(-vStart).toFixed(6)}`}/TB`);
  }
  parts.push('aresample=async=1:first_pts=0');
  if (typeof totalDurationSec === 'number' && Number.isFinite(totalDurationSec) && totalDurationSec > 0) {
    const durStr = totalDurationSec.toFixed(6);
    parts.push(`apad=whole_dur=${durStr}`, `atrim=start=0:end=${durStr}`, 'asetpts=PTS-STARTPTS');
  }
  return parts.join(',');
}

/**
 * Extends video origin audio filter with a pitch-shift + subtle spectral EQ
 * anti-fingerprinting chain while keeping exact sample timing locked to the
 * video clock (tempo=1.0, no echo tail, final apad/atrim clamp after rubberband).
 */
export function buildAntiFingerprintAudioFilter(
  videoStartSec = 0,
  audioStartSec = 0,
  totalDurationSec?: number,
): string {
  const vStart = Number.isFinite(videoStartSec) ? videoStartSec : 0;
  const aStart = Number.isFinite(audioStartSec) ? audioStartSec : 0;
  const delta = aStart - vStart;
  const parts: string[] = [];
  if (delta < -0.002) {
    parts.push(`atrim=start=${(-delta).toFixed(6)}`, 'asetpts=PTS-STARTPTS');
  } else if (Math.abs(vStart) > 0.002) {
    parts.push(`asetpts=PTS${vStart > 0 ? `-${vStart.toFixed(6)}` : `+${(-vStart).toFixed(6)}`}/TB`);
  }
  parts.push(
    'aresample=async=1:first_pts=0',
    'rubberband=pitch=1.04:tempo=1.0:transients=smooth:window=short',
    'highpass=f=80',
    'lowpass=f=14000',
    'equalizer=f=3000:width_type=o:width=1:g=-1.5',
    'aresample=async=1:first_pts=0',
  );
  if (typeof totalDurationSec === 'number' && Number.isFinite(totalDurationSec) && totalDurationSec > 0) {
    const durStr = totalDurationSec.toFixed(6);
    parts.push(`apad=whole_dur=${durStr}`, `atrim=start=0:end=${durStr}`, 'asetpts=PTS-STARTPTS');
  }
  return parts.join(',');
}

export interface BaseFilterOptions {
  colorInfo?: SourceColorInfo;
  width?: number;
  height?: number;
  duration?: number;
  totalDuration?: number;
  timeOffset?: number;
  trimStartOffsetSec?: number;
  copyTsStartSec?: number;
  copyTsEndSec?: number;
  keepRgb?: boolean;
}

export function buildOriginalBaseFilter(settings: RenderSettings, options: BaseFilterOptions = {}): string {
  const inMatrix = options.colorInfo?.inMatrix || 'bt709';
  const inRange = options.colorInfo?.inRange || 'tv';
  const W = options.width || 720;
  const H = options.height || 1280;
  const totalDur = Math.max(0.5, options.totalDuration || options.duration || 8);
  const timeOffset = Math.max(0, options.timeOffset || 0);
  const trimOffset = Math.max(0, options.trimStartOffsetSec || 0);
  const resolutionScale = Math.min(W, H) / 720;

  // Normalize PTS and frame rate FIRST. When chunk rendering passes -copyts, convert stream
  // to CFR using original PTS and trim directly against absolute stream timestamps so open-GOP
  // B-frame pre-roll or container edit lists cannot desynchronize later chunks.
  const preSteps: string[] = [];
  if (typeof options.copyTsStartSec === 'number' && typeof options.copyTsEndSec === 'number') {
    preSteps.push(
      `[0:v]fps=fps=30:round=near`,
      `trim=start=${options.copyTsStartSec.toFixed(6)}:end=${options.copyTsEndSec.toFixed(6)},setpts=PTS-STARTPTS`,
    );
  } else {
    preSteps.push(`[0:v]setpts=PTS-STARTPTS,fps=fps=30:round=near`);
    if (trimOffset > 0.0005 && options.duration) {
      preSteps.push(`trim=start=${trimOffset.toFixed(6)}:duration=${(options.duration + 0.05).toFixed(6)},setpts=PTS-STARTPTS`);
    }
  }
  preSteps.push(
    `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos:in_color_matrix=${inMatrix}:in_range=${inRange}:out_color_matrix=bt709:out_range=pc,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=rgb24`,
  );

  const parts: string[] = [preSteps.join(',')];

  if (settings.mirrorVideo) {
    parts.push('hflip');
  }

  if (settings.cameraMotion !== 'none') {
    const intensity = clampNum(settings.cameraMotionIntensity, 0.1, 1.0, 0.5);
    const maxZoom = 0.14 * intensity;
    const dStr = totalDur.toFixed(2);
    const tExpr = timeOffset > 0.0001 ? `(t+${timeOffset.toFixed(3)})` : 't';
    if (settings.cameraMotion === 'slow-zoom-in') {
      parts.push(
        `scale=w='trunc(iw*(1+${maxZoom.toFixed(4)}*min(1,${tExpr}/${dStr}))/2)*2':h='trunc(ih*(1+${maxZoom.toFixed(4)}*min(1,${tExpr}/${dStr}))/2)*2':eval=frame:flags=bilinear`,
        `crop=w=${W}:h=${H}:x='(iw-ow)/2':y='(ih-oh)/2'`,
      );
    } else if (settings.cameraMotion === 'slow-zoom-out') {
      parts.push(
        `scale=w='trunc(iw*(1+${maxZoom.toFixed(4)}*(1-min(1,${tExpr}/${dStr})))/2)*2':h='trunc(ih*(1+${maxZoom.toFixed(4)}*(1-min(1,${tExpr}/${dStr})))/2)*2':eval=frame:flags=bilinear`,
        `crop=w=${W}:h=${H}:x='(iw-ow)/2':y='(ih-oh)/2'`,
      );
    } else if (settings.cameraMotion === 'gentle-pan') {
      const z = (1 + 0.08 * intensity).toFixed(4);
      const panFrac = (0.045 * intensity).toFixed(4);
      parts.push(
        `scale=w='trunc(iw*${z}/2)*2':h='trunc(ih*${z}/2)*2':flags=bilinear`,
        `crop=w=${W}:h=${H}:x='clip((iw-ow)/2+(min(1,${tExpr}/${dStr})-0.5)*iw*${panFrac},0,iw-ow)':y='(ih-oh)/2'`,
      );
    }
  }

  const mat = computeServerColorMatrix(settings);
  if (!isMatrixIdentity(mat)) {
    parts.push(
      `colorchannelmixer=rr=${mat[0][0].toFixed(4)}:rg=${mat[0][1].toFixed(4)}:rb=${mat[0][2].toFixed(4)}:` +
      `gr=${mat[1][0].toFixed(4)}:gg=${mat[1][1].toFixed(4)}:gb=${mat[1][2].toFixed(4)}:` +
      `br=${mat[2][0].toFixed(4)}:bg=${mat[2][1].toFixed(4)}:bb=${mat[2][2].toFixed(4)}`,
    );
  }

  // Apply exposure, contrast, and faded blacks BEFORE sharpen/softFocus/dreamGlow/chromaticAberration
  // (matching browser SVG <filter> order; dim layer is applied AFTER glow/blur).
  const needsPreToneLut =
    Math.abs(settings.videoExposure - 1) > 0.005 ||
    Math.abs(settings.videoContrast - 1) > 0.005 ||
    settings.videoFade > 0.005;

  if (needsPreToneLut) {
    const exp = settings.videoExposure.toFixed(4);
    const c = settings.videoContrast.toFixed(4);
    const fadeKeep = Math.max(0, 1 - settings.videoFade).toFixed(4);
    const fadeLift = (settings.videoFade * 42).toFixed(3);
    const expr = `'clip(clip((clip(val*${exp},0,255)-127.5)*${c}+127.5,0,255)*${fadeKeep}+${fadeLift},0,255)'`;
    parts.push(`lutrgb=r=${expr}:g=${expr}:b=${expr}`);
  }

  const hasPlanarFx =
    settings.videoSharpen > 0.01 ||
    settings.softFocus > 0.01 ||
    settings.dreamGlow > 0.01 ||
    settings.chromaticAberration > 0.01;

  let chain = parts.join(',');

  // Bracket all planar filters (convolution, gblur, blend=screen, rgbashift) strictly inside
  // format=gbrp ... format=rgb24 so FFmpeg NEVER auto-inserts yuv444p/bt601 conversions!
  if (hasPlanarFx) {
    chain += ',format=gbrp';
    if (settings.videoSharpen > 0.01) {
      const a = settings.videoSharpen * 0.6;
      const negA = (-a).toFixed(3);
      const center = (1 + 4 * a).toFixed(3);
      const k = `0 ${negA} 0 ${negA} ${center} ${negA} 0 ${negA} 0`;
      chain += `,convolution='${k}:${k}:${k}:0 0 0 0 1 0 0 0 0'`;
    }
    if (settings.softFocus > 0.01) {
      const sigma = Math.max(0.2, settings.softFocus * 2.2 * resolutionScale).toFixed(2);
      chain += `,gblur=sigma=${sigma}`;
    }
    if (settings.dreamGlow > 0.01) {
      const sigma = Math.max(1.5, (4 + settings.dreamGlow * 14) * resolutionScale).toFixed(1);
      const op = (settings.dreamGlow * 0.55).toFixed(2);
      chain += `,split[dgA][dgB];[dgB]gblur=sigma=${sigma}[dgBlur];[dgA][dgBlur]blend=all_mode=screen:all_opacity=${op}:shortest=1`;
    }
    if (settings.chromaticAberration > 0.01) {
      const shift = Math.max(1, Math.round(settings.chromaticAberration * 6 * resolutionScale));
      const vShift = Math.round(shift * 0.4);
      chain += `,rgbashift=rh=${shift}:bh=-${shift}:rv=${vShift}:bv=-${vShift}:edge=smear`;
    }
    chain += ',format=rgb24';
  }

  const postParts: string[] = [];
  if (settings.videoDimOpacity > 0.005) {
    const dimMul = Math.max(0, 1 - settings.videoDimOpacity).toFixed(4);
    const dimExpr = `'clip(val*${dimMul},0,255)'`;
    postParts.push(`lutrgb=r=${dimExpr}:g=${dimExpr}:b=${dimExpr}`);
  }
  if (settings.filmGrain > 0.01) {
    const grain = Math.max(1, Math.round(settings.filmGrain * 18));
    postParts.push('format=gbrp', `noise=alls=${grain}:allf=t+u`, 'format=rgb24');
  }
  if (!options.keepRgb) {
    postParts.push('scale=in_color_matrix=bt709:in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p');
  }

  if (postParts.length) {
    chain += `,${postParts.join(',')}`;
  }

  return `${chain}[v0]`;
}

export type AnimatedOverlayTiming = AnimatedTimingWindow<QuranAyahSegment>;

export function buildStaticFxSvg(
  width: number,
  height: number,
  settings: RenderSettings,
  backgroundMode: BackgroundMode,
): string | null {
  const els: string[] = [];
  const defs: string[] = [];

  if (backgroundMode === 'original' && settings.vhsScanlines > 0.01) {
    const scanAlpha = Math.min(0.45, settings.vhsScanlines * 0.34).toFixed(3);
    const step = Math.max(4, Math.round(height / 240));
    const lineH = Math.max(1, Math.floor(step / 2));
    defs.push(
      `<pattern id="scanlines" width="4" height="${step}" patternUnits="userSpaceOnUse">` +
      `<rect x="0" y="0" width="4" height="${lineH}" fill="rgba(0,0,0,${scanAlpha})"/>` +
      `</pattern>`,
    );
    els.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#scanlines)"/>`);
  }

  if (backgroundMode === 'original' && settings.scrimMode !== 'none' && settings.scrimStrength > 0.01) {
    const alpha = Math.min(0.85, Math.max(0, settings.scrimStrength));
    const center = Math.max(18, Math.min(82, settings.verticalPositionPct));
    if (settings.scrimMode === 'center-band') {
      const topStop = Math.max(0, center - 24).toFixed(1);
      const mid1 = Math.max(0, center - 9).toFixed(1);
      const mid2 = Math.min(100, center + 9).toFixed(1);
      const botStop = Math.min(100, center + 24).toFixed(1);
      defs.push(
        `<linearGradient id="scrimGrad" x1="0" y1="0" x2="0" y2="1">` +
        `<stop offset="${topStop}%" stop-color="#000000" stop-opacity="0"/>` +
        `<stop offset="${mid1}%" stop-color="#000000" stop-opacity="${alpha.toFixed(2)}"/>` +
        `<stop offset="${mid2}%" stop-color="#000000" stop-opacity="${alpha.toFixed(2)}"/>` +
        `<stop offset="${botStop}%" stop-color="#000000" stop-opacity="0"/>` +
        `</linearGradient>`,
      );
    } else if (settings.scrimMode === 'bottom-gradient') {
      defs.push(
        `<linearGradient id="scrimGrad" x1="0" y1="0" x2="0" y2="1">` +
        `<stop offset="35%" stop-color="#000000" stop-opacity="0"/>` +
        `<stop offset="68%" stop-color="#000000" stop-opacity="${(alpha * 0.65).toFixed(2)}"/>` +
        `<stop offset="100%" stop-color="#000000" stop-opacity="${Math.min(0.92, alpha * 1.15).toFixed(2)}"/>` +
        `</linearGradient>`,
      );
    } else {
      defs.push(
        `<linearGradient id="scrimGrad" x1="0" y1="0" x2="0" y2="1">` +
        `<stop offset="0%" stop-color="#000000" stop-opacity="${alpha.toFixed(2)}"/>` +
        `<stop offset="32%" stop-color="#000000" stop-opacity="0"/>` +
        `<stop offset="68%" stop-color="#000000" stop-opacity="0"/>` +
        `<stop offset="100%" stop-color="#000000" stop-opacity="${alpha.toFixed(2)}"/>` +
        `</linearGradient>`,
      );
    }
    els.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#scrimGrad)"/>`);
  }

  // Elliptical farthest-corner radial vignette matching CSS radial-gradient(ellipse at center, ...)
  if (backgroundMode === 'original' && settings.vignetteStrength > 0.01) {
    const clearStop = Math.max(18, 56 - settings.vignetteStrength * 34).toFixed(0);
    const edgeAlpha = Math.min(0.92, settings.vignetteStrength * 0.88).toFixed(2);
    defs.push(
      `<radialGradient id="vignetteGrad" gradientUnits="objectBoundingBox" cx="0.5" cy="0.5" r="0.7071">` +
      `<stop offset="${clearStop}%" stop-color="#000000" stop-opacity="0"/>` +
      `<stop offset="100%" stop-color="#000000" stop-opacity="${edgeAlpha}"/>` +
      `</radialGradient>`,
    );
    els.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="url(#vignetteGrad)"/>`);
  }

  if (backgroundMode === 'original' && settings.letterboxPct > 0) {
    const barH = Math.max(2, Math.round((height * settings.letterboxPct) / 100));
    els.push(
      `<rect x="0" y="0" width="${width}" height="${barH}" fill="#000000"/>`,
      `<rect x="0" y="${height - barH}" width="${width}" height="${barH}" fill="#000000"/>`,
    );
  }

  if (settings.watermarkText.trim()) {
    const safeFrame = getTikTokSafeFrame(width, height);
    const safeHandle = escapeXml(settings.watermarkText.trim());
    const wmSize = Math.max(12, Math.round(Math.min(width, height) * 0.024));
    const barPx = settings.letterboxPct > 0 ? Math.round((height * settings.letterboxPct) / 100) : 0;
    const rawWmY = Math.round(height - barPx - Math.max(24, height * 0.038));
    const wmY = Math.min(safeFrame.bottom - Math.max(12, Math.round(wmSize * 0.8)), rawWmY);
    const op = clampNum(settings.watermarkOpacity, 0.1, 0.9, 0.55).toFixed(2);
    els.push(
      `<text x="${safeFrame.centerX}" y="${wmY + 1}" text-anchor="middle" dominant-baseline="central" font-family="'Liberation Sans', 'DejaVu Sans', sans-serif" font-size="${wmSize}" letter-spacing="1.2" fill="rgba(0,0,0,0.55)" opacity="${op}">${safeHandle}</text>`,
      `<text x="${safeFrame.centerX}" y="${wmY}" text-anchor="middle" dominant-baseline="central" font-family="'Liberation Sans', 'DejaVu Sans', sans-serif" font-size="${wmSize}" letter-spacing="1.2" fill="#FFFFFF" opacity="${op}">${safeHandle}</text>`,
    );
  }

  if (!els.length) return null;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${defs.length ? `<defs>${defs.join('')}</defs>` : ''}${els.join('')}</svg>`;
}

function buildSegmentSvg(args: {
  width: number;
  height: number;
  backgroundMode: BackgroundMode;
  settings: RenderSettings;
  segment: QuranAyahSegment;
  includeArabic?: boolean;
  includeEnglish?: boolean;
  extraBlurPx?: number;
}): {
  svg: string;
  arSize: number;
  enSize: number;
  arLines: string[];
  enLines: string[];
  groupHeight: number;
  fitsScreen: boolean;
  showAyahNumber: boolean;
} {
  const { width, height, backgroundMode, settings, segment } = args;
  const includeArabic = args.includeArabic !== false;
  const includeEnglish = args.includeEnglish !== false && settings.showEnglish;
  const resolutionScale = Math.min(width, height) / 720;
  const enLetterSpacing = Number((settings.englishLetterSpacing * resolutionScale).toFixed(2));
  const layout = computeSegmentTextLayout({
    width,
    height,
    settings: isBlackBackgroundMode(backgroundMode) ? { ...settings, lockFontSize: true } : settings,
    segment,
  });
  const {
    arSize,
    enSize,
    arLines,
    arLineScaleX,
    enLines,
    arStep,
    enStep,
    gap,
    groupHeight,
    totalStackHeight,
    stackTop,
    top,
    centerX,
    contentWidth,
    fitsScreen,
    showAyahNumber,
    refSize,
    safeFrame,
  } = layout;

  const defs: string[] = [];
  const bgEls: string[] = [];
  const textEls: string[] = [];

  if (settings.textBackdrop !== 'none' && settings.textBackdropOpacity > 0.01 && includeArabic) {
    const padX = Math.round(24 * resolutionScale);
    const padY = Math.round(16 * resolutionScale);
    const strokeW = settings.textBackdrop === 'glass-card' ? Math.max(1.2, 1.4 * resolutionScale) : 0;
    const margin = Math.ceil(strokeW / 2) + 1;
    const bx = Math.max(safeFrame.left + margin, Math.round(centerX - contentWidth / 2 - padX));
    const maxRight = safeFrame.right - margin;
    const bw = Math.max(0, Math.min(maxRight - bx, contentWidth + padX * 2));
    const by = Math.max(safeFrame.top + margin, stackTop - padY);
    const bh = Math.max(0, Math.min(safeFrame.bottom - margin - by, totalStackHeight + padY * 2));
    const rx = settings.textBackdrop === 'soft-pill' ? Math.round(Math.min(44 * resolutionScale, bh / 2)) : Math.round(18 * resolutionScale);
    const fillAlpha = settings.textBackdropOpacity.toFixed(2);
    const strokeAttr = settings.textBackdrop === 'glass-card'
      ? ` stroke="rgba(255,255,255,0.22)" stroke-width="${strokeW.toFixed(1)}"`
      : '';
    bgEls.push(`<rect x="${bx}" y="${by}" width="${bw}" height="${bh}" rx="${rx}" fill="rgba(8,12,10,${fillAlpha})"${strokeAttr}/>`);
  }

  const shadowStrength = settings.textShadowStrength;
  const strokeScale = settings.textStrokeWidthScale;
  const useShadow = backgroundMode === 'original' && (shadowStrength > 0.02 || strokeScale > 0.02);
  // Match Live CSS Preview -webkit-text-stroke (0.45 * max(0.2,s) * strokeScale on ~380px stage => ~0.85 * resolutionScale on 720p)
  const arStroke = Math.max(0, 0.85 * resolutionScale * Math.max(0.2, shadowStrength) * strokeScale);
  const enStroke = Math.max(0, 0.72 * resolutionScale * Math.max(0.2, shadowStrength) * strokeScale);
  const shadowOffsetY = Math.max(1.5, 4.0 * Math.min(1.5, shadowStrength) * resolutionScale);
  const shadowAlpha = Math.min(0.88, 0.66 * shadowStrength).toFixed(2);
  const outlineAlpha = Math.min(0.90, 0.66 * Math.max(0.4, shadowStrength)).toFixed(2);
  const arFillHex = escapeXml(settings.textColor);
  const enFillHex = escapeXml(resolveEnglishColor(settings));

  const glowStrength = settings.textGlowStrength;
  const glowHex = escapeXml(resolveGlowColor(settings));
  if (glowStrength > 0.02) {
    const innerGlowStd = Math.max(2.0, 5.2 * glowStrength * resolutionScale).toFixed(2);
    const outerGlowStd = Math.max(4.5, 13.0 * glowStrength * resolutionScale).toFixed(2);
    defs.push(
      `<filter id="textGlowInner" x="-50%" y="-80%" width="200%" height="260%">` +
      `<feGaussianBlur stdDeviation="${innerGlowStd}"/>` +
      `</filter>`,
      `<filter id="textGlowOuter" x="-60%" y="-100%" width="220%" height="300%">` +
      `<feGaussianBlur stdDeviation="${outerGlowStd}"/>` +
      `</filter>`,
    );
  }
  if (useShadow && shadowStrength > 0.02) {
    const shadowStd = Math.max(1.2, 3.6 * shadowStrength * resolutionScale).toFixed(2);
    defs.push(
      `<filter id="textShadowBlur" x="-40%" y="-60%" width="180%" height="220%">` +
      `<feGaussianBlur stdDeviation="${shadowStd}"/>` +
      `</filter>`,
    );
  }
  if (args.extraBlurPx && args.extraBlurPx > 0.1) {
    defs.push(
      `<filter id="motionBlur" x="-20%" y="-20%" width="140%" height="140%">` +
      `<feGaussianBlur stdDeviation="${args.extraBlurPx.toFixed(2)}"/>` +
      `</filter>`,
    );
  }

  const enFontFamily = settings.englishFontStyle === 'regular'
    ? `'Noto Sans', 'Liberation Sans', 'DejaVu Sans', sans-serif`
    : `'Inter 18pt', 'Noto Sans', 'DejaVu Sans', sans-serif`;
  const enFontStyle = settings.englishFontStyle === 'regular' ? 'normal' : 'italic';
  const letterSpacingAttr = Math.abs(enLetterSpacing) > 0.02 ? ` letter-spacing="${enLetterSpacing}px"` : '';
  // Proportional ink stroke weight calibrated to BENCHMARK_CORRECT_VIDEO_ac81ca4e.mp4
  // (1280x960 reference: arSize=69px -> +1.60px, enSize=38px italic -> +1.00px) so smaller
  // portrait captions (e.g. 54px/30px on 1080x1920) stay crisp instead of bloated.
  const arInkStroke = 1.60 * (arSize / 69);
  const enInkStroke = settings.englishFontStyle === 'regular'
    ? 0.35 * (enSize / 28.5)
    : 1.00 * (enSize / 38);
  const arInkAttrs = `stroke="${arFillHex}" stroke-width="${arInkStroke.toFixed(2)}" stroke-linejoin="round" stroke-linecap="round" paint-order="stroke fill"`;
  const enInkAttrs = `stroke="${enFillHex}" stroke-width="${enInkStroke.toFixed(2)}" stroke-linejoin="round" stroke-linecap="round" paint-order="stroke fill"`;

  let y = top;
  if (includeArabic) {
    for (const [lineIndex, line] of arLines.entries()) {
      const cy = y + arStep / 2;
      // DigitalKhatt's ASCII space advance is narrow in librsvg and ignores SVG word-spacing for RTL Arabic;
      // pairing ASCII space with U+2009 thin space keeps non-joining letters cleanly separated.
      const renderedLine = escapeXml(formatArabicForDigitalKhatt(line).replace(/ /g, ' \u2009'));
      const fitScale = arLineScaleX[lineIndex] ?? 1;
      const arFitTransform = fitScale < 0.9999
        ? ` transform="translate(${centerX} 0) scale(${fitScale.toFixed(4)} 1) translate(${-centerX} 0)"`
        : '';
      if (glowStrength > 0.02) {
        const outerOp = Math.min(0.60, 0.42 * glowStrength).toFixed(2);
        const innerOp = Math.min(0.90, 0.68 * glowStrength).toFixed(2);
        textEls.push(
          `<text x="${centerX}" y="${cy.toFixed(1)}" text-anchor="middle" dominant-baseline="central"${arFitTransform} font-family="'DigitalKhatt Madina Quranic AyahNum', 'DigitalKhatt Madina Quranic'" font-size="${arSize}" fill="${glowHex}" opacity="${outerOp}" filter="url(#textGlowOuter)" direction="rtl" xml:lang="ar">${renderedLine}</text>`,
          `<text x="${centerX}" y="${cy.toFixed(1)}" text-anchor="middle" dominant-baseline="central"${arFitTransform} font-family="'DigitalKhatt Madina Quranic AyahNum', 'DigitalKhatt Madina Quranic'" font-size="${arSize}" fill="${glowHex}" opacity="${innerOp}" filter="url(#textGlowInner)" direction="rtl" xml:lang="ar">${renderedLine}</text>`,
        );
      }
      if (useShadow && shadowStrength > 0.02) {
        textEls.push(
          `<text x="${centerX}" y="${(cy + shadowOffsetY).toFixed(1)}" text-anchor="middle" dominant-baseline="central"${arFitTransform} font-family="'DigitalKhatt Madina Quranic AyahNum', 'DigitalKhatt Madina Quranic'" font-size="${arSize}" fill="rgba(0,0,0,${shadowAlpha})" stroke="rgba(0,0,0,${shadowAlpha})" stroke-width="${arInkStroke.toFixed(2)}" stroke-linejoin="round" stroke-linecap="round" paint-order="stroke fill" filter="url(#textShadowBlur)" direction="rtl" xml:lang="ar">${renderedLine}</text>`,
        );
      }
      if (useShadow && arStroke > 0.05) {
        textEls.push(
          `<text x="${centerX}" y="${cy.toFixed(1)}" text-anchor="middle" dominant-baseline="central"${arFitTransform} font-family="'DigitalKhatt Madina Quranic AyahNum', 'DigitalKhatt Madina Quranic'" font-size="${arSize}" fill="none" stroke="rgba(0,0,0,${outlineAlpha})" stroke-width="${(arStroke + arInkStroke).toFixed(2)}" stroke-linejoin="round" stroke-linecap="round" direction="rtl" xml:lang="ar">${renderedLine}</text>`,
        );
      }
      textEls.push(
        `<text x="${centerX}" y="${cy.toFixed(1)}" text-anchor="middle" dominant-baseline="central"${arFitTransform} font-family="'DigitalKhatt Madina Quranic AyahNum', 'DigitalKhatt Madina Quranic'" font-size="${arSize}" fill="${arFillHex}" ${arInkAttrs} direction="rtl" xml:lang="ar">${renderedLine}</text>`,
      );
      y += arStep;
    }
  } else {
    y += arLines.length * arStep;
  }

  y += gap;
  if (includeEnglish) {
    for (const line of enLines) {
      const cy = y + enStep / 2;
      if (glowStrength > 0.02) {
        const outerOp = Math.min(0.55, 0.38 * glowStrength).toFixed(2);
        const innerOp = Math.min(0.86, 0.62 * glowStrength).toFixed(2);
        textEls.push(
          `<text x="${centerX}" y="${cy.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${enFontFamily}" font-style="${enFontStyle}" font-size="${enSize}"${letterSpacingAttr} fill="${glowHex}" opacity="${outerOp}" filter="url(#textGlowOuter)">${escapeXml(line)}</text>`,
          `<text x="${centerX}" y="${cy.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${enFontFamily}" font-style="${enFontStyle}" font-size="${enSize}"${letterSpacingAttr} fill="${glowHex}" opacity="${innerOp}" filter="url(#textGlowInner)">${escapeXml(line)}</text>`,
        );
      }
      if (useShadow && shadowStrength > 0.02) {
        textEls.push(
          `<text x="${centerX}" y="${(cy + shadowOffsetY).toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${enFontFamily}" font-style="${enFontStyle}" font-size="${enSize}"${letterSpacingAttr} fill="rgba(0,0,0,${shadowAlpha})" stroke="rgba(0,0,0,${shadowAlpha})" stroke-width="${enInkStroke.toFixed(2)}" stroke-linejoin="round" stroke-linecap="round" paint-order="stroke fill" filter="url(#textShadowBlur)">${escapeXml(line)}</text>`,
        );
      }
      if (useShadow && enStroke > 0.05) {
        textEls.push(
          `<text x="${centerX}" y="${cy.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${enFontFamily}" font-style="${enFontStyle}" font-size="${enSize}"${letterSpacingAttr} fill="none" stroke="rgba(0,0,0,${outlineAlpha})" stroke-width="${(enStroke + enInkStroke).toFixed(2)}" stroke-linejoin="round" stroke-linecap="round">${escapeXml(line)}</text>`,
        );
      }
      textEls.push(
        `<text x="${centerX}" y="${cy.toFixed(1)}" text-anchor="middle" dominant-baseline="central" font-family="${enFontFamily}" font-style="${enFontStyle}" font-size="${enSize}"${letterSpacingAttr} fill="${enFillHex}" ${enInkAttrs}>${escapeXml(line)}</text>`,
      );
      y += enStep;
    }
  }

  // Verse reference tag (positioned strictly inside TikTok safe zone)
  if (settings.verseRefPosition !== 'none' && includeArabic) {
    const refLabel = `${segment.surah}:${segment.ayah}`;
    const barPx = settings.letterboxPct > 0 ? Math.round((height * settings.letterboxPct) / 100) : 0;
    let rx = centerX;
    let ry = Math.round(stackTop + (refSize * 1.2) / 2);
    let anchor = 'middle';
    if (settings.verseRefPosition === 'below-english') {
      ry = Math.round(top + groupHeight + gap * 0.9 + (refSize * 1.2) / 2);
    } else if (settings.verseRefPosition === 'top-corner') {
      rx = safeFrame.left + 4;
      ry = Math.max(safeFrame.top + Math.round(refSize * 0.8), Math.round(barPx + Math.max(24, height * 0.04)));
      anchor = 'start';
    } else if (settings.verseRefPosition === 'bottom-corner') {
      rx = safeFrame.left + 4;
      ry = Math.min(safeFrame.bottom - Math.round(refSize * 0.9), Math.round(height - barPx - Math.max(24, height * 0.04)));
      anchor = 'start';
    }
    textEls.push(
      `<text x="${rx}" y="${ry + 1}" text-anchor="${anchor}" dominant-baseline="central" font-family="'Liberation Sans', 'DejaVu Sans', sans-serif" font-size="${refSize}" letter-spacing="1.4" fill="rgba(0,0,0,0.65)">${escapeXml(refLabel)}</text>`,
      `<text x="${rx}" y="${ry}" text-anchor="${anchor}" dominant-baseline="central" font-family="'Liberation Sans', 'DejaVu Sans', sans-serif" font-size="${refSize}" letter-spacing="1.4" fill="#E8D4A2" opacity="0.90">${escapeXml(refLabel)}</text>`,
    );
  }

  const groupContent = `${bgEls.join('')}${textEls.join('')}`;
  const wrapped = args.extraBlurPx && args.extraBlurPx > 0.1
    ? `<g filter="url(#motionBlur)">${groupContent}</g>`
    : groupContent;

  return {
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${defs.length ? `<defs>${defs.join('')}</defs>` : ''}${wrapped}</svg>`,
    arSize,
    enSize,
    arLines,
    enLines,
    groupHeight,
    fitsScreen,
    showAyahNumber,
  };
}

interface OverlayRenderItem {
  timing: AnimatedOverlayTiming;
  pngPath: string;
  blurPngPath?: string;
  arPngPath?: string;
  enPngPath?: string;
  skipFadeIn?: boolean;
  skipFadeOut?: boolean;
}

function shouldUseSvgPrimaryRenderer(_settings: RenderSettings): boolean {
  // Always use the unified SVG/librsvg renderer so DigitalKhatt Madina Quranic AyahNum shaping,
  // ornate auto-medallions, glows, backdrop cards, drop shadows, and CSS preview parity stay 1:1.
  return true;
}

export interface PngAlphaBounds {
  width: number;
  height: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  hasPixels: boolean;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-Node RGBA PNG non-transparent pixel bounding box measurement (zero subprocess overhead).
 */
export function measurePngAlphaBounds(pngBuffer: Buffer, alphaThreshold = 20): PngAlphaBounds | null {
  if (pngBuffer.length < 33) return null;
  if (
    pngBuffer[0] !== 0x89 || pngBuffer[1] !== 0x50 || pngBuffer[2] !== 0x4e || pngBuffer[3] !== 0x47 ||
    pngBuffer[4] !== 0x0d || pngBuffer[5] !== 0x0a || pngBuffer[6] !== 0x1a || pngBuffer[7] !== 0x0a
  ) {
    return null;
  }
  let pos = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatParts: Buffer[] = [];

  while (pos + 8 <= pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(pos);
    const type = pngBuffer.toString('ascii', pos + 4, pos + 8);
    const dataStart = pos + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > pngBuffer.length) break;
    if (type === 'IHDR' && len >= 13) {
      width = pngBuffer.readUInt32BE(dataStart);
      height = pngBuffer.readUInt32BE(dataStart + 4);
      bitDepth = pngBuffer[dataStart + 8];
      colorType = pngBuffer[dataStart + 9];
      interlace = pngBuffer[dataStart + 12];
    } else if (type === 'IDAT') {
      idatParts.push(pngBuffer.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    pos = dataEnd + 4;
  }

  if (!width || !height || bitDepth !== 8 || interlace !== 0 || (colorType !== 6 && colorType !== 4)) {
    return null;
  }
  const bpp = colorType === 6 ? 4 : 2;
  const alphaOffset = bpp - 1;
  const stride = width * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idatParts));
  if (raw.length < height * (1 + stride)) return null;

  let prevRow = new Uint8Array(stride);
  let curRow = new Uint8Array(stride);
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + stride);
    const filter = raw[rowStart];
    for (let x = 0; x < stride; x++) {
      const s = raw[rowStart + 1 + x];
      const a = x >= bpp ? curRow[x - bpp] : 0;
      const b = prevRow[x];
      const c = x >= bpp ? prevRow[x - bpp] : 0;
      let val = s;
      if (filter === 1) val = (s + a) & 0xff;
      else if (filter === 2) val = (s + b) & 0xff;
      else if (filter === 3) val = (s + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) val = (s + paethPredictor(a, b, c)) & 0xff;
      curRow[x] = val;
    }
    for (let px = 0; px < width; px++) {
      const a = curRow[px * bpp + alphaOffset];
      if (a >= alphaThreshold) {
        if (px < minX) minX = px;
        if (px > maxX) maxX = px;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    const swap = prevRow;
    prevRow = curRow;
    curRow = swap;
  }

  if (maxX < minX || maxY < minY) {
    return { width, height, minX: 0, maxX: 0, minY: 0, maxY: 0, hasPixels: false };
  }
  return { width, height, minX, maxX, minY, maxY, hasPixels: true };
}

export async function renderOverlaysWithSvg(args: {
  width: number;
  height: number;
  duration: number;
  overlayDir: string;
  backgroundMode: BackgroundMode;
  segments: QuranAyahSegment[];
  renderSettings?: Partial<RenderSettings>;
  signal?: AbortSignal;
}) {
  const { width, height, duration, backgroundMode, segments, signal } = args;
  const settings = sanitizeRenderSettings(args.renderSettings);
  const safeFrame = getTikTokSafeFrame(width, height);
  const overlayDir = path.resolve(args.overlayDir);
  await fs.mkdir(overlayDir, { recursive: true });
  const fontsDir = path.resolve(path.dirname(ARABIC_FONT));
  const fontConfigPath = path.join(overlayDir, 'fonts.conf');
  await fs.writeFile(
    fontConfigPath,
    `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
  <dir>${escapeXml(fontsDir)}</dir>
</fontconfig>
`,
    'utf8',
  );
  const svgEnv = { ...process.env, FONTCONFIG_FILE: fontConfigPath };
  const svgFfmpeg = fsSync.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg';

  const sorted = normalizeRenderSegments(segments, duration);
  const usableSegments = sorted
    .map((seg) => {
      const start = Math.max(0, Math.min(duration, Number(seg.start)));
      const end = Math.max(start, Math.min(duration, Number(seg.end)));
      return { seg, start, end };
    })
    .filter((entry) => entry.end - entry.start >= 0.12);

  if (!usableSegments.length) {
    throw new Error('No usable Ayah segments were available to render.');
  }

  const layoutInfo: Array<Record<string, unknown>> = new Array(usableSegments.length);
  let nextIdx = 0;
  const workerCount = Math.min(4, usableSegments.length);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const frameIdx = nextIdx++;
        if (frameIdx >= usableSegments.length) break;
        const { seg, start, end } = usableSegments[frameIdx];

        const baseName = `ayah-${String(frameIdx).padStart(4, '0')}`;
        const frameFile = `${baseName}.png`;
        const svgPath = path.join(overlayDir, `${baseName}.svg`);
        const pngPath = path.join(overlayDir, frameFile);

        let segSettings = { ...settings };
        let rendered = buildSegmentSvg({
          width,
          height,
          backgroundMode,
          settings: segSettings,
          segment: seg,
        });
        await fs.writeFile(svgPath, rendered.svg, 'utf8');
        await run(
          svgFfmpeg,
          ['-y', '-hide_banner', '-loglevel', 'error', '-i', svgPath, '-frames:v', '1', '-pix_fmt', 'rgba', pngPath],
          { timeoutMs: 30_000, signal, env: svgEnv },
        );

        let pixelBounds = measurePngAlphaBounds(await fs.readFile(pngPath), 20);
        const isSafe = (b: PngAlphaBounds | null): boolean =>
          !b ||
          !b.hasPixels ||
          (b.minX >= safeFrame.left && b.maxX <= safeFrame.right && b.minY >= safeFrame.top && b.maxY <= safeFrame.bottom);

        // Empirical librsvg safety guard: if actual rendered RGBA ink/glow touches TikTok UI zones,
        // tighten scale/position for this frame and re-rasterize until strictly contained.
        for (let attempt = 0; attempt < 3 && !isSafe(pixelBounds) && pixelBounds; attempt++) {
          let adjusted = false;
          if (pixelBounds.minX < safeFrame.left || pixelBounds.maxX > safeFrame.right) {
            const leftOverflow = Math.max(0, safeFrame.left - pixelBounds.minX);
            const rightOverflow = Math.max(0, pixelBounds.maxX - safeFrame.right);
            const worstHalfOverflow = Math.max(leftOverflow, rightOverflow);
            const targetHalfW = Math.max(120, Math.min(safeFrame.centerX - safeFrame.left, safeFrame.right - safeFrame.centerX) - 6);
            const shrinkRatio = Math.max(0.76, Math.min(0.94, targetHalfW / (targetHalfW + worstHalfOverflow + 6)));
            const canTightenEnglishWrap = segSettings.showEnglish && segSettings.englishMaxWidthPct > 46;
            const unscaledBaseArSize = Math.max(
              18,
              Math.round(height >= width ? width * 0.040 : Math.min(width * 0.080, height * 0.094)),
            );
            const capArScaleFromRendered = rendered.arSize > 18
              ? ((rendered.arSize * shrinkRatio) - 1) / unscaledBaseArSize
              : segSettings.arabicSizeScale * shrinkRatio;
            segSettings = {
              ...segSettings,
              arabicSizeScale: Number(
                Math.max(0.55, Math.min(segSettings.arabicSizeScale * shrinkRatio, capArScaleFromRendered)).toFixed(2),
              ),
              englishMaxWidthPct: canTightenEnglishWrap
                ? Math.max(44, Math.round(segSettings.englishMaxWidthPct * 0.88))
                : segSettings.englishMaxWidthPct,
              englishSizeScale: canTightenEnglishWrap
                ? segSettings.englishSizeScale
                : Number(Math.max(0.50, segSettings.englishSizeScale * shrinkRatio).toFixed(2)),
            };
            adjusted = true;
          }
          if (pixelBounds.minY < safeFrame.top || pixelBounds.maxY > safeFrame.bottom) {
            const topOverflow = Math.max(0, safeFrame.top - pixelBounds.minY);
            const botOverflow = Math.max(0, pixelBounds.maxY - safeFrame.bottom);
            if (topOverflow > 0 && botOverflow > 0) {
              segSettings = {
                ...segSettings,
                arabicSizeScale: Number(Math.max(0.60, segSettings.arabicSizeScale * 0.90).toFixed(2)),
                englishSizeScale: Number(Math.max(0.50, segSettings.englishSizeScale * 0.90).toFixed(2)),
              };
            } else if (topOverflow > 0) {
              const deltaPct = Math.ceil((topOverflow / height) * 100) + 1;
              segSettings = { ...segSettings, verticalPositionPct: Math.min(72, segSettings.verticalPositionPct + deltaPct) };
            } else if (botOverflow > 0) {
              const deltaPct = Math.ceil((botOverflow / height) * 100) + 1;
              segSettings = { ...segSettings, verticalPositionPct: Math.max(25, segSettings.verticalPositionPct - deltaPct) };
            }
            adjusted = true;
          }
          if (!adjusted) break;
          rendered = buildSegmentSvg({
            width,
            height,
            backgroundMode,
            settings: segSettings,
            segment: seg,
          });
          await fs.writeFile(svgPath, rendered.svg, 'utf8');
          await run(
            svgFfmpeg,
            ['-y', '-hide_banner', '-loglevel', 'error', '-i', svgPath, '-frames:v', '1', '-pix_fmt', 'rgba', pngPath],
            { timeoutMs: 30_000, signal, env: svgEnv },
          );
          pixelBounds = measurePngAlphaBounds(await fs.readFile(pngPath), 20);
        }

        const withinTikTokSafeZone = isSafe(pixelBounds);

        if (segSettings.animationType === 'blur-reveal') {
          const blurSvgPath = path.join(overlayDir, `${baseName}-blur.svg`);
          const blurPngPath = path.join(overlayDir, `${baseName}-blur.png`);
          const blurSvg = buildSegmentSvg({
            width,
            height,
            backgroundMode,
            settings: segSettings,
            segment: seg,
            extraBlurPx: Math.max(3.5, Math.min(width, height) * 0.007),
          });
          await fs.writeFile(blurSvgPath, blurSvg.svg, 'utf8');
          await run(
            svgFfmpeg,
            ['-y', '-hide_banner', '-loglevel', 'error', '-i', blurSvgPath, '-frames:v', '1', '-pix_fmt', 'rgba', blurPngPath],
            { timeoutMs: 30_000, signal, env: svgEnv },
          );
        }

        if (segSettings.animationType === 'arabic-first' && segSettings.showEnglish) {
          const arSvgPath = path.join(overlayDir, `${baseName}-ar.svg`);
          const arPngPath = path.join(overlayDir, `${baseName}-ar.png`);
          const enSvgPath = path.join(overlayDir, `${baseName}-en.svg`);
          const enPngPath = path.join(overlayDir, `${baseName}-en.png`);
          const arOnly = buildSegmentSvg({ width, height, backgroundMode, settings: segSettings, segment: seg, includeArabic: true, includeEnglish: false });
          const enOnly = buildSegmentSvg({ width, height, backgroundMode, settings: segSettings, segment: seg, includeArabic: false, includeEnglish: true });
          await fs.writeFile(arSvgPath, arOnly.svg, 'utf8');
          await fs.writeFile(enSvgPath, enOnly.svg, 'utf8');
          await Promise.all([
            run(svgFfmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-i', arSvgPath, '-frames:v', '1', '-pix_fmt', 'rgba', arPngPath], { timeoutMs: 30_000, signal, env: svgEnv }),
            run(svgFfmpeg, ['-y', '-hide_banner', '-loglevel', 'error', '-i', enSvgPath, '-frames:v', '1', '-pix_fmt', 'rgba', enPngPath], { timeoutMs: 30_000, signal, env: svgEnv }),
          ]);
        }

        layoutInfo[frameIdx] = {
          surah: seg.surah,
          ayah: seg.ayah,
          start: Number(start.toFixed(3)),
          end: Number(end.toFixed(3)),
          frameFile,
          isAyahEnd: rendered.showAyahNumber,
          arabicFontSize: rendered.arSize,
          englishFontSize: rendered.enSize,
          arabicLines: rendered.arLines.length,
          englishLines: rendered.enLines.length,
          singleLineArabic: rendered.arLines.length === 1,
          groupHeight: rendered.groupHeight,
          fitsScreen: rendered.fitsScreen,
          withinTikTokSafeZone,
          centerOffsetPx: pixelBounds?.hasPixels
            ? Number((((pixelBounds.minX + pixelBounds.maxX) / 2) - safeFrame.centerX).toFixed(1))
            : 0,
          pixelBounds: pixelBounds
            ? { minX: pixelBounds.minX, maxX: pixelBounds.maxX, minY: pixelBounds.minY, maxY: pixelBounds.maxY }
            : null,
          safeFrame: { left: safeFrame.left, right: safeFrame.right, top: safeFrame.top, bottom: safeFrame.bottom },
          renderer: 'svg-librsvg',
        };
      }
    }),
  );

  await fs.writeFile(path.join(overlayDir, 'layout-report.json'), JSON.stringify(layoutInfo, null, 2), 'utf8');
  return layoutInfo;
}

export function buildOverlayBatchFilter(args: {
  baseFilter: string;
  baseLabel: string;
  inputStartIndex: number;
  items: OverlayRenderItem[];
  settings: RenderSettings;
  outFormat?: 'yuv420p' | 'rgba';
}): string {
  const filters: string[] = [args.baseFilter];
  let prevLabel = args.baseLabel;
  const animType = args.settings.animationType;
  const exitAnim = args.settings.exitAnimation;
  const dist = computeEffectiveMotionDistance(animType, args.settings.motionDistancePx);
  const opacityScale = clampNum(args.settings.textOpacity, 0.50, 1.0, 1.0);

  const ops: Array<{
    inputIndex: number;
    t: AnimatedOverlayTiming;
    skipFadeIn: boolean;
    skipFadeOut: boolean;
    mode: 'normal' | 'blur-in' | 'sharp-after-blur' | 'ar-stagger' | 'en-stagger';
  }> = [];

  let cursorInput = args.inputStartIndex;
  for (const item of args.items) {
    const skipFadeIn = Boolean(item.skipFadeIn);
    const skipFadeOut = Boolean(item.skipFadeOut);
    if (animType === 'blur-reveal' && item.blurPngPath) {
      ops.push({ inputIndex: cursorInput++, t: item.timing, skipFadeIn, skipFadeOut, mode: 'blur-in' });
      ops.push({ inputIndex: cursorInput++, t: item.timing, skipFadeIn, skipFadeOut, mode: 'sharp-after-blur' });
    } else if (animType === 'arabic-first' && item.arPngPath && item.enPngPath) {
      ops.push({ inputIndex: cursorInput++, t: item.timing, skipFadeIn, skipFadeOut, mode: 'ar-stagger' });
      ops.push({ inputIndex: cursorInput++, t: item.timing, skipFadeIn, skipFadeOut, mode: 'en-stagger' });
    } else {
      ops.push({ inputIndex: cursorInput++, t: item.timing, skipFadeIn, skipFadeOut, mode: 'normal' });
    }
  }

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    const t = op.t;
    const isLast = i === ops.length - 1;
    const ovLabel = `ov${i}`;
    const nextLabel = isLast && !args.outFormat ? 'outv' : `v${i + 1}`;
    const ovChain = [`[${op.inputIndex}:v]format=rgba`];

    let xExpr = '0';
    let yExpr = '0';
    let effInStart = t.inStart;
    let effInEnd = t.inEnd;
    const effOutStart = t.outStart;
    const effOutEnd = t.outEnd;

    if (op.mode === 'en-stagger' && !op.skipFadeIn) {
      const staggerDelay = Math.min(0.18, Math.max(0.06, (t.outStart - t.inStart) * 0.25));
      effInStart = Number((t.inStart + staggerDelay).toFixed(3));
      effInEnd = Number(Math.min(effOutStart, Math.max(effInStart, t.inEnd + staggerDelay)).toFixed(3));
    }

    const clipDur = Math.max(0.04, effOutEnd - effInStart);
    const fadeIn = op.skipFadeIn ? 0 : Math.max(0, effInEnd - effInStart);
    const fadeOut = op.skipFadeOut ? 0 : Math.max(0, effOutEnd - effOutStart);
    const fadeOutLocalStart = Math.max(fadeIn, clipDur - fadeOut);

    if (animType !== 'instant') {
      if (op.mode === 'blur-in') {
        if (!op.skipFadeIn && fadeIn >= 0.03) {
          const blurPeak = Math.min(effOutStart, effInStart + fadeIn * 0.55);
          const blurFadeOut = Math.max(0.03, effInEnd - blurPeak);
          const localPeak = Math.max(0.02, blurPeak - effInStart);
          ovChain.push(
            `fade=t=in:st=0:d=${localPeak.toFixed(3)}:alpha=1`,
            `fade=t=out:st=${localPeak.toFixed(3)}:d=${blurFadeOut.toFixed(3)}:alpha=1`,
          );
        }
      } else {
        if (fadeIn >= 0.03) {
          ovChain.push(`fade=t=in:st=0:d=${fadeIn.toFixed(3)}:alpha=1`);
        }
        if (fadeOut >= 0.03) {
          ovChain.push(`fade=t=out:st=${fadeOutLocalStart.toFixed(3)}:d=${fadeOut.toFixed(3)}:alpha=1`);
        }
        if (animType === 'smooth-motion' && (fadeIn >= 0.03 || fadeOut >= 0.03)) {
          const conds: string[] = [];
          if (fadeIn >= 0.03) conds.push(`lt(t,${fadeIn.toFixed(3)})`);
          if (fadeOut >= 0.03) conds.push(`gt(t,${fadeOutLocalStart.toFixed(3)})`);
          ovChain.push(
            `lutrgb=a='255*(3*pow(val/255,2)-2*pow(val/255,3))':enable='${conds.join('+')}'`,
          );
        }
      }

      const useEnterMotion = !op.skipFadeIn && fadeIn >= 0.03;
      const useExitMotion = !op.skipFadeOut && exitAnim === 'mirror' && fadeOut >= 0.03;
      const enterCond = useEnterMotion ? `lt(t,${effInEnd.toFixed(3)})` : '0';
      const exitCond = useExitMotion ? `gt(t,${effOutStart.toFixed(3)})` : '0';
      const safeFadeIn = Math.max(0.03, fadeIn);
      const safeFadeOut = Math.max(0.03, fadeOut);

      if (animType === 'smooth-motion' && dist > 0 && (useEnterMotion || useExitMotion)) {
        const enterTerm = useEnterMotion
          ? `${dist}*0.5*(1+cos(PI*(t-${effInStart.toFixed(3)})/${safeFadeIn.toFixed(3)}))`
          : '0';
        const exitTerm = useExitMotion
          ? `-${dist}*0.5*(1-cos(PI*(t-${effOutStart.toFixed(3)})/${safeFadeOut.toFixed(3)}))`
          : '0';
        yExpr = `if(${enterCond},${enterTerm},if(${exitCond},${exitTerm},0))`;
      } else if (animType === 'scale-in' && (useEnterMotion || useExitMotion)) {
        // NOTE: scale runs BEFORE setpts=PTS+effInStart/TB, so t here is CLIP-LOCAL [0 .. clipDur].
        const localEnterCond = useEnterMotion ? `lt(t,${fadeIn.toFixed(3)})` : '0';
        const localExitCond = useExitMotion ? `gt(t,${fadeOutLocalStart.toFixed(3)})` : '0';
        const enterTerm = useEnterMotion
          ? `0.91+0.09*(1-pow(1-t/${safeFadeIn.toFixed(3)},2))`
          : '1';
        const exitTerm = useExitMotion
          ? `1-0.07*pow((t-${fadeOutLocalStart.toFixed(3)})/${safeFadeOut.toFixed(3)},2)`
          : '1';
        const scaleExpr = `if(${localEnterCond},${enterTerm},if(${localExitCond},${exitTerm},1))`;
        ovChain.push(
          `scale=w='trunc(iw*(${scaleExpr})/2)*2':h='trunc(ih*(${scaleExpr})/2)*2':eval=frame:flags=bilinear`,
        );
        xExpr = '(W-w)/2';
        yExpr = '(H-h)/2';
      } else if ((animType === 'fade-rise' || animType === 'slide-tight' || animType === 'arabic-first') && dist > 0 && (useEnterMotion || useExitMotion)) {
        const d = animType === 'arabic-first' ? Math.max(10, Math.round(dist * 0.65)) : dist;
        const enterTerm = useEnterMotion
          ? `${d}*pow(1-(t-${effInStart.toFixed(3)})/${safeFadeIn.toFixed(3)},2)`
          : '0';
        const exitTerm = useExitMotion
          ? `-${d}*pow((t-${effOutStart.toFixed(3)})/${safeFadeOut.toFixed(3)},2)`
          : '0';
        yExpr = `if(${enterCond},${enterTerm},if(${exitCond},${exitTerm},0))`;
      } else if (animType === 'fade-drop' && dist > 0 && (useEnterMotion || useExitMotion)) {
        const enterTerm = useEnterMotion
          ? `-${dist}*pow(1-(t-${effInStart.toFixed(3)})/${safeFadeIn.toFixed(3)},2)`
          : '0';
        const exitTerm = useExitMotion
          ? `${dist}*pow((t-${effOutStart.toFixed(3)})/${safeFadeOut.toFixed(3)},2)`
          : '0';
        yExpr = `if(${enterCond},${enterTerm},if(${exitCond},${exitTerm},0))`;
      } else if (animType === 'slide-horizontal' && dist > 0 && (useEnterMotion || useExitMotion)) {
        const enterTerm = useEnterMotion
          ? `${dist}*pow(1-(t-${effInStart.toFixed(3)})/${safeFadeIn.toFixed(3)},2)`
          : '0';
        const exitTerm = useExitMotion
          ? `-${dist}*pow((t-${effOutStart.toFixed(3)})/${safeFadeOut.toFixed(3)},2)`
          : '0';
        xExpr = `if(${enterCond},${enterTerm},if(${exitCond},${exitTerm},0))`;
      }
    }

    if (opacityScale < 0.995) {
      ovChain.push(`colorchannelmixer=aa=${opacityScale.toFixed(3)}`);
    }

    ovChain.push(`setpts=PTS+${effInStart.toFixed(3)}/TB[${ovLabel}]`);
    filters.push(ovChain.join(','));

    const activeEnd = op.mode === 'blur-in' ? (op.skipFadeIn ? effInStart : effInEnd) : effOutEnd;
    if (op.mode === 'blur-in' && (op.skipFadeIn || fadeIn < 0.03 || activeEnd <= effInStart)) {
      filters.push(`[${prevLabel}]null[${nextLabel}]`);
    } else {
      // Exclusive upper bound lt(t, activeEnd) ensures zero overlapping double-draw on switch frames.
      filters.push(
        `[${prevLabel}][${ovLabel}]overlay=x='${xExpr}':y='${yExpr}':format=rgb:enable='gte(t,${effInStart.toFixed(3)})*lt(t,${activeEnd.toFixed(3)})':eof_action=pass[${nextLabel}]`,
      );
    }
    prevLabel = nextLabel;
  }

  if (args.outFormat === 'yuv420p') {
    filters.push(`[${prevLabel}]scale=in_color_matrix=bt709:in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p[outv]`);
  } else if (args.outFormat === 'rgba') {
    filters.push(`[${prevLabel}]format=rgba[outv]`);
  }

  return filters.join(';');
}

function appendOverlayInputs(argsList: string[], items: OverlayRenderItem[], animType: AnimationType) {
  for (const item of items) {
    // Add 0.10s safety padding so eof_action=pass never drops the last frame before a switch;
    // the overlay enable expression still gates the exact upper bound lt(t, activeEnd).
    const clipDur = Math.max(0.04, item.timing.outEnd - item.timing.inStart) + 0.10;
    if (animType === 'blur-reveal' && item.blurPngPath) {
      const blurDur = Math.max(0.04, item.timing.inEnd - item.timing.inStart) + 0.10;
      argsList.push('-loop', '1', '-framerate', '30', '-t', blurDur.toFixed(3), '-i', item.blurPngPath);
      argsList.push('-loop', '1', '-framerate', '30', '-t', clipDur.toFixed(3), '-i', item.pngPath);
    } else if (animType === 'arabic-first' && item.arPngPath && item.enPngPath) {
      argsList.push('-loop', '1', '-framerate', '30', '-t', clipDur.toFixed(3), '-i', item.arPngPath);
      argsList.push('-loop', '1', '-framerate', '30', '-t', clipDur.toFixed(3), '-i', item.enPngPath);
    } else {
      argsList.push('-loop', '1', '-framerate', '30', '-t', clipDur.toFixed(3), '-i', item.pngPath);
    }
  }
}

export interface RenderTimelineChunk<T extends { timing: AnimatedOverlayTiming }> {
  startFrame: number;
  endFrame: number;
  frameCount: number;
  startSec: number;
  endSec: number;
  items: T[];
}

function getOverlayItemInputCost(
  item: { blurPngPath?: string; arPngPath?: string; enPngPath?: string; pngPath?: string },
  animationType: AnimationType,
): number {
  if (typeof item.pngPath === 'string') {
    if (animationType === 'blur-reveal' && item.blurPngPath) return 2;
    if (animationType === 'arabic-first' && item.arPngPath && item.enPngPath) return 2;
    return 1;
  }
  return animationType === 'blur-reveal' || animationType === 'arabic-first' ? 2 : 1;
}

export function partitionRenderTimelineChunks<T extends { timing: AnimatedOverlayTiming }>(
  items: T[],
  duration: number,
  animationType: AnimationType,
  maxInputsPerChunk = 12,
  fps = 30,
): Array<RenderTimelineChunk<T>> {
  const safeFps = Math.max(1, Math.round(fps));
  const safeDuration = Math.max(1 / safeFps, duration);
  const totalFrames = Math.max(1, Math.round(safeDuration * safeFps));
  const maxInputs = Math.max(1, Math.floor(maxInputsPerChunk));

  const sortedItems = [...items].sort(
    (a, b) => a.timing.inStart - b.timing.inStart || a.timing.outEnd - b.timing.outEnd,
  );

  const itemsInFrameRange = (startF: number, endF: number): T[] => {
    const startSec = startF / safeFps;
    const endSec = endF / safeFps;
    const minOverlap = 0.02;
    return sortedItems.filter((item) => {
      const overlap = Math.min(item.timing.outEnd, endSec) - Math.max(item.timing.inStart, startSec);
      return overlap >= minOverlap;
    });
  };

  const costOfItems = (subset: T[]): number =>
    subset.reduce((sum, it) => sum + getOverlayItemInputCost(it as any, animationType), 0);

  const countStraddlingAt = (cutSec: number, subset: T[]): number =>
    subset.filter((it) => it.timing.inStart < cutSec - 0.02 && it.timing.outEnd > cutSec + 0.02).length;

  const chunks: Array<RenderTimelineChunk<T>> = [];
  let startFrame = 0;

  while (startFrame < totalFrames) {
    const allRemaining = itemsInFrameRange(startFrame, totalFrames);
    if (costOfItems(allRemaining) <= maxInputs) {
      chunks.push({
        startFrame,
        endFrame: totalFrames,
        frameCount: totalFrames - startFrame,
        startSec: startFrame / safeFps,
        endSec: totalFrames / safeFps,
        items: allRemaining,
      });
      break;
    }

    // Binary search for the largest endFrame in [startFrame + 1, totalFrames] within maxInputs budget
    let lo = startFrame + 1;
    let hi = totalFrames;
    let bestEndFrame = lo;

    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const midCost = costOfItems(itemsInFrameRange(startFrame, mid));
      if (midCost <= maxInputs) {
        bestEndFrame = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }

    // If a pathological frame exceeds maxInputs on a single frame, still advance cleanly
    const singleFrameCost = costOfItems(itemsInFrameRange(startFrame, bestEndFrame));
    if (singleFrameCost > maxInputs) {
      bestEndFrame = Math.min(totalFrames, startFrame + safeFps * 4);
    }

    // Prefer snapping bestEndFrame to an item end boundary in the second half of this chunk
    // so subtitles rarely straddle chunk edges.
    if (bestEndFrame < totalFrames && bestEndFrame - startFrame > safeFps * 2) {
      const minSnapFrame = startFrame + Math.floor((bestEndFrame - startFrame) * 0.55);
      const maxWindowItems = itemsInFrameRange(startFrame, bestEndFrame);
      let chosenEnd = bestEndFrame;
      let chosenStraddle = countStraddlingAt(bestEndFrame / safeFps, maxWindowItems);

      if (chosenStraddle > 0) {
        for (const item of maxWindowItems) {
          const candFrame = Math.round(item.timing.outEnd * safeFps);
          if (candFrame >= minSnapFrame && candFrame <= bestEndFrame) {
            const candStraddle = countStraddlingAt(candFrame / safeFps, maxWindowItems);
            if (candStraddle < chosenStraddle || (candStraddle === chosenStraddle && candFrame > chosenEnd)) {
              chosenStraddle = candStraddle;
              chosenEnd = candFrame;
            }
          }
        }
      }
      bestEndFrame = Math.max(startFrame + 1, chosenEnd);
    }

    const chunkItems = itemsInFrameRange(startFrame, bestEndFrame);
    chunks.push({
      startFrame,
      endFrame: bestEndFrame,
      frameCount: bestEndFrame - startFrame,
      startSec: startFrame / safeFps,
      endSec: bestEndFrame / safeFps,
      items: chunkItems,
    });
    startFrame = bestEndFrame;
  }

  return chunks;
}

export function computeRenderDimensions(
  sourceWidth: number,
  sourceHeight: number,
  backgroundMode: BackgroundMode,
): { width: number; height: number } {
  if (backgroundMode === 'black-4-3') {
    return { width: 1280, height: 960 };
  }
  if (backgroundMode === 'black-3-2') {
    return { width: 1440, height: 960 };
  }
  if (backgroundMode === 'black-16-9') {
    return { width: 1920, height: 1080 };
  }
  if (backgroundMode === 'black') {
    return { width: 1080, height: 1920 };
  }
  const srcW = Number.isFinite(sourceWidth) && sourceWidth >= 160 ? sourceWidth : 1080;
  const srcH = Number.isFinite(sourceHeight) && sourceHeight >= 160 ? sourceHeight : 1920;
  const maxDim = Math.max(srcW, srcH);
  const scale = maxDim > 1920 ? 1920 / maxDim : 1;
  const width = Math.max(160, Math.round((srcW * scale) / 2) * 2);
  const height = Math.max(160, Math.round((srcH * scale) / 2) * 2);
  return { width, height };
}

export async function renderQuranVideo(args: {
  sourceVideo: string;
  outputVideo: string;
  duration: number;
  width: number;
  height: number;
  backgroundMode: BackgroundMode;
  segments: QuranAyahSegment[];
  renderSettings?: Partial<RenderSettings>;
  sourceColorInfo?: SourceColorInfo;
  writeSyncAudit?: boolean;
  signal?: AbortSignal;
}) {
  const settings = sanitizeRenderSettings(args.renderSettings);
  const { width: renderWidth, height: renderHeight } = computeRenderDimensions(args.width, args.height, args.backgroundMode);
  const workDir = path.dirname(args.outputVideo);
  const overlayDir = path.join(workDir, `quran-overlay-${Date.now()}`);
  const requestPath = path.join(workDir, `quran-overlay-request-${Date.now()}.json`);
  const temp = args.outputVideo.replace(/\.mp4$/i, '.rendering.mp4');
  const normalizedSegments = normalizeRenderSegments(args.segments, args.duration);
  const animatedTimings = buildAnimatedOverlayTimings(
    normalizedSegments,
    args.duration,
    settings.transitionSeconds,
    settings.animationType,
    settings.exitAnimation,
  );
  if (!animatedTimings.length) {
    throw new Error('No usable Ayah segments were available to render.');
  }

  await Promise.all([fs.access(ARABIC_FONT), fs.access(ENGLISH_FONT), fs.access(OVERLAY_SCRIPT)]);
  await fs.mkdir(overlayDir, { recursive: true });

  const colorInfo = args.sourceColorInfo || await probeSourceColorInfo(args.sourceVideo, renderWidth, renderHeight);

  if (shouldUseSvgPrimaryRenderer(settings)) {
    await renderOverlaysWithSvg({
      width: renderWidth,
      height: renderHeight,
      duration: args.duration,
      overlayDir,
      backgroundMode: args.backgroundMode,
      segments: normalizedSegments,
      renderSettings: settings,
      signal: args.signal,
    });
  } else {
    const request = {
      width: renderWidth,
      height: renderHeight,
      duration: args.duration,
      backgroundMode: args.backgroundMode,
      renderSettings: settings,
      arabicFont: ARABIC_FONT,
      englishFont: ENGLISH_FONT,
      outputDir: overlayDir,
      segments: normalizedSegments.map((segment) => ({
        surah: segment.surah,
        ayah: segment.ayah,
        start: segment.start,
        end: segment.end,
        arabic: segment.arabic,
        english: segment.english,
        isAyahEnd: segment.isAyahEnd !== false,
      })),
    };
    await fs.writeFile(requestPath, JSON.stringify(request), 'utf8');

    const python = pythonExecutable();
    try {
      await run(python, [OVERLAY_SCRIPT, requestPath], { timeoutMs: 5 * 60_000, signal: args.signal });
    } catch (pyErr) {
      if (args.signal?.aborted) throw pyErr;
      const msg = pyErr instanceof Error ? pyErr.message : String(pyErr);
      console.warn(`[QuranRender] Python Pillow/RAQM overlay renderer unavailable (${msg.slice(0, 160)}); using FFmpeg/librsvg SVG renderer.`);
      await renderOverlaysWithSvg({
        width: renderWidth,
        height: renderHeight,
        duration: args.duration,
        overlayDir,
        backgroundMode: args.backgroundMode,
        segments: normalizedSegments,
        renderSettings: settings,
        signal: args.signal,
      });
    }
  }

  // Generate static FX overlay (readability scrim, VHS scanlines, creator watermark) if active
  const staticFxSvg = buildStaticFxSvg(renderWidth, renderHeight, settings, args.backgroundMode);
  let staticFxPngPath: string | null = null;
  if (staticFxSvg) {
    const fontsDir = path.resolve(path.dirname(ARABIC_FONT));
    const fontConfigPath = path.join(overlayDir, 'fonts.conf');
    if (!fsSync.existsSync(fontConfigPath)) {
      await fs.writeFile(
        fontConfigPath,
        `<?xml version="1.0"?><!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd"><fontconfig><include ignore_missing="yes">/etc/fonts/fonts.conf</include><dir>${escapeXml(fontsDir)}</dir></fontconfig>`,
        'utf8',
      );
    }
    const svgEnv = { ...process.env, FONTCONFIG_FILE: fontConfigPath };
    const svgFfmpeg = fsSync.existsSync('/usr/bin/ffmpeg') ? '/usr/bin/ffmpeg' : 'ffmpeg';
    const staticSvgPath = path.join(overlayDir, 'fx-static-layer.svg');
    staticFxPngPath = path.join(overlayDir, 'fx-static-layer.png');
    await fs.writeFile(staticSvgPath, staticFxSvg, 'utf8');
    await run(
      svgFfmpeg,
      ['-y', '-hide_banner', '-loglevel', 'error', '-i', staticSvgPath, '-frames:v', '1', '-pix_fmt', 'rgba', staticFxPngPath],
      { timeoutMs: 30_000, signal: args.signal, env: svgEnv },
    );
  }

  const reportRaw = await fs.readFile(path.join(overlayDir, 'layout-report.json'), 'utf8').catch(() => '[]');
  const report = JSON.parse(reportRaw) as Array<{ frameFile?: string }>;
  const overlayItems: OverlayRenderItem[] = animatedTimings.map((timing, idx) => {
    const baseFile = report[idx]?.frameFile || `ayah-${String(idx).padStart(4, '0')}.png`;
    const baseStem = baseFile.replace(/\.png$/i, '');
    const blurCandidate = path.join(overlayDir, `${baseStem}-blur.png`);
    const arCandidate = path.join(overlayDir, `${baseStem}-ar.png`);
    const enCandidate = path.join(overlayDir, `${baseStem}-en.png`);
    return {
      timing,
      pngPath: path.join(overlayDir, baseFile),
      blurPngPath: fsSync.existsSync(blurCandidate) ? blurCandidate : undefined,
      arPngPath: fsSync.existsSync(arCandidate) ? arCandidate : undefined,
      enPngPath: fsSync.existsSync(enCandidate) ? enCandidate : undefined,
    };
  });
  await Promise.all(overlayItems.map((item) => fs.access(item.pngPath)));

  const MAX_SINGLE_PASS_OVERLAYS = 14;
  const FPS = 30;
  const tempPassFiles: string[] = [];

  const buildBaseChain = (
    keepRgb: boolean,
    staticFxInputIdx: number | null,
    chunkDuration: number,
    timeOffset = 0,
    trimStartOffsetSec = 0,
    copyTsRange?: { startSec: number; endSec: number },
  ): string => {
    if (isBlackBackgroundMode(args.backgroundMode)) {
      const blackBarH = settings.letterboxPct > 0 ? Math.round((renderHeight * settings.letterboxPct) / 100) : 0;
      const base = `color=c=black:s=${renderWidth}x${renderHeight}:r=30:d=${chunkDuration.toFixed(4)},setsar=1,format=rgb24`;
      if (staticFxInputIdx !== null) {
        const pre = blackBarH > 0 ? `${base}[vbase]` : `${base}[vpre]`;
        const inLbl = blackBarH > 0 ? 'vbase' : 'vpre';
        return `${pre};[${staticFxInputIdx}:v]format=rgba[fxst];[${inLbl}][fxst]overlay=0:0:format=rgb[${keepRgb ? 'v0' : 'v0tmp'}]${keepRgb ? '' : ';[v0tmp]scale=in_color_matrix=bt709:in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p[v0]'}`;
      }
      return keepRgb ? `${base}[v0]` : `${base},scale=in_color_matrix=bt709:in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p[v0]`;
    }

    const rgbFilter = buildOriginalBaseFilter(settings, {
      colorInfo,
      width: renderWidth,
      height: renderHeight,
      duration: chunkDuration,
      totalDuration: args.duration,
      timeOffset,
      trimStartOffsetSec,
      copyTsStartSec: copyTsRange?.startSec,
      copyTsEndSec: copyTsRange?.endSec,
      keepRgb: true,
    });
    if (staticFxInputIdx !== null) {
      const pre = rgbFilter.replace(/\[v0\]$/, '[vpre]');
      const outLbl = keepRgb ? 'v0' : 'v0rgb';
      const tail = keepRgb ? '' : ';[v0rgb]scale=in_color_matrix=bt709:in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p[v0]';
      return `${pre};[${staticFxInputIdx}:v]format=rgba[fxst];[vpre][fxst]overlay=0:0:format=rgb[${outLbl}]${tail}`;
    }
    if (keepRgb) return rgbFilter;
    return `${rgbFilter.replace(/\[v0\]$/, '[v0rgb]')};[v0rgb]scale=in_color_matrix=bt709:in_range=pc:out_color_matrix=bt709:out_range=tv,format=yuv420p[v0]`;
  };

  try {
    const inputsPerItem = settings.animationType === 'blur-reveal' || (settings.animationType === 'arabic-first' && settings.showEnglish) ? 2 : 1;
    const totalInputs = overlayItems.length * inputsPerItem;

    if (totalInputs <= MAX_SINGLE_PASS_OVERLAYS) {
      const ffmpegArgs: string[] = ['-y', '-hide_banner', '-loglevel', 'error', '-i', args.sourceVideo];
      let nextIdx = 1;
      let staticFxIdx: number | null = null;
      if (staticFxPngPath) {
        ffmpegArgs.push('-loop', '1', '-framerate', '30', '-t', args.duration.toFixed(3), '-i', staticFxPngPath);
        staticFxIdx = nextIdx++;
      }
      appendOverlayInputs(ffmpegArgs, overlayItems, settings.animationType);

      const baseFilter = buildBaseChain(true, staticFxIdx, args.duration, 0, 0);
      const filter = buildOverlayBatchFilter({
        baseFilter,
        baseLabel: 'v0',
        inputStartIndex: nextIdx,
        items: overlayItems,
        settings,
        outFormat: 'yuv420p',
      });

      const maxRateKbps = renderWidth * renderHeight >= 1920 * 1080 ? 4500 : renderWidth * renderHeight >= 1280 * 720 ? 3200 : 2200;
      const sourceVideoStartSec = colorInfo?.videoStartSec ?? 0;
      const sourceAudioStartSec = colorInfo?.audioStartSec ?? 0;
      const durStr = args.duration.toFixed(6);
      const audioPtsShiftFilter = buildAntiFingerprintAudioFilter(sourceVideoStartSec, sourceAudioStartSec, args.duration);
      ffmpegArgs.push(
        '-filter_complex', filter,
        '-map', '[outv]', '-map', '0:a:0',
        '-af', audioPtsShiftFilter,
        '-t', durStr, '-r', '30', '-fps_mode', 'cfr',
        '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact',
        '-c:v', 'libx264', '-profile:v', 'high', '-level:v', '4.1',
        '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '19',
        '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
        '-x264-params', 'no-info=1',
        '-bsf:v', 'filter_units=remove_types=6',
        '-maxrate', `${maxRateKbps}k`, '-bufsize', `${maxRateKbps * 2}k`,
        '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
        '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '192k', '-ar', '48000', '-ac', '2',
        '-movflags', '+faststart', '-max_muxing_queue_size', '4096',
        '-map_metadata', '-1', '-map_metadata:s:v', '-1', '-map_metadata:s:a', '-1', '-map_chapters', '-1',
        '-metadata:s:v:0', 'encoder=', '-metadata:s:a:0', 'encoder=',
        temp,
      );
      await run('ffmpeg', ffmpegArgs, { timeoutMs: 20 * 60_000, signal: args.signal });
    } else {
      // Long video (> 14 overlay inputs): render in frame-accurate chronological H.264 chunks (<= 12 overlay inputs each)
      // using -copyts + absolute stream PTS trim so keyframes/B-frames never drift across chunks.
      const sourceVideoStartSec = colorInfo?.videoStartSec ?? 0;
      const sourceAudioStartSec = colorInfo?.audioStartSec ?? 0;
      const chunks = partitionRenderTimelineChunks(overlayItems, args.duration, settings.animationType, 12);
      const concatListPath = path.join(workDir, `quran-chunks-${Date.now()}.txt`);
      tempPassFiles.push(concatListPath);
      const concatLines: string[] = [];
      const maxRateKbps = renderWidth * renderHeight >= 1920 * 1080 ? 4500 : renderWidth * renderHeight >= 1280 * 720 ? 3200 : 2200;

      for (let c = 0; c < chunks.length; c++) {
        if (args.signal?.aborted) throw new Error('Job cancelled.');
        const chunk = chunks[c];
        const chunkDur = chunk.endSec - chunk.startSec;
        const chunkOut = path.join(workDir, `quran-chunk-${Date.now()}-${c}.mp4`);
        tempPassFiles.push(chunkOut);

        const shiftedItems: OverlayRenderItem[] = chunk.items.map((item) => {
          const rawInStart = item.timing.inStart - chunk.startSec;
          const rawInEnd = item.timing.inEnd - chunk.startSec;
          const rawOutStart = item.timing.outStart - chunk.startSec;
          const rawOutEnd = item.timing.outEnd - chunk.startSec;
          const skipFadeIn = rawInStart < -0.02;
          const skipFadeOut = rawOutEnd > chunkDur + 0.02;
          const inStart = Number(Math.max(0, rawInStart).toFixed(3));
          const outEnd = Number(Math.min(chunkDur, Math.max(inStart + 0.04, rawOutEnd)).toFixed(3));
          const inEnd = skipFadeIn
            ? inStart
            : Number(Math.min(outEnd, Math.max(inStart, rawInEnd)).toFixed(3));
          const outStart = settings.exitAnimation === 'instant' || skipFadeOut
            ? outEnd
            : Number(Math.max(inEnd, Math.min(outEnd, rawOutStart)).toFixed(3));
          return {
            ...item,
            skipFadeIn,
            skipFadeOut,
            timing: {
              ...item.timing,
              start: Math.max(0, item.timing.start - chunk.startSec),
              end: Math.min(chunkDur, item.timing.end - chunk.startSec),
              inStart,
              inEnd,
              outStart,
              outEnd,
            },
          };
        });

        const chunkArgs: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
        let nextIdx = 0;
        let copyTsRange: { startSec: number; endSec: number } | undefined;
        if (args.backgroundMode === 'original') {
          // Always pass -copyts + exact absolute PTS trim so non-zero start_time, B-frames, or VFR streams never drift.
          const coarsePreSeek = chunk.startSec > 2.0 ? Number((chunk.startSec - 1.8).toFixed(6)) : 0;
          chunkArgs.push('-copyts');
          if (coarsePreSeek > 0) {
            chunkArgs.push('-ss', coarsePreSeek.toFixed(6));
          }
          chunkArgs.push('-i', args.sourceVideo);
          nextIdx = 1;
          copyTsRange = {
            startSec: sourceVideoStartSec + chunk.startSec,
            endSec: sourceVideoStartSec + chunk.endSec + 0.05,
          };
        }
        let staticFxIdx: number | null = null;
        if (staticFxPngPath) {
          chunkArgs.push('-loop', '1', '-framerate', '30', '-t', chunkDur.toFixed(4), '-i', staticFxPngPath);
          staticFxIdx = nextIdx++;
        }
        appendOverlayInputs(chunkArgs, shiftedItems, settings.animationType);

        const baseFilter = buildBaseChain(true, staticFxIdx, chunkDur, chunk.startSec, 0, copyTsRange);
        const filter = buildOverlayBatchFilter({
          baseFilter,
          baseLabel: 'v0',
          inputStartIndex: nextIdx,
          items: shiftedItems,
          settings,
          outFormat: 'yuv420p',
        });

        chunkArgs.push(
          '-filter_complex', filter,
          '-map', '[outv]', '-an',
          '-frames:v', String(chunk.frameCount), '-r', String(FPS), '-fps_mode', 'cfr',
          '-fflags', '+bitexact', '-flags:v', '+bitexact',
          '-c:v', 'libx264', '-profile:v', 'high', '-level:v', '4.1',
          '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '19',
          '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
          '-x264-params', 'no-info=1',
          '-bsf:v', 'filter_units=remove_types=6',
          '-maxrate', `${maxRateKbps}k`, '-bufsize', `${maxRateKbps * 2}k`,
          '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
          '-map_metadata', '-1', '-metadata:s:v:0', 'encoder=',
          chunkOut,
        );
        await run('ffmpeg', chunkArgs, { timeoutMs: 8 * 60_000, signal: args.signal });

        concatLines.push(`file '${path.resolve(chunkOut).replace(/'/g, "'\\''")}'`);
      }

      await fs.writeFile(concatListPath, concatLines.join('\n') + '\n', 'utf8');
      const durStr = args.duration.toFixed(6);
      const concatAudioFilter = buildAntiFingerprintAudioFilter(sourceVideoStartSec, sourceAudioStartSec, args.duration);
      await run(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-f', 'concat', '-safe', '0', '-i', concatListPath,
          '-i', args.sourceVideo,
          '-map', '0:v:0', '-map', '1:a:0',
          '-c:v', 'copy',
          '-bsf:v', 'filter_units=remove_types=6',
          '-af', concatAudioFilter,
          '-t', durStr,
          '-fflags', '+bitexact', '-flags:a', '+bitexact',
          '-c:a', 'aac', '-profile:a', 'aac_low', '-b:a', '192k', '-ar', '48000', '-ac', '2',
          '-movflags', '+faststart',
          '-map_metadata', '-1', '-map_metadata:s:v', '-1', '-map_metadata:s:a', '-1', '-map_chapters', '-1',
          '-metadata:s:v:0', 'encoder=', '-metadata:s:a:0', 'encoder=',
          temp,
        ],
        { timeoutMs: 10 * 60_000, signal: args.signal },
      );
    }

    const cleanTemp = args.outputVideo.replace(/\.mp4$/i, '.clean.mp4');
    tempPassFiles.push(cleanTemp);
    await run(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', temp,
        '-c', 'copy',
        '-bsf:v', 'filter_units=remove_types=6',
        '-fflags', '+bitexact',
        '-map_metadata', '-1', '-map_metadata:s:v', '-1', '-map_metadata:s:a', '-1', '-map_chapters', '-1',
        '-metadata:s:v:0', 'encoder=', '-metadata:s:a:0', 'encoder=',
        '-movflags', '+faststart',
        cleanTemp,
      ],
      { timeoutMs: 2 * 60_000, signal: args.signal },
    );
    await fs.rename(cleanTemp, args.outputVideo);
  } finally {
    await Promise.all(tempPassFiles.map((f) => fs.rm(f, { force: true }).catch(() => {})));
    await fs.rm(temp, { force: true }).catch(() => {});
  }

  await fs.copyFile(path.join(overlayDir, 'layout-report.json'), path.join(workDir, 'layout-report.json')).catch(() => {});
  if (args.writeSyncAudit !== false) {
    const vStart = colorInfo?.videoStartSec ?? 0;
    const aStart = colorInfo?.audioStartSec ?? 0;
    const phraseEntries: SyncAuditPhraseEntry[] = animatedTimings.map((t) => {
      const seg = t.segment as QuranAyahSegment;
      const words = Array.isArray(seg.arabic) ? [] : String(seg.arabic || '').trim().split(/\s+/).filter(Boolean);
      const vWordStart = seg.verseWordStart ?? 0;
      const firstRenderedSec = Math.ceil(t.inStart * FPS - 1e-6) / FPS;
      const lastRenderedSec = Math.floor((t.outEnd - 1e-6) * FPS) / FPS;
      return {
        id: seg.id,
        surah: seg.surah,
        ayah: seg.ayah,
        verseWordStart: vWordStart,
        verseWordEnd: seg.verseWordEnd ?? Math.max(vWordStart, vWordStart + words.length - 1),
        start: t.start,
        end: t.end,
        alignmentProvider: seg.alignmentProvider || 'unverified',
        alignmentConfidence: seg.alignmentConfidence ?? seg.confidence,
        uncertainWordIndices: seg.uncertainWordIndices,
        wordTimings: seg.wordTimings?.map((wt, idx) => ({
          versePos: wt.versePos,
          text: words[idx] || '',
          start: wt.start,
          end: wt.end,
          confidence: wt.confidence,
          acousticSnrDb: wt.acousticSnrDb,
          voicedRatio: wt.voicedRatio,
          lowConfidence: wt.lowConfidence,
        })),
        overlayInStart: t.inStart,
        overlayInEnd: t.inEnd,
        overlayOutStart: t.outStart,
        overlayOutEnd: t.outEnd,
        transitionInType: t.transitionInType,
        transitionOutType: t.transitionOutType,
        intendedToRenderedStartDiffMs: Number(((firstRenderedSec - t.start) * 1000).toFixed(1)),
        intendedToRenderedEndDiffMs: Number(((lastRenderedSec - t.end) * 1000).toFixed(1)),
      };
    });
    const avgConf = phraseEntries.length
      ? phraseEntries.reduce((s, p) => s + (p.alignmentConfidence ?? 0), 0) / phraseEntries.length
      : 0;
    const uncertainCount = phraseEntries.reduce((s, p) => s + (p.uncertainWordIndices?.length ? 1 : 0), 0);
    const providers = new Set(phraseEntries.map((p) => p.alignmentProvider).filter(Boolean));
    const reportObj: SyncAuditReport = {
      generatedAt: new Date().toISOString(),
      durationSec: Number(args.duration.toFixed(3)),
      videoStartSec: Number(vStart.toFixed(6)),
      audioStartSec: Number(aStart.toFixed(6)),
      audioToVideoOffsetSec: Number((aStart - vStart).toFixed(6)),
      alignmentProvider: providers.size === 1 ? Array.from(providers)[0]! : Array.from(providers).join('+'),
      phraseCount: phraseEntries.length,
      avgAlignmentConfidence: Number(avgConf.toFixed(3)),
      uncertainRegionCount: uncertainCount,
      phrases: phraseEntries,
    };
    await fs.writeFile(path.join(workDir, 'sync-audit.json'), JSON.stringify(reportObj, null, 2), 'utf8').catch(() => {});
  }
  await fs.rm(overlayDir, { recursive: true, force: true });
  await fs.rm(requestPath, { force: true });
  return { width: renderWidth, height: renderHeight, settings };
}

export async function renderQuranTestClip(args: {
  sourceVideo: string;
  outputVideo: string;
  totalDuration: number;
  width: number;
  height: number;
  clipStart: number;
  clipDuration?: number;
  backgroundMode: BackgroundMode;
  segments: QuranAyahSegment[];
  renderSettings?: Partial<RenderSettings>;
  signal?: AbortSignal;
}) {
  const safeTotal = Math.max(1, args.totalDuration);
  const clipDuration = Math.min(safeTotal, Math.max(2, args.clipDuration ?? 8));
  const clipStart = Math.max(0, Math.min(Math.max(0, safeTotal - clipDuration), args.clipStart));
  const clipEnd = clipStart + clipDuration;
  const workDir = path.dirname(args.outputVideo);
  const slicedSource = path.join(workDir, `test-source-${Date.now()}.mp4`);

  const overlapping = args.segments
    .filter((seg) => seg.end > clipStart + 0.05 && seg.start < clipEnd - 0.05)
    .map((seg) => ({
      ...seg,
      start: Math.max(0, Number((seg.start - clipStart).toFixed(3))),
      end: Math.min(clipDuration, Number((seg.end - clipStart).toFixed(3))),
    }))
    .filter((seg) => seg.end - seg.start >= 0.15);

  const testSegments: QuranAyahSegment[] = overlapping.length
    ? overlapping
    : [
        {
          id: 'sample-test',
          surah: 19,
          ayah: 4,
          start: 0.4,
          end: Math.max(1.5, clipDuration - 0.4),
          arabic: args.segments[0]?.arabic || 'قَالَ رَبِّ إِنِّي وَهَنَ ٱلۡعَظۡمُ مِنِّي',
          english: args.segments[0]?.english || 'saying, “My Lord! Surely my bones have become brittle,',
          confidence: 1,
          source: 'transcript-alignment',
          isAyahEnd: args.segments[0]?.isAyahEnd ?? false,
        },
      ];

  try {
    const sourceColor = await probeSourceColorInfo(args.sourceVideo, args.width, args.height);
    const vStart = sourceColor.videoStartSec ?? 0;
    const absStart = Math.max(0, vStart + clipStart);
    const absEnd = absStart + clipDuration;
    const coarsePreSeek = absStart > 2.0 ? absStart - 1.8 : 0;
    const vf = `fps=fps=30:round=near,trim=start=${absStart.toFixed(6)}:end=${absEnd.toFixed(6)},setpts=PTS-STARTPTS,scale=in_color_matrix=${sourceColor.inMatrix}:in_range=${sourceColor.inRange}:out_color_matrix=bt709:out_range=tv,format=yuv420p`;
    const af = `atrim=start=${absStart.toFixed(6)}:end=${absEnd.toFixed(6)},asetpts=PTS-${absStart.toFixed(6)}/TB,aresample=async=1:first_pts=0,apad=whole_dur=${clipDuration.toFixed(6)},atrim=start=0:end=${clipDuration.toFixed(6)},asetpts=PTS-STARTPTS`;
    const sliceArgs = [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-copyts',
      ...(coarsePreSeek > 0 ? ['-ss', coarsePreSeek.toFixed(6)] : []),
      '-i', args.sourceVideo,
      '-vf', vf,
      '-af', af,
      '-r', '30', '-fps_mode', 'cfr',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      slicedSource,
    ];
    await run('ffmpeg', sliceArgs, { timeoutMs: 2 * 60_000, signal: args.signal });

    const rendered = await renderQuranVideo({
      sourceVideo: slicedSource,
      outputVideo: args.outputVideo,
      duration: clipDuration,
      width: args.width,
      height: args.height,
      backgroundMode: args.backgroundMode,
      segments: testSegments,
      renderSettings: args.renderSettings,
      sourceColorInfo: { inMatrix: 'bt709', inRange: 'tv', videoStartSec: 0, audioStartSec: 0 },
      writeSyncAudit: false,
      signal: args.signal,
    });
    return { ...rendered, clipStart, clipDuration };
  } finally {
    await fs.rm(slicedSource, { force: true }).catch(() => {});
  }
}
