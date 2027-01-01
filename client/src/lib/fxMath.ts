import type { ColorFilterId, RenderSettings, ScrimMode } from '../types';
export {
  buildAnimatedOverlayTimings,
  computeEffectiveMotionDistance,
  computeSmoothMotionDistance,
  cosineEaseInOut01,
  evaluateOverlayAnimationFrame,
  normalizeRenderSegments,
  smoothstep01,
  type AnimatedTimingWindow,
  type OverlayFrameTransform,
} from '../../../server/src/animation-math.js';

export type Matrix3x3 = [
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

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function multiplyMatrices3x3(a: Matrix3x3, b: Matrix3x3): Matrix3x3 {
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

export function computeSaturationMatrix(saturation: number): Matrix3x3 {
  const s = clamp(saturation, 0, 1.8);
  const rw = 0.2126;
  const gw = 0.7152;
  const bw = 0.0722;
  const inv = 1 - s;
  return [
    [rw * inv + s, gw * inv, bw * inv],
    [rw * inv, gw * inv + s, bw * inv],
    [rw * inv, gw * inv, bw * inv + s],
  ];
}

export function computeColorMatrix3x3(
  settings: Pick<RenderSettings, 'videoSaturation' | 'videoWarmth' | 'videoTint' | 'colorFilter'>,
): Matrix3x3 {
  const satMat = computeSaturationMatrix(settings.videoSaturation);
  const warmth = clamp(settings.videoWarmth, -0.5, 0.5);
  const tint = clamp(settings.videoTint, -0.4, 0.4);
  const rGain = clamp(1 + warmth * 0.35 + tint * 0.12, 0.5, 1.65);
  const gGain = clamp(1 - tint * 0.28, 0.5, 1.65);
  const bGain = clamp(1 - warmth * 0.35 + tint * 0.12, 0.5, 1.65);
  const tempMat: Matrix3x3 = [
    [rGain, 0, 0],
    [0, gGain, 0],
    [0, 0, bGain],
  ];
  const lutMat = FILTER_MATRICES[settings.colorFilter] || IDENTITY_3X3;
  // Apply saturation -> warmth/tint -> color LUT
  return multiplyMatrices3x3(lutMat, multiplyMatrices3x3(tempMat, satMat));
}

export function matrix3x3ToSvgString(m: Matrix3x3): string {
  return [
    `${m[0][0].toFixed(4)} ${m[0][1].toFixed(4)} ${m[0][2].toFixed(4)} 0 0`,
    `${m[1][0].toFixed(4)} ${m[1][1].toFixed(4)} ${m[1][2].toFixed(4)} 0 0`,
    `${m[2][0].toFixed(4)} ${m[2][1].toFixed(4)} ${m[2][2].toFixed(4)} 0 0`,
    '0 0 0 1 0',
  ].join('  ');
}

export function isMatrixIdentity(m: Matrix3x3, eps = 0.004): boolean {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const target = r === c ? 1 : 0;
      if (Math.abs(m[r][c] - target) > eps) return false;
    }
  }
  return true;
}

export function resolveEnglishColor(settings: Pick<RenderSettings, 'textColor' | 'englishColorMode'>): string {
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

export function resolveGlowColor(settings: Pick<RenderSettings, 'textColor' | 'textGlowColor'>): string {
  if (!settings.textGlowColor || settings.textGlowColor === 'auto') {
    return settings.textColor;
  }
  return settings.textGlowColor;
}

export function hexToRgbTuple(hex: string): [number, number, number] {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return [255, 255, 255];
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

export function buildOverlayCssShadow(
  settings: Pick<RenderSettings, 'textShadowStrength' | 'textGlowStrength' | 'textGlowColor' | 'textColor'>,
  backgroundMode: 'original' | 'black' | 'black-16-9' | 'black-3-2' | 'black-4-3',
): string {
  const parts: string[] = [];
  const s = settings.textShadowStrength;
  if (backgroundMode === 'original' && s > 0.02) {
    parts.push(
      `0 ${Math.max(1, 2.2 * s).toFixed(1)}px ${Math.max(2, 7 * s).toFixed(1)}px rgba(0,0,0,${Math.min(0.95, 0.72 * s).toFixed(2)})`,
      `0 0 ${Math.max(1, 2.5 * s).toFixed(1)}px rgba(0,0,0,${Math.min(0.92, 0.65 * s).toFixed(2)})`,
    );
  }
  const g = settings.textGlowStrength;
  if (g > 0.02) {
    const [gr, gg, gb] = hexToRgbTuple(resolveGlowColor(settings));
    const a1 = Math.min(0.85, 0.55 * g).toFixed(2);
    const a2 = Math.min(0.55, 0.32 * g).toFixed(2);
    parts.push(
      `0 0 ${(8 * g).toFixed(1)}px rgba(${gr},${gg},${gb},${a1})`,
      `0 0 ${(20 * g).toFixed(1)}px rgba(${gr},${gg},${gb},${a2})`,
    );
  }
  return parts.length ? parts.join(', ') : 'none';
}

export function buildScrimGradientCss(mode: ScrimMode, strength: number, verticalPositionPct: number): string | undefined {
  const alpha = clamp(strength, 0, 0.85);
  if (mode === 'none' || alpha < 0.01) return undefined;
  const center = clamp(verticalPositionPct, 18, 82);
  if (mode === 'center-band') {
    const topStop = Math.max(0, center - 24).toFixed(1);
    const mid1 = Math.max(0, center - 9).toFixed(1);
    const mid2 = Math.min(100, center + 9).toFixed(1);
    const botStop = Math.min(100, center + 24).toFixed(1);
    return `linear-gradient(180deg, rgba(0,0,0,0) ${topStop}%, rgba(0,0,0,${alpha.toFixed(2)}) ${mid1}%, rgba(0,0,0,${alpha.toFixed(2)}) ${mid2}%, rgba(0,0,0,0) ${botStop}%)`;
  }
  if (mode === 'bottom-gradient') {
    return `linear-gradient(180deg, rgba(0,0,0,0) 35%, rgba(0,0,0,${(alpha * 0.65).toFixed(2)}) 68%, rgba(0,0,0,${Math.min(0.92, alpha * 1.15).toFixed(2)}) 100%)`;
  }
  return `linear-gradient(180deg, rgba(0,0,0,${alpha.toFixed(2)}) 0%, rgba(0,0,0,0) 32%, rgba(0,0,0,0) 68%, rgba(0,0,0,${alpha.toFixed(2)}) 100%)`;
}

export function computeCameraMotionTransform(
  settings: Pick<RenderSettings, 'cameraMotion' | 'cameraMotionIntensity' | 'mirrorVideo'>,
  progress01: number,
): string {
  const p = clamp(progress01, 0, 1);
  const intensity = clamp(settings.cameraMotionIntensity, 0.1, 1.0);
  const maxZoom = 0.14 * intensity;
  let scale = 1;
  let txPct = 0;

  if (settings.cameraMotion === 'slow-zoom-in') {
    scale = 1 + maxZoom * p;
  } else if (settings.cameraMotion === 'slow-zoom-out') {
    scale = 1 + maxZoom * (1 - p);
  } else if (settings.cameraMotion === 'gentle-pan') {
    scale = 1 + 0.08 * intensity;
    txPct = (p - 0.5) * 4.5 * intensity;
  }

  const parts: string[] = [];
  if (settings.mirrorVideo) parts.push('scaleX(-1)');
  if (scale !== 1 || txPct !== 0) {
    parts.push(`translateX(${txPct.toFixed(2)}%)`, `scale(${scale.toFixed(4)})`);
  }
  return parts.length ? parts.join(' ') : 'none';
}

export function settingsEqual(a: RenderSettings, b: RenderSettings): boolean {
  return (
    Math.abs(a.arabicSizeScale - b.arabicSizeScale) < 0.005 &&
    Math.abs(a.englishSizeScale - b.englishSizeScale) < 0.005 &&
    a.lineGapPx === b.lineGapPx &&
    a.verticalPositionPct === b.verticalPositionPct &&
    a.englishMaxWidthPct === b.englishMaxWidthPct &&
    Math.abs(a.englishLetterSpacing - b.englishLetterSpacing) < 0.05 &&
    a.englishCase === b.englishCase &&
    a.englishFontStyle === b.englishFontStyle &&
    a.showEnglish === b.showEnglish &&
    a.showAyahNumber === b.showAyahNumber &&
    a.verseRefPosition === b.verseRefPosition &&
    a.watermarkText.trim() === b.watermarkText.trim() &&
    Math.abs(a.watermarkOpacity - b.watermarkOpacity) < 0.02 &&
    a.textColor.toUpperCase() === b.textColor.toUpperCase() &&
    a.englishColorMode === b.englishColorMode &&
    Math.abs(a.textOpacity - b.textOpacity) < 0.005 &&
    Math.abs(a.textShadowStrength - b.textShadowStrength) < 0.01 &&
    Math.abs(a.textGlowStrength - b.textGlowStrength) < 0.01 &&
    a.textGlowColor.toUpperCase() === b.textGlowColor.toUpperCase() &&
    Math.abs(a.textStrokeWidthScale - b.textStrokeWidthScale) < 0.01 &&
    a.textBackdrop === b.textBackdrop &&
    Math.abs(a.textBackdropOpacity - b.textBackdropOpacity) < 0.01 &&
    a.colorFilter === b.colorFilter &&
    Math.abs(a.videoExposure - b.videoExposure) < 0.005 &&
    Math.abs(a.videoContrast - b.videoContrast) < 0.005 &&
    Math.abs(a.videoFade - b.videoFade) < 0.005 &&
    Math.abs(a.videoDimOpacity - b.videoDimOpacity) < 0.005 &&
    Math.abs(a.videoSaturation - b.videoSaturation) < 0.005 &&
    Math.abs(a.videoWarmth - b.videoWarmth) < 0.005 &&
    Math.abs(a.videoTint - b.videoTint) < 0.005 &&
    Math.abs(a.videoSharpen - b.videoSharpen) < 0.01 &&
    Math.abs(a.vignetteStrength - b.vignetteStrength) < 0.01 &&
    Math.abs(a.filmGrain - b.filmGrain) < 0.01 &&
    Math.abs(a.dreamGlow - b.dreamGlow) < 0.01 &&
    Math.abs(a.chromaticAberration - b.chromaticAberration) < 0.01 &&
    Math.abs(a.vhsScanlines - b.vhsScanlines) < 0.01 &&
    Math.abs(a.softFocus - b.softFocus) < 0.01 &&
    a.letterboxPct === b.letterboxPct &&
    a.scrimMode === b.scrimMode &&
    Math.abs(a.scrimStrength - b.scrimStrength) < 0.01 &&
    a.cameraMotion === b.cameraMotion &&
    Math.abs(a.cameraMotionIntensity - b.cameraMotionIntensity) < 0.02 &&
    a.mirrorVideo === b.mirrorVideo &&
    a.animationType === b.animationType &&
    a.exitAnimation === b.exitAnimation &&
    Math.abs(a.transitionSeconds - b.transitionSeconds) < 0.005 &&
    a.motionDistancePx === b.motionDistancePx
  );
}

