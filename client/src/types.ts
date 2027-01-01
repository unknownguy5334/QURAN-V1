export interface AyahSegment {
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
  alignmentProvider?: string;
  alignmentConfidence?: number;
  audioRecoveredFromSpeechInterval?: boolean;
}

export type AnimationType =
  | 'smooth-motion'
  | 'fade-rise'
  | 'scale-in'
  | 'blur-reveal'
  | 'arabic-first'
  | 'fade'
  | 'fade-drop'
  | 'slide-tight'
  | 'slide-horizontal'
  | 'instant';

export type ExitAnimationType = 'mirror' | 'fade-only' | 'instant';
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

export type BackgroundMode = 'original' | 'black' | 'black-16-9' | 'black-3-2' | 'black-4-3';

export function isBlackBackgroundMode(mode: BackgroundMode | string | undefined): boolean {
  return mode === 'black' || mode === 'black-16-9' || mode === 'black-3-2' || mode === 'black-4-3';
}

export const BENCHMARK_4_3_SETTINGS: RenderSettings = {
  ...DEFAULT_RENDER_SETTINGS,
  arabicSizeScale: 1.00,
  englishSizeScale: 1.00,
  lineGapPx: 43,
  verticalPositionPct: 50,
  englishMaxWidthPct: 86,
  englishLetterSpacing: 0,
  englishCase: 'original',
  englishFontStyle: 'italic',
  showEnglish: true,
  showAyahNumber: true,
  verseRefPosition: 'none',
  watermarkText: '',
  textColor: '#FFFFFF',
  englishColorMode: 'match',
  textOpacity: 1.0,
  textShadowStrength: 0.0,
  textGlowStrength: 0.0,
  textStrokeWidthScale: 0.0,
  textBackdrop: 'none',
  vignetteStrength: 0.0,
  filmGrain: 0.0,
  dreamGlow: 0.0,
  chromaticAberration: 0.0,
  vhsScanlines: 0.0,
  softFocus: 0.0,
  letterboxPct: 0,
  scrimMode: 'none',
  cameraMotion: 'none',
  animationType: 'fade',
  exitAnimation: 'fade-only',
  transitionSeconds: 0.46,
  motionDistancePx: 0,
};

export const BENCHMARK_9_16_SETTINGS: RenderSettings = {
  ...BENCHMARK_4_3_SETTINGS,
  arabicSizeScale: 1.24,
  englishSizeScale: 0.64,
  lineGapPx: 30,
  verticalPositionPct: 45,
  englishMaxWidthPct: 68,
};

export type PresetCategory = 'moody' | 'dreamy' | 'film' | 'editorial' | 'custom';

export interface StylePreset {
  id: string;
  label: string;
  tagline: string;
  category: PresetCategory;
  swatch: string;
  settings: RenderSettings;
}

export const STYLE_PRESETS: StylePreset[] = [
  {
    id: 'benchmark-4-3',
    label: 'Benchmark 4:3',
    tagline: 'Pure black · DigitalKhatt2 · 0.23s fade',
    category: 'editorial',
    swatch: 'linear-gradient(135deg, #000000, #161616)',
    settings: { ...BENCHMARK_4_3_SETTINGS },
  },
  {
    id: 'moody',
    label: 'Moody Cinematic',
    tagline: 'Clean Quran typography · 100% / 95%',
    category: 'moody',
    swatch: 'linear-gradient(135deg, #27322a, #0e1310)',
    settings: { ...DEFAULT_RENDER_SETTINGS },
  },
  {
    id: 'dreamy',
    label: 'Dreamy Ethereal',
    tagline: 'Halation bloom · Blur pull',
    category: 'dreamy',
    swatch: 'linear-gradient(135deg, #355449, #15211d)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'emerald-night',
      videoExposure: 0.82,
      videoContrast: 1.04,
      videoFade: 0.12,
      videoDimOpacity: 0.38,
      dreamGlow: 0.65,
      softFocus: 0.18,
      cameraMotion: 'slow-zoom-in',
      cameraMotionIntensity: 0.5,
      scrimMode: 'center-band',
      scrimStrength: 0.42,
      textColor: '#F5EFE0',
      textGlowStrength: 0.70,
      textGlowColor: '#E8D4A2',
      animationType: 'blur-reveal',
      transitionSeconds: 0.65,
    },
  },
  {
    id: 'velvet-obsidian',
    label: 'Velvet Obsidian',
    tagline: 'Matte blacks · Slow zoom',
    category: 'moody',
    swatch: 'linear-gradient(135deg, #222933, #0b0d12)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'cool-mist',
      videoExposure: 0.68,
      videoContrast: 1.15,
      videoFade: 0.16,
      videoDimOpacity: 0.44,
      videoSaturation: 0.82,
      vignetteStrength: 0.56,
      letterboxPct: 6,
      cameraMotion: 'slow-zoom-in',
      cameraMotionIntensity: 0.4,
      textColor: '#F5EFE0',
      englishColorMode: 'muted-silver',
      animationType: 'fade-rise',
      transitionSeconds: 0.6,
    },
  },
  {
    id: 'emerald-sanctum',
    label: 'Emerald Sanctum',
    tagline: 'Deep pine · Gold aura',
    category: 'moody',
    swatch: 'linear-gradient(135deg, #1f4734, #0c1a13)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'emerald-night',
      videoExposure: 0.68,
      videoContrast: 1.16,
      videoDimOpacity: 0.46,
      dreamGlow: 0.24,
      vignetteStrength: 0.45,
      scrimMode: 'center-band',
      scrimStrength: 0.38,
      textColor: '#F5EFE0',
      textGlowStrength: 0.55,
      textGlowColor: '#E8D4A2',
      animationType: 'arabic-first',
      transitionSeconds: 0.55,
    },
  },
  {
    id: 'midnight-gold',
    label: 'Midnight Gold',
    tagline: 'Teal shadows · Gold Arabic',
    category: 'moody',
    swatch: 'linear-gradient(135deg, #27444b, #14191e)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'teal-orange',
      videoExposure: 0.70,
      videoContrast: 1.16,
      videoDimOpacity: 0.48,
      videoSaturation: 0.94,
      vignetteStrength: 0.42,
      dreamGlow: 0.25,
      textColor: '#E8D4A2',
      englishColorMode: 'pure-white',
      textGlowStrength: 0.55,
      textGlowColor: '#E8D4A2',
      englishLetterSpacing: 0.5,
      animationType: 'arabic-first',
    },
  },
  {
    id: 'tahajjud-hour',
    label: 'Tahajjud Hour',
    tagline: 'Night stillness · Soft halo',
    category: 'moody',
    swatch: 'linear-gradient(135deg, #182330, #070a0f)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'cool-mist',
      videoExposure: 0.58,
      videoContrast: 1.18,
      videoDimOpacity: 0.54,
      videoSaturation: 0.76,
      vignetteStrength: 0.65,
      dreamGlow: 0.28,
      textColor: '#E8D4A2',
      englishColorMode: 'pure-white',
      textGlowStrength: 0.65,
      textGlowColor: '#E8D4A2',
      verseRefPosition: 'top-corner',
      animationType: 'blur-reveal',
      transitionSeconds: 0.75,
    },
  },
  {
    id: 'rainy-window',
    label: 'Rainy Window',
    tagline: 'Misty indigo · Gentle pan',
    category: 'moody',
    swatch: 'linear-gradient(135deg, #3c546e, #16202b)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'cool-mist',
      videoExposure: 0.76,
      videoContrast: 1.06,
      videoFade: 0.10,
      videoDimOpacity: 0.42,
      videoSaturation: 0.64,
      videoWarmth: -0.14,
      softFocus: 0.12,
      scrimMode: 'top-bottom',
      scrimStrength: 0.45,
      cameraMotion: 'gentle-pan',
      cameraMotionIntensity: 0.45,
      textColor: '#CBE4F9',
      englishColorMode: 'pure-white',
      animationType: 'fade',
      transitionSeconds: 0.65,
    },
  },
  {
    id: 'deep-forest',
    label: 'Deep Forest',
    tagline: 'Moody moss · Sage type',
    category: 'moody',
    swatch: 'linear-gradient(135deg, #2d4230, #111912)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'emerald-night',
      videoExposure: 0.70,
      videoContrast: 1.18,
      videoDimOpacity: 0.44,
      videoSharpen: 0.18,
      filmGrain: 0.18,
      vignetteStrength: 0.48,
      textColor: '#D8E3DC',
      animationType: 'slide-tight',
    },
  },
  {
    id: 'shadow-theatre',
    label: 'Shadow Theatre',
    tagline: 'Wide letterbox · Uppercase',
    category: 'moody',
    swatch: 'linear-gradient(135deg, #2d3e42, #0b0e10)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'teal-orange',
      videoExposure: 0.64,
      videoContrast: 1.22,
      videoDimOpacity: 0.48,
      chromaticAberration: 0.20,
      vignetteStrength: 0.70,
      letterboxPct: 12,
      englishFontStyle: 'regular',
      englishCase: 'uppercase',
      englishLetterSpacing: 1.4,
      englishSizeScale: 0.74,
      englishColorMode: 'soft-gold',
      animationType: 'fade-rise',
    },
  },
  {
    id: 'stormy-slate',
    label: 'Stormy Slate',
    tagline: 'Cool monochrome · Glass',
    category: 'moody',
    swatch: 'linear-gradient(135deg, #434d59, #181c22)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'cool-mist',
      videoExposure: 0.74,
      videoContrast: 1.12,
      videoFade: 0.14,
      videoDimOpacity: 0.36,
      videoSaturation: 0.55,
      filmGrain: 0.26,
      textBackdrop: 'glass-card',
      textBackdropOpacity: 0.45,
      englishColorMode: 'muted-silver',
      animationType: 'fade-drop',
    },
  },
  {
    id: 'celestial-haze',
    label: 'Celestial Haze',
    tagline: 'Sky aura · Dreamy zoom out',
    category: 'dreamy',
    swatch: 'linear-gradient(135deg, #4b7496, #182738)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'cool-mist',
      videoExposure: 0.84,
      videoContrast: 1.02,
      videoFade: 0.18,
      videoDimOpacity: 0.34,
      dreamGlow: 0.82,
      softFocus: 0.26,
      cameraMotion: 'slow-zoom-out',
      cameraMotionIntensity: 0.55,
      textColor: '#CBE4F9',
      textGlowStrength: 0.85,
      textGlowColor: '#7DD3FC',
      animationType: 'blur-reveal',
      transitionSeconds: 0.75,
    },
  },
  {
    id: 'fajr-mist',
    label: 'Fajr Dawn Mist',
    tagline: 'Warm bloom · Gentle pan',
    category: 'dreamy',
    swatch: 'linear-gradient(135deg, #8c6d56, #28201e)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'golden-hour',
      videoExposure: 0.84,
      videoContrast: 1.02,
      videoFade: 0.20,
      videoDimOpacity: 0.32,
      videoWarmth: 0.16,
      dreamGlow: 0.58,
      softFocus: 0.16,
      cameraMotion: 'gentle-pan',
      cameraMotionIntensity: 0.5,
      textColor: '#FCE7D6',
      englishColorMode: 'soft-gold',
      textGlowStrength: 0.60,
      textGlowColor: '#E8D4A2',
      animationType: 'fade',
      transitionSeconds: 0.75,
    },
  },
  {
    id: 'golden-nur',
    label: 'Golden Nūr',
    tagline: 'Amber radiance · Gold glow',
    category: 'dreamy',
    swatch: 'linear-gradient(135deg, #b88a44, #2b1f0d)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'golden-hour',
      videoExposure: 0.86,
      videoContrast: 1.06,
      videoFade: 0.10,
      videoDimOpacity: 0.36,
      dreamGlow: 0.72,
      vignetteStrength: 0.36,
      textColor: '#E8D4A2',
      englishColorMode: 'pure-white',
      textGlowStrength: 0.95,
      textGlowColor: '#E8D4A2',
      verseRefPosition: 'above-arabic',
      animationType: 'blur-reveal',
      transitionSeconds: 0.65,
    },
  },
  {
    id: 'silk-cloud',
    label: 'Silk Cloud',
    tagline: 'Pastel lift · Soft whisper',
    category: 'dreamy',
    swatch: 'linear-gradient(135deg, #7e8a83, #2c332f)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      videoExposure: 0.92,
      videoContrast: 0.94,
      videoFade: 0.26,
      videoDimOpacity: 0.26,
      videoSaturation: 0.85,
      dreamGlow: 0.55,
      softFocus: 0.24,
      scrimMode: 'center-band',
      scrimStrength: 0.35,
      textColor: '#F5EFE0',
      textGlowStrength: 0.45,
      textGlowColor: '#FFFFFF',
      animationType: 'arabic-first',
      transitionSeconds: 0.70,
    },
  },
  {
    id: 'pearl-sanctuary',
    label: 'Pearl Sanctuary',
    tagline: 'Clean bloom · Soft pill',
    category: 'dreamy',
    swatch: 'linear-gradient(135deg, #5d7870, #1f2b27)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      videoExposure: 0.90,
      videoContrast: 1.04,
      videoDimOpacity: 0.28,
      videoTint: -0.14,
      dreamGlow: 0.48,
      softFocus: 0.10,
      textBackdrop: 'soft-pill',
      textBackdropOpacity: 0.38,
      englishFontStyle: 'regular',
      textColor: '#FFFFFF',
      animationType: 'scale-in',
      transitionSeconds: 0.55,
    },
  },
  {
    id: 'rose-dusk',
    label: 'Rose Dusk',
    tagline: 'Twilight tint · Cream type',
    category: 'dreamy',
    swatch: 'linear-gradient(135deg, #7c5264, #261820)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'warm-vintage',
      videoExposure: 0.82,
      videoContrast: 1.06,
      videoFade: 0.14,
      videoDimOpacity: 0.36,
      videoWarmth: 0.10,
      videoTint: 0.22,
      dreamGlow: 0.52,
      vignetteStrength: 0.38,
      textColor: '#FCE7D6',
      textGlowStrength: 0.65,
      textGlowColor: '#FFFFFF',
      animationType: 'fade-rise',
      transitionSeconds: 0.70,
    },
  },
  {
    id: 'moonlit-garden',
    label: 'Moonlit Garden',
    tagline: 'Cool emerald · Slow zoom',
    category: 'dreamy',
    swatch: 'linear-gradient(135deg, #2d5952, #0d1f1d)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'emerald-night',
      videoExposure: 0.78,
      videoContrast: 1.06,
      videoDimOpacity: 0.40,
      videoWarmth: -0.18,
      dreamGlow: 0.60,
      vignetteStrength: 0.45,
      cameraMotion: 'slow-zoom-in',
      cameraMotionIntensity: 0.6,
      textColor: '#D8E3DC',
      textGlowStrength: 0.60,
      textGlowColor: '#FFFFFF',
      animationType: 'blur-reveal',
      transitionSeconds: 0.70,
    },
  },
  {
    id: 'whispering-veil',
    label: 'Whispering Veil',
    tagline: 'Soft diffusion · Slow dissolve',
    category: 'dreamy',
    swatch: 'linear-gradient(135deg, #626962, #1e221e)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      videoExposure: 0.86,
      videoContrast: 0.98,
      videoFade: 0.24,
      videoDimOpacity: 0.38,
      dreamGlow: 0.75,
      softFocus: 0.32,
      arabicSizeScale: 1.04,
      englishSizeScale: 0.76,
      englishColorMode: 'muted-silver',
      textGlowStrength: 0.50,
      textGlowColor: '#FFFFFF',
      animationType: 'fade',
      transitionSeconds: 0.85,
    },
  },
  {
    id: 'retro-vhs',
    label: 'Retro VHS 90s',
    tagline: 'Grain · RGB split · Scanlines',
    category: 'film',
    swatch: 'linear-gradient(135deg, #5d4a3a, #241e26)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'warm-vintage',
      videoExposure: 0.84,
      videoContrast: 1.08,
      videoFade: 0.22,
      videoDimOpacity: 0.34,
      videoSaturation: 0.88,
      videoWarmth: 0.14,
      filmGrain: 0.45,
      chromaticAberration: 0.40,
      vhsScanlines: 0.42,
      vignetteStrength: 0.45,
      textColor: '#F5EFE0',
      textGlowStrength: 0.35,
      textGlowColor: '#FFFFFF',
      animationType: 'fade',
    },
  },
  {
    id: 'super-8',
    label: 'Super 8mm Film',
    tagline: 'Kodak warmth · Letterbox',
    category: 'film',
    swatch: 'linear-gradient(135deg, #73542d, #1f1710)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'golden-hour',
      videoExposure: 0.86,
      videoContrast: 1.14,
      videoFade: 0.18,
      videoDimOpacity: 0.36,
      videoSaturation: 0.92,
      videoWarmth: 0.18,
      filmGrain: 0.55,
      dreamGlow: 0.30,
      vignetteStrength: 0.62,
      letterboxPct: 9,
      textColor: '#F5EFE0',
      englishColorMode: 'soft-gold',
      animationType: 'fade-rise',
    },
  },
  {
    id: 'kodak-portra',
    label: 'Kodak Portra 400',
    tagline: 'Creamy tones · Organic grain',
    category: 'film',
    swatch: 'linear-gradient(135deg, #8a6c50, #2b2119)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'warm-vintage',
      videoExposure: 0.88,
      videoContrast: 1.04,
      videoFade: 0.16,
      videoDimOpacity: 0.30,
      videoSaturation: 0.94,
      filmGrain: 0.34,
      dreamGlow: 0.22,
      vignetteStrength: 0.32,
      englishFontStyle: 'regular',
      englishCase: 'lowercase',
      textColor: '#F5EFE0',
      animationType: 'fade-rise',
    },
  },
  {
    id: 'cinestill-800t',
    label: 'CineStill 800T',
    tagline: 'Tungsten halation · Night RGB',
    category: 'film',
    swatch: 'linear-gradient(135deg, #326470, #161b24)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'teal-orange',
      videoExposure: 0.78,
      videoContrast: 1.14,
      videoFade: 0.10,
      videoDimOpacity: 0.38,
      filmGrain: 0.38,
      dreamGlow: 0.62,
      chromaticAberration: 0.28,
      vignetteStrength: 0.45,
      cameraMotion: 'slow-zoom-out',
      cameraMotionIntensity: 0.4,
      textColor: '#FFFFFF',
      englishColorMode: 'soft-gold',
      textGlowStrength: 0.45,
      textGlowColor: '#E8D4A2',
      animationType: 'fade-rise',
    },
  },
  {
    id: 'sepia-manuscript',
    label: 'Sepia Manuscript',
    tagline: 'Archival ink · Corner ref',
    category: 'film',
    swatch: 'linear-gradient(135deg, #7a6246, #241c13)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'sepia-archival',
      videoExposure: 0.82,
      videoContrast: 1.12,
      videoFade: 0.20,
      videoDimOpacity: 0.36,
      filmGrain: 0.48,
      vignetteStrength: 0.58,
      letterboxPct: 6,
      textColor: '#E8D4A2',
      englishColorMode: 'match',
      verseRefPosition: 'bottom-corner',
      animationType: 'fade-rise',
    },
  },
  {
    id: 'camcorder-2002',
    label: 'MiniDV 2002',
    tagline: 'Tape scan · Crisp RGB edge',
    category: 'film',
    swatch: 'linear-gradient(135deg, #4b6175, #192029)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'cool-mist',
      videoExposure: 0.84,
      videoContrast: 1.10,
      videoDimOpacity: 0.32,
      videoSharpen: 0.22,
      filmGrain: 0.30,
      chromaticAberration: 0.32,
      vhsScanlines: 0.26,
      verseRefPosition: 'top-corner',
      textColor: '#FFFFFF',
      animationType: 'slide-tight',
    },
  },
  {
    id: 'monochrome',
    label: 'B&W Monochrome',
    tagline: 'Silver film · Organic grain',
    category: 'film',
    swatch: 'linear-gradient(135deg, #565656, #111111)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      videoExposure: 0.80,
      videoContrast: 1.20,
      videoFade: 0.10,
      videoDimOpacity: 0.40,
      videoSaturation: 0.0,
      filmGrain: 0.32,
      vignetteStrength: 0.48,
      textColor: '#FFFFFF',
      textShadowStrength: 1.35,
      animationType: 'fade-rise',
    },
  },
  {
    id: 'silver-noir',
    label: 'Silver Noir 35mm',
    tagline: 'High-drama B&W · Letterbox',
    category: 'film',
    swatch: 'linear-gradient(135deg, #3c3c3c, #070707)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      videoExposure: 0.66,
      videoContrast: 1.32,
      videoDimOpacity: 0.46,
      videoSaturation: 0.0,
      filmGrain: 0.44,
      vignetteStrength: 0.68,
      letterboxPct: 11,
      textColor: '#FFFFFF',
      animationType: 'blur-reveal',
      transitionSeconds: 0.65,
    },
  },
  {
    id: 'editorial',
    label: 'Minimal Editorial',
    tagline: 'Crisp upright · Scrim band',
    category: 'editorial',
    swatch: 'linear-gradient(135deg, #434945, #1b1f1c)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      videoExposure: 0.90,
      videoContrast: 1.04,
      videoDimOpacity: 0.28,
      scrimMode: 'center-band',
      scrimStrength: 0.48,
      letterboxPct: 7,
      englishFontStyle: 'regular',
      englishLetterSpacing: 0.4,
      textColor: '#FFFFFF',
      textShadowStrength: 1.05,
      animationType: 'slide-tight',
    },
  },
  {
    id: 'high-contrast',
    label: 'High Contrast',
    tagline: 'Punchy darks · Zoom pop',
    category: 'editorial',
    swatch: 'linear-gradient(135deg, #2b2b2b, #060606)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      videoExposure: 0.60,
      videoContrast: 1.24,
      videoDimOpacity: 0.52,
      videoSharpen: 0.35,
      vignetteStrength: 0.40,
      textShadowStrength: 1.45,
      animationType: 'scale-in',
    },
  },
  {
    id: 'sanctuary-gold-frame',
    label: 'Sanctuary Gold Frame',
    tagline: 'Regal frame · Gold Arabic',
    category: 'editorial',
    swatch: 'linear-gradient(135deg, #69542d, #0f0d09)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      videoExposure: 0.64,
      videoContrast: 1.18,
      videoDimOpacity: 0.44,
      vignetteStrength: 0.50,
      letterboxPct: 8,
      scrimMode: 'top-bottom',
      scrimStrength: 0.50,
      textColor: '#E8D4A2',
      englishColorMode: 'pure-white',
      englishFontStyle: 'regular',
      textGlowStrength: 0.40,
      textGlowColor: '#E8D4A2',
      animationType: 'arabic-first',
    },
  },
  {
    id: 'frosted-glass-card',
    label: 'Frosted Glass Card',
    tagline: 'Card frame · Crisp detail',
    category: 'editorial',
    swatch: 'linear-gradient(135deg, #3a4a58, #141a20)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'cool-mist',
      videoExposure: 0.80,
      videoContrast: 1.08,
      videoDimOpacity: 0.34,
      videoSharpen: 0.20,
      textBackdrop: 'glass-card',
      textBackdropOpacity: 0.52,
      verseRefPosition: 'above-arabic',
      englishFontStyle: 'regular',
      animationType: 'slide-tight',
    },
  },
  {
    id: 'arabesque-classic',
    label: 'Arabesque Classic',
    tagline: '102% Arabic · Tracked caps',
    category: 'editorial',
    swatch: 'linear-gradient(135deg, #524d40, #1a1915)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      videoExposure: 0.82,
      videoContrast: 1.08,
      videoDimOpacity: 0.36,
      dreamGlow: 0.22,
      scrimMode: 'center-band',
      scrimStrength: 0.40,
      arabicSizeScale: 1.02,
      englishSizeScale: 0.76,
      englishCase: 'uppercase',
      englishLetterSpacing: 1.2,
      textColor: '#F5EFE0',
      animationType: 'fade-rise',
    },
  },
  {
    id: 'arabic-pure-focus',
    label: 'Pure Arabic Focus',
    tagline: 'Calligraphy only · Corner ref',
    category: 'editorial',
    swatch: 'linear-gradient(135deg, #274436, #0d1612)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      colorFilter: 'emerald-night',
      videoExposure: 0.72,
      videoContrast: 1.12,
      videoDimOpacity: 0.42,
      dreamGlow: 0.45,
      vignetteStrength: 0.48,
      showEnglish: false,
      arabicSizeScale: 1.15,
      verseRefPosition: 'bottom-corner',
      textColor: '#F5EFE0',
      textGlowStrength: 0.45,
      textGlowColor: '#E8D4A2',
      animationType: 'blur-reveal',
      transitionSeconds: 0.65,
    },
  },
  {
    id: 'custom-preset-1',
    label: 'Preset 1',
    tagline: 'Natural · 35mm grain · 90% / 75%',
    category: 'custom',
    swatch: 'linear-gradient(135deg, #4f5450, #121413)',
    settings: {
      ...DEFAULT_RENDER_SETTINGS,
      arabicSizeScale: 0.90,
      englishSizeScale: 0.75,
      lineGapPx: 12,
      verticalPositionPct: 50,
      englishMaxWidthPct: 78,
      englishLetterSpacing: 0.0,
      englishFontStyle: 'italic',
      englishCase: 'original',
      textColor: '#FFFFFF',
      englishColorMode: 'match',
      textOpacity: 1.0,
      textShadowStrength: 1.55,
      textStrokeWidthScale: 1.0,
      textGlowStrength: 0.70,
      textGlowColor: 'auto',
      textBackdrop: 'none',
      verseRefPosition: 'none',
      watermarkText: '',

      colorFilter: 'none',
      videoDimOpacity: 0.60,
      videoExposure: 0.70,
      videoContrast: 1.12,
      videoFade: 0.0,
      videoSaturation: 1.10,
      videoWarmth: 0.0,
      videoTint: 0.0,
      videoSharpen: 0.30,

      filmGrain: 1.0,
      dreamGlow: 0.0,
      chromaticAberration: 0.0,
      vhsScanlines: 0.0,
      softFocus: 0.0,
      vignetteStrength: 0.50,
      letterboxPct: 18,
      scrimMode: 'none',
      cameraMotion: 'none',
      mirrorVideo: false,

      animationType: 'fade',
      exitAnimation: 'fade-only',
      transitionSeconds: 0.50,
      motionDistancePx: 0,
    },
  },
];

export const ANIMATION_OPTIONS: Array<{ id: AnimationType; label: string; detail: string }> = [
  { id: 'smooth-motion', label: 'Smooth Motion', detail: '0.30s smooth glide & fade' },
  { id: 'fade-rise', label: 'Fade + Rise', detail: 'Soft upward settle' },
  { id: 'scale-in', label: 'Zoom Pop', detail: 'Subtle scale reveal' },
  { id: 'blur-reveal', label: 'Blur Reveal', detail: 'Optical focus pull' },
  { id: 'arabic-first', label: 'Arabic First', detail: 'Staggered translation' },
  { id: 'fade', label: 'Pure Crossfade', detail: 'Smooth dissolve' },
  { id: 'fade-drop', label: 'Fade + Drop', detail: 'Downward reveal' },
  { id: 'slide-tight', label: 'Crisp Short Slide', detail: 'Tight vertical shift' },
  { id: 'slide-horizontal', label: 'RTL Slide', detail: 'Right-to-left sweep' },
  { id: 'instant', label: 'Hard Cut', detail: 'Zero transition' },
];

export const COLOR_FILTER_OPTIONS: Array<{ id: ColorFilterId; label: string; swatch: string }> = [
  { id: 'none', label: 'Natural', swatch: '#4a554e' },
  { id: 'warm-vintage', label: 'Warm Vintage', swatch: '#8a6b48' },
  { id: 'teal-orange', label: 'Teal & Orange', swatch: '#2e6f73' },
  { id: 'emerald-night', label: 'Emerald Night', swatch: '#2c5c46' },
  { id: 'golden-hour', label: 'Golden Hour', swatch: '#a67936' },
  { id: 'cool-mist', label: 'Cool Mist', swatch: '#4d6b88' },
  { id: 'sepia-archival', label: 'Sepia Archival', swatch: '#786147' },
];

export const TEXT_COLOR_OPTIONS: Array<{ hex: string; label: string }> = [
  { hex: '#FFFFFF', label: 'Pure White' },
  { hex: '#F5EFE0', label: 'Warm Parchment' },
  { hex: '#E8D4A2', label: 'Soft Gold' },
  { hex: '#D8E3DC', label: 'Sage Mist' },
  { hex: '#FCE7D6', label: 'Rose Cream' },
  { hex: '#CBE4F9', label: 'Celestial' },
];

export const GLOW_COLOR_OPTIONS: Array<{ value: string; label: string; previewHex: string }> = [
  { value: 'auto', label: 'Match Text', previewHex: 'transparent' },
  { value: '#FFFFFF', label: 'White Halo', previewHex: '#FFFFFF' },
  { value: '#E8D4A2', label: 'Gold Aura', previewHex: '#E8D4A2' },
  { value: '#7DD3FC', label: 'Sky Mist', previewHex: '#7DD3FC' },
];

export interface Project {
  id: string;
  name: string;
  status: 'queued' | 'processing' | 'awaiting_recognition' | 'complete' | 'error' | 'cancelled';
  stage: string;
  progress: number;
  createdAt: string;
  updatedAt: string;
  sourceName: string;
  sourceUrl?: string;
  sourceFileUrl?: string;
  recitationWavUrl?: string;
  recognitionProvider?: string;
  alignmentSummary?: {
    mfaProvider: string;
    matchedAyahsCount: number;
    alignedWordsCount: number;
    flaggedWordsCount: number;
    avgLikelihoodPerFrame: number;
    maxBoundaryDeltaMs: number;
  };
  testClipUrl?: string;
  backgroundMode: BackgroundMode;
  renderSettings?: RenderSettings;
  sourceWidth?: number;
  sourceHeight?: number;
  outputWidth?: number;
  outputHeight?: number;
  duration?: number;
  recognizedAyahs?: AyahSegment[];
  isTemplate?: boolean;
  captionsEdited?: boolean;
  outputUrl?: string;
  error?: string;
  logs: string[];
}
