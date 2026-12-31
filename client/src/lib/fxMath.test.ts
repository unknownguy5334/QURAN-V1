import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOverlayCssShadow,
  buildScrimGradientCss,
  computeCameraMotionTransform,
  computeColorMatrix3x3,
  isMatrixIdentity,
  matrix3x3ToSvgString,
  resolveEnglishColor,
  resolveGlowColor,
  settingsEqual,
} from './fxMath';
import { DEFAULT_RENDER_SETTINGS, STYLE_PRESETS } from '../types';

test('Moody Cinematic default uses 100% Arabic, 95% English, and identity color matrix', () => {
  assert.equal(DEFAULT_RENDER_SETTINGS.arabicSizeScale, 1.00);
  assert.equal(DEFAULT_RENDER_SETTINGS.englishSizeScale, 0.95);
  const moody = STYLE_PRESETS.find((p) => p.id === 'moody');
  assert.ok(moody);
  assert.equal(moody.settings.arabicSizeScale, 1.00);
  assert.equal(moody.settings.englishSizeScale, 0.95);

  const m = computeColorMatrix3x3(DEFAULT_RENDER_SETTINGS);
  assert.equal(isMatrixIdentity(m), true);
  assert.equal(matrix3x3ToSvgString(m).split(/\s+/).length, 20);
});

test('computeColorMatrix3x3 desaturates to BT.709 luminance when saturation=0', () => {
  const m = computeColorMatrix3x3({
    videoSaturation: 0,
    videoWarmth: 0,
    videoTint: 0,
    colorFilter: 'none',
  });
  // Row sum must equal 1 and all rows equal [0.2126, 0.7152, 0.0722]
  assert.ok(Math.abs(m[0][0] - 0.2126) < 0.001);
  assert.ok(Math.abs(m[1][1] - 0.7152) < 0.001);
  assert.ok(Math.abs(m[2][2] - 0.0722) < 0.001);
});

test('resolveEnglishColor, resolveGlowColor, and buildOverlayCssShadow compute expected styles', () => {
  assert.equal(resolveEnglishColor({ textColor: '#E8D4A2', englishColorMode: 'match' }), '#E8D4A2');
  assert.equal(resolveEnglishColor({ textColor: '#E8D4A2', englishColorMode: 'pure-white' }), '#FFFFFF');
  assert.equal(resolveGlowColor({ textColor: '#F5EFE0', textGlowColor: 'auto' }), '#F5EFE0');
  assert.equal(resolveGlowColor({ textColor: '#F5EFE0', textGlowColor: '#E8D4A2' }), '#E8D4A2');

  const shadowAndGlow = buildOverlayCssShadow(
    { textShadowStrength: 1.2, textGlowStrength: 0.8, textGlowColor: '#E8D4A2', textColor: '#FFFFFF' },
    'original',
  );
  assert.ok(shadowAndGlow.includes('rgba(0,0,0,'));
  assert.ok(shadowAndGlow.includes('rgba(232,212,162,'));

  const blackOnlyGlow = buildOverlayCssShadow(
    { textShadowStrength: 1.2, textGlowStrength: 0.6, textGlowColor: 'auto', textColor: '#FFFFFF' },
    'black',
  );
  assert.ok(!blackOnlyGlow.includes('rgba(0,0,0,'));
  assert.ok(blackOnlyGlow.includes('rgba(255,255,255,'));
});

test('buildScrimGradientCss and computeCameraMotionTransform return deterministic CSS strings', () => {
  assert.equal(buildScrimGradientCss('none', 0.5, 50), undefined);
  const centerScrim = buildScrimGradientCss('center-band', 0.5, 50);
  assert.ok(centerScrim?.includes('linear-gradient(180deg'));

  assert.equal(computeCameraMotionTransform({ cameraMotion: 'none', cameraMotionIntensity: 0.5, mirrorVideo: false }, 0.5), 'none');
  const mirroredZoom = computeCameraMotionTransform({ cameraMotion: 'slow-zoom-in', cameraMotionIntensity: 1.0, mirrorVideo: true }, 1.0);
  assert.ok(mirroredZoom.includes('scaleX(-1)'));
  assert.ok(mirroredZoom.includes('scale(1.1400)'));
});

test('STYLE_PRESETS contains 28+ unique, distinct presets across moody, dreamy, film, editorial, and custom', () => {
  assert.ok(STYLE_PRESETS.length >= 28, `Expected >= 28 presets, found ${STYLE_PRESETS.length}`);
  const ids = new Set<string>();
  const labels = new Set<string>();
  const validCategories = new Set(['moody', 'dreamy', 'film', 'editorial', 'custom']);

  for (const preset of STYLE_PRESETS) {
    assert.ok(!ids.has(preset.id), `Duplicate preset id: ${preset.id}`);
    ids.add(preset.id);
    assert.ok(!labels.has(preset.label), `Duplicate preset label: ${preset.label}`);
    labels.add(preset.label);
    assert.ok(validCategories.has(preset.category), `Invalid preset category: ${preset.category}`);
  }

  for (let i = 0; i < STYLE_PRESETS.length; i += 1) {
    for (let j = i + 1; j < STYLE_PRESETS.length; j += 1) {
      assert.equal(
        settingsEqual(STYLE_PRESETS[i].settings, STYLE_PRESETS[j].settings),
        false,
        `Presets ${STYLE_PRESETS[i].id} and ${STYLE_PRESETS[j].id} have identical settings`,
      );
    }
  }
});

test('Custom category Preset 1 matches exact user specification', () => {
  const preset = STYLE_PRESETS.find((p) => p.category === 'custom' && p.label === 'Preset 1');
  assert.ok(preset, 'Expected Preset 1 in Custom category');
  const s = preset.settings;
  assert.equal(s.arabicSizeScale, 0.90);
  assert.equal(s.englishSizeScale, 0.75);
  assert.equal(s.lineGapPx, 12);
  assert.equal(s.verticalPositionPct, 50);
  assert.equal(s.englishMaxWidthPct, 78);
  assert.equal(s.englishLetterSpacing, 0);
  assert.equal(s.englishFontStyle, 'italic');
  assert.equal(s.englishCase, 'original');
  assert.equal(s.textColor, '#FFFFFF');
  assert.equal(s.englishColorMode, 'match');
  assert.equal(s.textOpacity, 1.0);
  assert.equal(s.textShadowStrength, 1.55);
  assert.equal(s.textStrokeWidthScale, 1.0);
  assert.equal(s.textGlowStrength, 0.70);
  assert.equal(s.textGlowColor, 'auto');
  assert.equal(s.textBackdrop, 'none');
  assert.equal(s.verseRefPosition, 'none');
  assert.equal(s.watermarkText, '');

  assert.equal(s.colorFilter, 'none');
  assert.equal(s.videoDimOpacity, 0.60);
  assert.equal(s.videoExposure, 0.70);
  assert.equal(s.videoContrast, 1.12);
  assert.equal(s.videoFade, 0);
  assert.equal(s.videoSaturation, 1.10);
  assert.equal(s.videoWarmth, 0);
  assert.equal(s.videoTint, 0);
  assert.equal(s.videoSharpen, 0.30);

  assert.equal(s.filmGrain, 1.0);
  assert.equal(s.dreamGlow, 0);
  assert.equal(s.chromaticAberration, 0);
  assert.equal(s.vhsScanlines, 0);
  assert.equal(s.softFocus, 0);
  assert.equal(s.vignetteStrength, 0.50);
  assert.equal(s.letterboxPct, 18);
  assert.equal(s.scrimMode, 'none');
  assert.equal(s.cameraMotion, 'none');
  assert.equal(s.mirrorVideo, false);

  assert.equal(s.animationType, 'fade');
  assert.equal(s.exitAnimation, 'fade-only');
  assert.equal(s.transitionSeconds, 0.50);
  assert.equal(s.motionDistancePx, 0);
});

test('Smooth Motion animation enforces zero pre-roll, immediate onset, full end opacity, and clean pause exit', async () => {
  const { ANIMATION_OPTIONS } = await import('../types');
  const {
    buildAnimatedOverlayTimings,
    computeEffectiveMotionDistance,
    evaluateOverlayAnimationFrame,
  } = await import('./fxMath');

  const smoothOption = ANIMATION_OPTIONS.find((opt) => opt.id === 'smooth-motion');
  assert.ok(smoothOption, 'Expected smooth-motion in ANIMATION_OPTIONS');
  assert.equal(smoothOption.label, 'Smooth Motion');
  assert.equal(computeEffectiveMotionDistance('smooth-motion', 28), 12);
  assert.equal(computeEffectiveMotionDistance('smooth-motion', 0), 0);

  const timings = buildAnimatedOverlayTimings(
    [
      { id: 'p1', surah: 1, ayah: 1, start: 0.5, end: 2.5, arabic: 'a', english: 'a' },
      { id: 'p2', surah: 1, ayah: 2, start: 2.5, end: 4.5, arabic: 'b', english: 'b' },
    ],
    6.0,
    0.30,
    'smooth-motion',
    'mirror',
  );
  // First segment enters from silence with crisp ramp (<= 0.08s), never pre-rolls before start
  assert.equal(timings[0].inStart, 0.5);
  assert.ok(timings[0].inEnd - timings[0].inStart > 0 && timings[0].inEnd - timings[0].inStart <= 0.08);
  // Continuous switch holds full opacity through 2.500 and crossfades smoothly with zero blank frames
  assert.equal(timings[0].outStart, 2.5);
  assert.ok(timings[0].outEnd > 2.5 && timings[0].outEnd <= 2.82);
  assert.equal(timings[1].inStart, 2.5);
  assert.equal(timings[1].inEnd, timings[0].outEnd);
  // Final segment holds cleanly on screen until video end (6.000)
  assert.equal(timings[1].outStart, 6.0);
  assert.equal(timings[1].outEnd, 6.0);

  const quarterIn = evaluateOverlayAnimationFrame({
    timeSec: timings[0].inStart + (timings[0].inEnd - timings[0].inStart) * 0.25,
    timing: timings[0],
    animationType: 'smooth-motion',
    exitAnimation: 'mirror',
    motionPx: 12,
  });
  // At u=0.25, smoothstep = 0.15625
  assert.ok(quarterIn.opacity < 0.20 && quarterIn.opacity > 0.14);
  assert.equal(quarterIn.phase, 'entering');

  const holdMid = evaluateOverlayAnimationFrame({
    timeSec: 1.5,
    timing: timings[0],
    animationType: 'smooth-motion',
    exitAnimation: 'mirror',
    motionPx: 12,
  });
  assert.equal(holdMid.opacity, 1);
  assert.equal(holdMid.translateY, 0);
  assert.equal(holdMid.phase, 'visible');

  // At exact onset 2.500 old is still 1.0 and new begins fading in from 0.0
  const switchFrameOld = evaluateOverlayAnimationFrame({
    timeSec: 2.5,
    timing: timings[0],
    animationType: 'smooth-motion',
    exitAnimation: 'mirror',
    motionPx: 12,
  });
  const switchFrameNew = evaluateOverlayAnimationFrame({
    timeSec: 2.5,
    timing: timings[1],
    animationType: 'smooth-motion',
    exitAnimation: 'mirror',
    motionPx: 12,
  });
  assert.equal(switchFrameOld.opacity, 1);
  assert.equal(switchFrameNew.opacity, 0);

  // At midpoint of crossfade both are 0.5 (smoothstep sum = 1.0, never black)
  const midT = (timings[0].outStart + timings[0].outEnd) / 2;
  const midOld = evaluateOverlayAnimationFrame({
    timeSec: midT,
    timing: timings[0],
    animationType: 'smooth-motion',
    exitAnimation: 'mirror',
    motionPx: 12,
  });
  const midNew = evaluateOverlayAnimationFrame({
    timeSec: midT,
    timing: timings[1],
    animationType: 'smooth-motion',
    exitAnimation: 'mirror',
    motionPx: 12,
  });
  assert.ok(Math.abs(midOld.opacity - 0.5) < 1e-6);
  assert.ok(Math.abs(midNew.opacity - 0.5) < 1e-6);
});
