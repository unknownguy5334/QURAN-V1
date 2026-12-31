import test from 'node:test';
import assert from 'node:assert/strict';
import { loadQuranIndex, matchTimedTranscript, recoverOpeningAndSpeechContinuity, type QuranAyahSegment } from './quran.js';
import {
  alignEnglishToArabicChunks,
  assignPhraseTimings,
  chunkArabicPhraseIndices,
  getDisplayArabicWords,
  segmentAyahsIntoPhrases,
  shouldSplitAyahPhrase,
  sliceCanonicalEnglishByTokenRanges,
  splitAyahOccurrenceDeterministic,
  validateEnglishMatchesSource,
  validateStoredProjectSegments,
  validateVersePhraseList,
} from './quran-phrases.js';
import {
  buildAnimatedOverlayTimings,
  buildOriginalBaseFilter,
  buildStaticFxSvg,
  DEFAULT_RENDER_SETTINGS,
  normalizeRenderSegments,
  sanitizeRenderSettings,
} from './quran-render.js';

const indexPromise = loadQuranIndex();

function makeWholeSegment(surah: number, ayah: number, start: number, end: number, verse: { arabic: string; english: string }): QuranAyahSegment {
  return {
    id: `${surah}:${ayah}:${start.toFixed(2)}`,
    surah,
    ayah,
    start,
    end,
    arabic: verse.arabic,
    english: verse.english,
    confidence: 0.96,
    source: 'transcript-alignment',
  };
}

test('short standalone Ayahs stay as 1 phrase with isAyahEnd=true', async () => {
  const index = await indexPromise;
  for (const ref of ['37:124', '37:127', '37:131', '1:1', '1:2', '1:3', '87:17']) {
    const verse = index.byRef.get(ref)!;
    assert.ok(verse, `Expected verse ${ref}`);
    const [surah, ayah] = ref.split(':').map(Number);
    const phrases = splitAyahOccurrenceDeterministic(makeWholeSegment(surah, ayah, 1, 5, verse), verse);
    assert.equal(phrases.length, 1, `Short verse ${ref} should stay 1 phrase, got ${phrases.length}`);
    assert.equal(phrases[0].isAyahEnd, true, `Short verse ${ref} must have isAyahEnd=true`);
    assert.equal(phrases[0].english, verse.english.trim());
  }
});

test('long and multi-clause Ayahs split into ordered canonical phrase pairs', async () => {
  const index = await indexPromise;
  for (const ref of ['29:57', '29:58', '30:41', '30:42', '8:1', '8:2', '8:4', '16:58', '16:59', '20:129', '20:131', '20:134', '2:282', '2:25', '2:215', '14:35', '50:9', '77:48']) {
    const verse = index.byRef.get(ref)!;
    assert.ok(verse, `Expected verse ${ref}`);
    const [surah, ayah] = ref.split(':').map(Number);
    const result = splitAyahOccurrenceDeterministic(makeWholeSegment(surah, ayah, 0, 20, verse), verse);
    assert.ok(result.length >= 1, `${ref} must produce at least one phrase`);
    const expectedArabic = getDisplayArabicWords(verse.arabic).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
    const actualArabic = result.flatMap((p) => getDisplayArabicWords(p.arabic)).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
    assert.deepEqual(actualArabic, expectedArabic, `${ref} phrases must reconstruct the canonical Arabic in order`);
    const alignment = validateVersePhraseList(result.map((p) => ({ arabic: p.arabic, english: p.english })), verse.english);
    assert.equal(alignment.ok, true, `${ref} English phrases must reconstruct and match the canonical translation: ${alignment.reason}`);
    assert.equal(result[result.length - 1].isAyahEnd, true, `${ref} final phrase must carry the Ayah-end marker`);
    for (const phrase of result) {
      assert.ok(phrase.end > phrase.start, `${ref} phrase timing must be positive`);
      assert.ok(phrase.english.trim().length > 0, `${ref} English phrase must not be empty`);
    }
  }

  for (const ref of ['2:25', '2:215', '14:35', '50:9', '77:48']) {
    const verse = index.byRef.get(ref)!;
    const [surah, ayah] = ref.split(':').map(Number);
    const result = splitAyahOccurrenceDeterministic(makeWholeSegment(surah, ayah, 0, 20, verse), verse);
    assert.ok(result.length > 1, `${ref} should display progressively in phrase-sized captions`);
  }
});

test('partial Ayah recognition displays only the heard Arabic and its exact contiguous translation', async () => {
  const index = await indexPromise;
  const verse = index.byRef.get('30:41')!;
  const totalWords = getDisplayArabicWords(verse.arabic).length;
  const partialEnd = Math.min(7, totalWords - 4);
  const partialSeg: QuranAyahSegment = {
    id: '30:41:0.00', surah: 30, ayah: 41, start: 2, end: 8,
    arabic: verse.arabic, english: verse.english, confidence: 0.94,
    source: 'transcript-alignment', verseWordStart: 0,
    verseWordEnd: partialEnd,
  };
  const result = await segmentAyahsIntoPhrases([partialSeg], index, { useGemini: false });
  const expectedArabic = getDisplayArabicWords(verse.arabic).slice(0, partialEnd + 1).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
  const actualArabic = result.flatMap((p) => getDisplayArabicWords(p.arabic)).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
  assert.deepEqual(actualArabic, expectedArabic, 'Partial recognition must never display words that were not heard');
  const partialCheck = validateVersePhraseList(result.map((p) => ({ arabic: p.arabic, english: p.english })), verse.english, { isPartial: true });
  assert.equal(partialCheck.ok, true, partialCheck.reason);
  assert.ok(result.every((p) => p.isAyahEnd !== true), 'Partial recognition must not display an Ayah-end marker');
});

test('a real reciter pause splits even a short Ayah into synchronized phrase captions', async () => {
  const index = await indexPromise;
  const verse = index.byRef.get('1:2')!;
  const words = getDisplayArabicWords(verse.arabic);
  const hints = [
    { versePos: 0, start: 1.00, end: 1.25 },
    { versePos: 1, start: 1.35, end: 1.60 },
    { versePos: 2, start: 2.15, end: 2.40 },
    { versePos: 3, start: 2.50, end: 2.80 },
  ];
  const segment = makeWholeSegment(1, 2, 1.00, 2.90, verse);
  segment.wordTimings = hints;
  const phrases = splitAyahOccurrenceDeterministic(segment, verse);
  assert.equal(phrases.length, 2, 'The 0.55s pause between Allah and Lord should create a phrase transition');
  assert.match(phrases[0].arabic, /ٱلۡحَمۡدُ.*لِلَّهِ/);
  assert.match(phrases[1].arabic, /رَبِّ.*ٱلۡعَٰلَمِينَ/);
  assert.match(phrases[0].english, /All praise is for Allah/);
  assert.match(phrases[1].english, /Lord of all worlds/);
  assert.ok(Math.abs(phrases[1].start - 2.12) <= 0.10, `Second phrase should start at the next recited word, got ${phrases[1].start}`);
  assert.equal(phrases[1].isAyahEnd, true);
});

test('chunkArabicPhraseIndices respects interior waqf marks and does not split Arabic binders', async () => {
  const index = await indexPromise;
  const verse29_57 = index.byRef.get('29:57')!;
  const words = getDisplayArabicWords(verse29_57.arabic);
  assert.equal(shouldSplitAyahPhrase(words, verse29_57.english), true);
  const chunks = chunkArabicPhraseIndices(words);
  assert.equal(chunks.length, 2, '29:57 should split cleanly at the ۖ waqf mark into 2 phrases');
  assert.ok(/[\u06D6]/.test(words[chunks[0].endIdx]), 'First chunk of 29:57 should end right at the ۖ stop mark');
});

test('assignPhraseTimings produces strictly monotonic non-overlapping timestamps using word hints', () => {
  const words = ['w0', 'w1', 'w2', 'w3', 'w4', 'w5', 'w6', 'w7'];
  const chunks = [
    { startIdx: 0, endIdx: 3 },
    { startIdx: 4, endIdx: 7 },
  ];
  const timings = assignPhraseTimings(
    10,
    18,
    0,
    [
      { versePos: 0, start: 10.0, end: 10.8 },
      { versePos: 3, start: 12.7, end: 13.4 },
      { versePos: 4, start: 14.2, end: 14.9 },
      { versePos: 7, start: 17.1, end: 17.9 },
    ],
    chunks,
    words,
  );
  assert.equal(timings.length, 2);
  assert.ok(timings[0].start < timings[0].end);
  assert.ok(timings[0].end <= timings[1].start);
  assert.ok(timings[1].start < timings[1].end);
  assert.ok(timings[0].end >= 13.4 && timings[1].start <= 14.2);
});

test('alignEnglishToArabicChunks preserves ˹...˺ brackets on unit splits', () => {
  const en = 'Corruption has spread on land and sea because of what ˹people’s˺ hands have done, so that Allah may cause them to taste ˹the consequences of˺ some of their deeds and perhaps they might return ˹to the Right Path˺.';
  const arWords = new Array(16).fill('كلمة');
  const chunks = [
    { startIdx: 0, endIdx: 4 },
    { startIdx: 5, endIdx: 9 },
    { startIdx: 10, endIdx: 12 },
    { startIdx: 13, endIdx: 15 },
  ];
  const aligned = alignEnglishToArabicChunks(en, arWords, chunks);
  assert.equal(aligned.length, 4);
  for (const piece of aligned) {
    const opens = (piece.match(/˹/g) || []).length;
    const closes = (piece.match(/˺/g) || []).length;
    assert.equal(opens, closes, `Unbalanced brackets in "${piece}"`);
  }
});

test('matchTimedTranscript reclaims split Uthmani compound vocatives ("يا زكريا" at 43.5s), anchors repeated phrases, and eliminates continuous gaps', async () => {
  const index = await indexPromise;
  const raw = [
    ['يرثني', 35.4, 36.3], ['ويرث', 36.3, 36.9], ['من', 36.9, 37.3], ['ال', 37.3, 37.7], ['يعقوب', 37.7, 40.1],
    ['واجعله', 40.6, 41.4], ['ربي', 41.4, 41.9], ['رضيا', 41.9, 43.0],
    ['يا', 43.5, 43.8], ['زكريا', 43.8, 45.0], ['انا', 45.0, 46.1], ['نبشرك', 46.1, 47.2],
    ['بغلام', 47.2, 48.1], ['اسمه', 48.1, 48.9], ['يحيى', 48.9, 49.7],
    ['لم', 49.7, 50.0], ['نجعل', 50.0, 50.8], ['له', 50.8, 51.0],
    ['لم', 51.6, 51.9], ['نجعل', 51.9, 52.6], ['له', 52.6, 53.2],
    ['من', 53.2, 54.7], ['قبل', 54.7, 55.2], ['سميا', 55.2, 56.6],
  ] as const;
  const words = raw.map(([text, start, end], indexNum) => ({ index: indexNum, text, start, end }));

  const ayahs = matchTimedTranscript(words, index);
  const v19_6 = ayahs.find((a) => a.surah === 19 && a.ayah === 6);
  const v19_7 = ayahs.find((a) => a.surah === 19 && a.ayah === 7);
  assert.ok(v19_6, 'Expected 19:6');
  assert.ok(v19_7, 'Expected 19:7');
  assert.equal(v19_7.start, 43.5, '19:7 must reclaim split vocative "يا" at 43.5s');
  assert.equal(v19_6.end, 43.0, 'Genuine 0.50s pause between 19:6 end (43.0s) and 19:7 start (43.5s) must be preserved');

  const phrases = await segmentAyahsIntoPhrases(ayahs, index, { useGemini: false });
  const ayah6 = phrases.filter((p) => p.surah === 19 && p.ayah === 6);
  const ayah7 = phrases.filter((p) => p.surah === 19 && p.ayah === 7);
  assert.ok(ayah6.length >= 1 && ayah7.length >= 1, 'Expected phrase captions for both matched Ayahs');
  for (const [ref, group] of [['19:6', ayah6], ['19:7', ayah7]] as const) {
    const verse = index.byRef.get(ref)!;
    const joinedArabic = group.flatMap((p) => getDisplayArabicWords(p.arabic)).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
    const canonicalArabic = getDisplayArabicWords(verse.arabic).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
    assert.deepEqual(joinedArabic, canonicalArabic, `${ref} phrase captions must reconstruct the canonical Arabic`);
    const alignment = validateVersePhraseList(group.map((p) => ({ arabic: p.arabic, english: p.english })), verse.english);
    assert.equal(alignment.ok, true, `${ref}: ${alignment.reason}`);
  }
  assert.equal(ayah7[0].start, 43.5, '19:7 first phrase must begin at the detected split vocative "يا"');
  assert.ok(ayah7[ayah7.length - 1].end > ayah7[0].start && ayah7[ayah7.length - 1].end <= 56.72, `Ayah 19:7 final phrase end ${ayah7[ayah7.length - 1].end} must be close to its last detected word`);
  assert.ok(ayah6[ayah6.length - 1].end <= ayah7[0].start, 'The previous caption must end before the next Ayah begins');
  assert.ok(ayah7[0].start - ayah6[ayah6.length - 1].end <= 0.5, 'The caption handoff should remain close to the real recitation transition');
});

test('buildAnimatedOverlayTimings enforces zero pre-roll, immediate onset, full end opacity, and zero-overlap continuous switches', () => {
  const segments: QuranAyahSegment[] = [
    { id: '1', surah: 1, ayah: 1, start: 1.0, end: 5.0, arabic: 'a', english: 'a', confidence: 1, source: 'transcript-alignment' },
    { id: '2', surah: 1, ayah: 2, start: 5.04, end: 9.0, arabic: 'b', english: 'b', confidence: 1, source: 'transcript-alignment' },
    { id: '3', surah: 1, ayah: 3, start: 12.0, end: 15.0, arabic: 'c', english: 'c', confidence: 1, source: 'transcript-alignment' },
  ];

  const normalized = normalizeRenderSegments(segments, 16.0);
  assert.equal(normalized[0].end, normalized[1].start, 'Small 0.04s gap must snap cleanly to zero gap');
  assert.equal(normalized[1].end, 12.0, 'Verse 2 must stay displayed through the 3.0s pause until verse 3 begins at 12.0s');
  assert.equal(normalized[2].end, 16.0, 'Final verse must stay displayed until video duration');

  const timings = buildAnimatedOverlayTimings(segments, 16.0);
  assert.equal(timings.length, 3);
  assert.equal(timings[0].transitionOutType, 'switch');
  assert.equal(timings[1].transitionInType, 'switch');
  assert.equal(timings[1].transitionOutType, 'switch');
  assert.equal(timings[2].transitionInType, 'switch');

  // Switch between 0 and 1 performs a symmetric smooth crossfade starting exactly at 5.040.
  assert.equal(timings[0].outStart, timings[1].inStart);
  assert.ok(timings[0].outEnd > timings[1].inStart);
  assert.equal(timings[0].outEnd, timings[1].inEnd);
  // Switch between 1 and 2 holds verse 2 until 12.000 then smoothly crossfades into verse 3.
  assert.equal(timings[1].outStart, timings[2].inStart);
  assert.ok(timings[1].outEnd > timings[2].inStart);
  assert.equal(timings[1].outEnd, timings[2].inEnd);

  // Initial entrance ramp stays crisp (<= 0.08s), final verse holds cleanly to duration 16.0.
  assert.equal(timings[0].inStart, 1.0);
  assert.ok(timings[0].inEnd - timings[0].inStart > 0 && timings[0].inEnd - timings[0].inStart <= 0.081);
  assert.equal(timings[2].outStart, 16.0);
  assert.equal(timings[2].outEnd, 16.0);

  for (let i = 0; i < timings.length; i++) {
    const t = timings[i];
    assert.ok(t.inStart >= t.start && t.inStart <= t.inEnd && t.inEnd <= t.outStart && t.outStart <= t.outEnd && t.outEnd <= 16.0);
    if (i < timings.length - 1) {
      assert.equal(t.outStart, timings[i + 1].inStart, 'Previous verse must hold full opacity until next verse starts');
      assert.equal(t.outEnd, timings[i + 1].inEnd, 'Crossfade must finish symmetrically with zero gap or triple overlap');
    }
  }

  // Instant hard cut sets zero fade ramp while preserving exact timestamps.
  const instantTimings = buildAnimatedOverlayTimings(segments, 16.0, 0.5, 'instant');
  assert.equal(instantTimings[0].inStart, instantTimings[0].inEnd);
  assert.equal(instantTimings[0].outStart, instantTimings[0].outEnd);

  // Instant exit animation cuts cleanly at segment end while retaining crisp entrance ramp.
  const instantExit = buildAnimatedOverlayTimings(segments, 16.0, 0.5, 'fade-rise', 'instant');
  assert.ok(instantExit[0].inEnd > instantExit[0].inStart);
  assert.equal(instantExit[0].outStart, instantExit[0].outEnd);
});

test('smooth-motion preserves smoothstep/cosine curves during crisp silence entrance and continuous hold-to-end', async () => {
  const { evaluateOverlayAnimationFrame, computeEffectiveMotionDistance } = await import('./animation-math.js');
  const sanitized = sanitizeRenderSettings({
    animationType: 'smooth-motion',
    transitionSeconds: 0.30,
    exitAnimation: 'mirror',
    motionDistancePx: 28,
  });
  assert.equal(sanitized.animationType, 'smooth-motion');
  assert.equal(sanitized.transitionSeconds, 0.30);
  assert.equal(computeEffectiveMotionDistance('smooth-motion', 28), 12);

  const segments: QuranAyahSegment[] = [
    { id: '1', surah: 1, ayah: 1, start: 1.0, end: 4.0, arabic: 'a', english: 'a', confidence: 1, source: 'transcript-alignment' },
    { id: '2', surah: 1, ayah: 2, start: 4.0, end: 7.0, arabic: 'b', english: 'b', confidence: 1, source: 'transcript-alignment' },
  ];

  const timings = buildAnimatedOverlayTimings(segments, 10.0, 0.30, 'smooth-motion', 'mirror');
  assert.equal(timings.length, 2);
  const t0 = timings[0];
  const t1 = timings[1];
  // Segment 0 enters at 1.000 with crisp <= 0.08s ramp, holds to 4.000, then crossfades smoothly into segment 1
  assert.equal(t0.inStart, 1.0);
  assert.ok(t0.inEnd - t0.inStart > 0 && t0.inEnd - t0.inStart <= 0.08);
  assert.equal(t0.outStart, 4.0);
  assert.ok(t0.outEnd > 4.0 && t0.outEnd <= 4.32);
  // Segment 1 begins entering at exact onset 4.000 symmetrically and holds cleanly to duration 10.000
  assert.equal(t1.inStart, 4.0);
  assert.equal(t1.inEnd, t0.outEnd);
  assert.equal(t1.outStart, 10.0);
  assert.equal(t1.outEnd, 10.0);

  // Evaluate smoothstep opacity & raised-cosine vertical glide on silence entrance and exit curve
  const enterStart = evaluateOverlayAnimationFrame({ timeSec: t0.inStart, timing: t0, animationType: 'smooth-motion', exitAnimation: 'mirror', motionPx: 12 });
  const enterMid = evaluateOverlayAnimationFrame({ timeSec: (t0.inStart + t0.inEnd) / 2, timing: t0, animationType: 'smooth-motion', exitAnimation: 'mirror', motionPx: 12 });
  const enterEnd = evaluateOverlayAnimationFrame({ timeSec: t0.inEnd, timing: t0, animationType: 'smooth-motion', exitAnimation: 'mirror', motionPx: 12 });
  assert.ok(Math.abs(enterStart.opacity - 0) < 1e-6);
  assert.ok(Math.abs(enterMid.opacity - 0.5) < 1e-6);
  assert.ok(Math.abs(enterEnd.opacity - 1) < 1e-6);
  assert.ok(Math.abs(enterStart.translateY - 12) < 1e-6);
  assert.ok(Math.abs(enterMid.translateY - 6) < 1e-6);
  assert.ok(Math.abs(enterEnd.translateY - 0) < 1e-6);

  const syntheticExit = { inStart: 4.0, inEnd: 4.0, outStart: 7.0, outEnd: 7.135 };
  const exitStart = evaluateOverlayAnimationFrame({ timeSec: syntheticExit.outStart, timing: syntheticExit, animationType: 'smooth-motion', exitAnimation: 'mirror', motionPx: 12 });
  const exitMid = evaluateOverlayAnimationFrame({ timeSec: (syntheticExit.outStart + syntheticExit.outEnd) / 2, timing: syntheticExit, animationType: 'smooth-motion', exitAnimation: 'mirror', motionPx: 12 });
  const exitAlmostEnd = evaluateOverlayAnimationFrame({ timeSec: syntheticExit.outEnd - 1e-4, timing: syntheticExit, animationType: 'smooth-motion', exitAnimation: 'mirror', motionPx: 12 });
  const exitAfter = evaluateOverlayAnimationFrame({ timeSec: syntheticExit.outEnd, timing: syntheticExit, animationType: 'smooth-motion', exitAnimation: 'mirror', motionPx: 12 });
  assert.ok(Math.abs(exitStart.opacity - 1) < 1e-6);
  assert.ok(Math.abs(exitMid.opacity - 0.5) < 1e-6);
  assert.ok(exitAlmostEnd.opacity < 0.01);
  assert.ok(Math.abs(exitStart.translateY - 0) < 1e-6);
  assert.ok(Math.abs(exitMid.translateY - -6) < 1e-6);
  assert.ok(Math.abs(exitAlmostEnd.translateY - -12) < 0.02);
  assert.equal(exitAfter.phase, 'after');
  assert.equal(exitAfter.opacity, 0);
});

test('sanitizeRenderSettings enforces reference-matched typography defaults, clamps bounds, and validates enums/colors', () => {
  assert.equal(DEFAULT_RENDER_SETTINGS.arabicSizeScale, 1.00);
  assert.equal(DEFAULT_RENDER_SETTINGS.englishSizeScale, 0.95);

  const clamped = sanitizeRenderSettings({
    arabicSizeScale: 99,
    englishSizeScale: 0.05,
    lineGapPx: 100,
    verticalPositionPct: -10,
    englishMaxWidthPct: 120,
    englishLetterSpacing: 12,
    englishCase: 'uppercase',
    englishFontStyle: 'regular',
    showEnglish: false,
    showAyahNumber: false,
    verseRefPosition: 'above-arabic',
    watermarkText: '  @quranreels<script>  ',
    textColor: ' #e8d4a2 ',
    englishColorMode: 'soft-gold',
    textOpacity: 0.1,
    textShadowStrength: -4,
    textGlowStrength: 9,
    textGlowColor: '#e8d4a2',
    textStrokeWidthScale: 9,
    textBackdrop: 'glass-card',
    textBackdropOpacity: 2,
    colorFilter: 'teal-orange',
    videoExposure: 0.1,
    videoContrast: 5,
    videoFade: 2,
    videoDimOpacity: 2,
    videoSaturation: -2,
    videoWarmth: 2.5,
    videoTint: -3,
    videoSharpen: 4,
    vignetteStrength: 5,
    filmGrain: 3,
    dreamGlow: 2,
    chromaticAberration: 2,
    vhsScanlines: 3,
    softFocus: 3,
    letterboxPct: 50,
    scrimMode: 'center-band',
    scrimStrength: 2,
    cameraMotion: 'slow-zoom-in',
    cameraMotionIntensity: 5,
    mirrorVideo: true,
    animationType: 'blur-reveal',
    exitAnimation: 'fade-only',
    transitionSeconds: 3,
    motionDistancePx: 200,
  });
  assert.equal(clamped.arabicSizeScale, 1.50);
  assert.equal(clamped.englishSizeScale, 0.50);
  assert.equal(clamped.lineGapPx, 48);
  assert.equal(clamped.verticalPositionPct, 18);
  assert.equal(clamped.englishMaxWidthPct, 94);
  assert.equal(clamped.englishLetterSpacing, 4.0);
  assert.equal(clamped.englishCase, 'uppercase');
  assert.equal(clamped.englishFontStyle, 'regular');
  assert.equal(clamped.showEnglish, false);
  assert.equal(clamped.showAyahNumber, false);
  assert.equal(clamped.verseRefPosition, 'above-arabic');
  assert.equal(clamped.watermarkText, '@quranreelsscript');
  assert.equal(clamped.textColor, '#E8D4A2');
  assert.equal(clamped.englishColorMode, 'soft-gold');
  assert.equal(clamped.textOpacity, 0.5);
  assert.equal(clamped.textShadowStrength, 0);
  assert.equal(clamped.textGlowStrength, 1.5);
  assert.equal(clamped.textGlowColor, '#E8D4A2');
  assert.equal(clamped.textStrokeWidthScale, 2.5);
  assert.equal(clamped.textBackdrop, 'glass-card');
  assert.equal(clamped.textBackdropOpacity, 0.85);
  assert.equal(clamped.colorFilter, 'teal-orange');
  assert.equal(clamped.videoExposure, 0.3);
  assert.equal(clamped.videoContrast, 1.5);
  assert.equal(clamped.videoFade, 0.45);
  assert.equal(clamped.videoDimOpacity, 0.85);
  assert.equal(clamped.videoSaturation, 0);
  assert.equal(clamped.videoWarmth, 0.5);
  assert.equal(clamped.videoTint, -0.4);
  assert.equal(clamped.videoSharpen, 1.0);
  assert.equal(clamped.vignetteStrength, 1.0);
  assert.equal(clamped.filmGrain, 1.0);
  assert.equal(clamped.dreamGlow, 1.0);
  assert.equal(clamped.chromaticAberration, 1.0);
  assert.equal(clamped.vhsScanlines, 1.0);
  assert.equal(clamped.softFocus, 1.0);
  assert.equal(clamped.letterboxPct, 18);
  assert.equal(clamped.scrimMode, 'center-band');
  assert.equal(clamped.scrimStrength, 0.85);
  assert.equal(clamped.cameraMotion, 'slow-zoom-in');
  assert.equal(clamped.cameraMotionIntensity, 1.0);
  assert.equal(clamped.mirrorVideo, true);
  assert.equal(clamped.animationType, 'blur-reveal');
  assert.equal(clamped.exitAnimation, 'fade-only');
  assert.equal(clamped.transitionSeconds, 1.10);
  assert.equal(clamped.motionDistancePx, 64);

  const fallback = sanitizeRenderSettings({
    arabicSizeScale: Number.NaN,
    videoExposure: undefined,
    textColor: 'invalid-color',
    animationType: 'bogus' as never,
    englishCase: 'titlecase' as never,
    colorFilter: 'neon' as never,
  });
  assert.deepEqual(fallback, DEFAULT_RENDER_SETTINGS);
});

test('buildOriginalBaseFilter brackets planar RGB FX in gbrp (no unsharp/yuv444p) and buildStaticFxSvg renders vignette/letterbox', () => {
  const moodySettings = sanitizeRenderSettings({
    videoExposure: 0.72,
    videoContrast: 1.12,
    videoFade: 0.15,
    videoDimOpacity: 0.46,
    videoSaturation: 0.85,
    videoWarmth: 0.14,
    videoTint: -0.10,
    videoSharpen: 0.35,
    colorFilter: 'warm-vintage',
    vignetteStrength: 0.5,
    filmGrain: 0.4,
    dreamGlow: 0.3,
    chromaticAberration: 0.35,
    vhsScanlines: 0.35,
    letterboxPct: 8,
  });
  const moody = buildOriginalBaseFilter(moodySettings, {
    colorInfo: { inMatrix: 'bt709', inRange: 'tv' },
    width: 720,
    height: 1280,
    duration: 8,
    keepRgb: false,
  });
  assert.ok(
    moody.includes('scale=720:1280:force_original_aspect_ratio=decrease:flags=lanczos:in_color_matrix=bt709:in_range=tv:out_color_matrix=bt709:out_range=pc,pad=720:1280:(ow-iw)/2:(oh-ih)/2:black,setsar=1,format=rgb24'),
    'Must scale proportionally with padding and decode directly to full-range rgb24',
  );
  assert.ok(moody.includes('colorchannelmixer='), 'Saturation/warmth/tint/LUT must apply unified RGB matrix');
  assert.ok(moody.includes('lutrgb='), 'Exposure/contrast/fade/dim must run in full-range rgb24 space');
  assert.ok(!moody.includes('unsharp='), 'Must not use unsharp (triggers yuv444p bt601 auto-scaler)');
  assert.ok(moody.includes('convolution='), 'Sharpen must use planar gbrp convolution');
  assert.ok(moody.includes(',format=gbrp,') && moody.includes(',format=rgb24,'), 'Planar filters must stay bracketed between format=gbrp and format=rgb24');
  assert.ok(moody.includes('blend=all_mode=screen'), 'Dream glow must add screen blend');
  assert.ok(moody.includes('rgbashift='), 'Chromatic aberration must add rgbashift');
  assert.ok(moody.includes('noise=alls='), 'Film grain must add temporal noise');
  assert.ok(moody.indexOf('blend=all_mode=screen') < moody.indexOf('clip(val*0.5400'), 'Dimming must apply AFTER dreamGlow bloom to match CSS layer order');
  assert.ok(moody.includes('out_color_matrix=bt709:out_range=tv,format=yuv420p'), 'Must convert cleanly back to TV-range yuv420p');
  assert.ok(moody.endsWith('[v0]'));

  const staticSvg = buildStaticFxSvg(720, 1280, moodySettings, 'original');
  assert.ok(staticSvg && staticSvg.includes('id="vignetteGrad"'), 'Static FX SVG must render elliptical radial vignette');
  assert.ok(staticSvg.includes('id="scanlines"'), 'Static FX SVG must render scanlines');
  assert.ok(staticSvg.includes('fill="#000000"'), 'Static FX SVG must render letterbox bars above vignette');

  const neutral = buildOriginalBaseFilter(
    sanitizeRenderSettings({
      videoExposure: 1.0,
      videoContrast: 1.0,
      videoFade: 0.0,
      videoDimOpacity: 0.0,
      videoSaturation: 1.0,
      videoWarmth: 0.0,
      videoTint: 0.0,
      vignetteStrength: 0.0,
    }),
  );
  assert.ok(!neutral.includes('colorchannelmixer='), 'Neutral color should skip colorchannelmixer');
  assert.ok(!neutral.includes('lutrgb='), 'Neutral tone should skip lutrgb');
});

test('validateVersePhraseList rejects duplicated English, broken construct binders, and cross-boundary semantic shifts', async () => {
  const index = await indexPromise;
  const v35_1 = index.byRef.get('35:1')!;
  const v35_2 = index.byRef.get('35:2')!;
  const v35_3 = index.byRef.get('35:3')!;
  const v35_4 = index.byRef.get('35:4')!;

  // Duplicated English clause in 35:2
  const dup35_2 = validateVersePhraseList(
    [
      { arabic: 'مَّا يَفۡتَحِ ٱللَّهُ لِلنَّاسِ مِن رَّحۡمَةٖ', english: 'Whatever mercy Allah opens up for people, none can withhold it.' },
      { arabic: 'فَلَا مُمۡسِكَ لَهَاۖ', english: 'none can withhold it.' },
      { arabic: 'وَمَا يُمۡسِكۡ فَلَا مُرۡسِلَ لَهُۥ مِنۢ بَعۡدِهِۦۚ', english: 'And whatever He withholds, none but Him can release it.' },
      { arabic: 'وَهُوَ ٱلۡعَزِيزُ ٱلۡحَكِيمُ', english: 'For He is the Almighty, All-Wise.' },
    ],
    v35_2.english,
  );
  assert.equal(dup35_2.ok, false);

  // Duplicated "before you." in 35:4
  const dup35_4 = validateVersePhraseList(
    [
      { arabic: 'وَإِن يُكَذِّبُوكَ فَقَدۡ كُذِّبَتۡ رُسُلٞ', english: 'If you are rejected by them, so too were messengers before you.' },
      { arabic: 'مِّن قَبۡلِكَۚ', english: 'before you.' },
      { arabic: 'وَإِلَى ٱللَّهِ تُرۡجَعُ ٱلۡأُمُورُ', english: 'And to Allah ˹all˺ matters will be returned ˹for judgment˺.' },
    ],
    v35_4.english,
  );
  assert.equal(dup35_4.ok, false);

  // Split construct binder أُوْلِيٓ | أَجۡنِحَةٖ and "with wings" shifted in 35:1
  const brokenBinder35_1 = validateVersePhraseList(
    [
      { arabic: 'ٱلۡحَمۡدُ لِلَّهِ فَاطِرِ ٱلسَّمَٰوَٰتِ وَٱلۡأَرۡضِ', english: 'All praise is for Allah, the Originator of the heavens and the earth,' },
      { arabic: 'جَاعِلِ ٱلۡمَلَـٰٓئِكَةِ رُسُلًا أُوْلِيٓ', english: 'Who made angels ˹as His˺ messengers with wings—' },
      { arabic: 'أَجۡنِحَةٖ مَّثۡنَىٰ وَثُلَٰثَ وَرُبَٰعَۚ', english: 'two, three, or four.' },
      { arabic: 'يَزِيدُ فِي ٱلۡخَلۡقِ مَا يَشَآءُۚ', english: 'He increases in creation whatever He wills.' },
      { arabic: 'إِنَّ ٱللَّهَ عَلَىٰ كُلِّ شَيۡءٖ قَدِيرٞ', english: 'Surely Allah is Most Capable of everything.' },
    ],
    v35_1.english,
  );
  assert.equal(brokenBinder35_1.ok, false);

  // "other than Allah" shifted onto هَلۡ مِنۡ خَٰلِقٍ in 35:3
  const shiftedAnchor35_3 = validateVersePhraseList(
    [
      { arabic: 'يَـٰٓأَيُّهَا ٱلنَّاسُ ٱذۡكُرُواْ نِعۡمَتَ ٱللَّهِ عَلَيۡكُمۡۚ', english: 'O humanity! Remember Allah’s favours upon you.' },
      { arabic: 'هَلۡ مِنۡ خَٰلِقٍ', english: 'Is there any creator other than Allah' },
      { arabic: 'غَيۡرُ ٱللَّهِ يَرۡزُقُكُم', english: 'who provides for you' },
      { arabic: 'مِّنَ ٱلسَّمَآءِ وَٱلۡأَرۡضِۚ', english: 'from the heavens and the earth?' },
      { arabic: 'لَآ إِلَٰهَ إِلَّا هُوَۖ', english: 'There is no god ˹worthy of worship˺ except Him.' },
      { arabic: 'فَأَنَّىٰ تُؤۡفَكُونَ', english: 'How can you then be deluded ˹from the truth˺?' },
    ],
    v35_3.english,
  );
  assert.equal(shiftedAnchor35_3.ok, false);
});

test('Ibrahim 14:35-36 reject translation phrases shifted onto the wrong Arabic words', async () => {
  const index = await indexPromise;
  const v35 = index.byRef.get('14:35')!;
  const v36 = index.byRef.get('14:36')!;

  const valid35 = validateVersePhraseList([
    {
      arabic: 'وَإِذْ قَالَ إِبْرَٰهِيمُ رَبِّ ٱجْعَلْ هَٰذَا ٱلْبَلَدَ ءَامِنًا',
      english: '˹Remember˺ when Abraham prayed, “My Lord! Make this city ˹of Mecca˺ secure,',
    },
    {
      arabic: 'وَٱجْنُبْنِى وَبَنِىَّ أَن نَّعْبُدَ ٱلْأَصْنَامَ',
      english: 'and keep me and my children away from the worship of idols.',
    },
  ], v35.english);
  assert.equal(valid35.ok, true, valid35.reason);

  const invalid35 = validateVersePhraseList([
    {
      arabic: 'وَإِذْ قَالَ إِبْرَٰهِيمُ رَبِّ ٱجْعَلْ هَٰذَا ٱلْبَلَدَ',
      english: '˹Remember˺ when Abraham prayed, “My Lord!',
    },
    {
      arabic: 'ءَامِنًا وَٱجْنُبْنِى وَبَنِىَّ',
      english: 'Make this city ˹of Mecca˺ secure, and keep me',
    },
    {
      arabic: 'أَن نَّعْبُدَ ٱلْأَصْنَامَ',
      english: 'and my children away from the worship of idols.',
    },
  ], v35.english);
  assert.equal(invalid35.ok, false, 'The validator must reject English meaning carried to the wrong Arabic phrase.');

  const valid36 = validateVersePhraseList([
    {
      arabic: 'رَبِّ إِنَّهُنَّ أَضْلَلْنَ كَثِيرًا مِّنَ ٱلنَّاسِ',
      english: 'My Lord! They have caused many people to go astray.',
    },
    {
      arabic: 'فَمَن تَبِعَنِى فَإِنَّهُۥ مِنِّى',
      english: 'So whoever follows me is with me,',
    },
    {
      arabic: 'وَمَنْ عَصَانِى فَإِنَّكَ غَفُورٌ رَّحِيمٌ',
      english: 'and whoever disobeys me—then surely You are ˹still˺ All-Forgiving, Most Merciful.',
    },
  ], v36.english);
  assert.equal(valid36.ok, true, valid36.reason);

  const invalid36 = validateVersePhraseList([
    {
      arabic: 'رَبِّ إِنَّهُنَّ أَضْلَلْنَ',
      english: 'My Lord!',
    },
    {
      arabic: 'كَثِيرًا مِّنَ ٱلنَّاسِ',
      english: 'They have caused many people to go astray.',
    },
    {
      arabic: 'فَمَن تَبِعَنِى فَإِنَّهُۥ مِنِّى ۖ وَمَنْ عَصَانِى فَإِنَّكَ غَفُورٌ رَّحِيمٌ',
      english: 'So whoever follows me is with me, and whoever disobeys me—then surely You are ˹still˺ All-Forgiving, Most Merciful.',
    },
  ], v36.english);
  assert.equal(invalid36.ok, false, 'The validator must keep the meaning of أَضْلَلْنَ with its English translation.');
});

 test('stored-project validation blocks incorrect Ibrahim 14:35-36 phrase assignments before rendering', async () => {
  const index = await indexPromise;
  const badCases = [
    {
      ref: '14:35',
      phrases: [
        { arabic: 'وَإِذۡ قَالَ إِبۡرَٰهِيمُ رَبِّ ٱجۡعَلۡ هَٰذَا ٱلۡبَلَدَ', english: '˹Remember˺ when Abraham prayed, “My Lord!' },
        { arabic: 'ءَامِنٗا وَٱجۡنُبۡنِي وَبَنِيَّ', english: 'Make this city ˹of Mecca˺ secure, and keep me' },
        { arabic: 'أَن نَّعۡبُدَ ٱلۡأَصۡنَامَ', english: 'and my children away from the worship of idols.' },
      ],
    },
    {
      ref: '14:36',
      phrases: [
        { arabic: 'رَبِّ إِنَّهُنَّ أَضۡلَلۡنَ', english: 'My Lord!' },
        { arabic: 'كَثِيرٗا مِّنَ ٱلنَّاسِۖ', english: 'They have caused many people to go astray.' },
        { arabic: 'فَمَن تَبِعَنِي فَإِنَّهُۥ مِنِّيۖ وَمَنۡ عَصَانِي فَإِنَّكَ غَفُورٞ رَّحِيمٞ', english: 'So whoever follows me is with me, and whoever disobeys me—then surely You are ˹still˺ All-Forgiving, Most Merciful.' },
      ],
    },
  ];

  for (const item of badCases) {
    const [surah, ayah] = item.ref.split(':').map(Number);
    const canonical = index.byRef.get(item.ref)!;
    const canonicalWords = getDisplayArabicWords(canonical.arabic);
    let cursor = 0;
    const stored: QuranAyahSegment[] = item.phrases.map((phrase, phraseIndex) => {
      const phraseWords = getDisplayArabicWords(phrase.arabic);
      const start = cursor;
      const end = cursor + phraseWords.length - 1;
      assert.deepEqual(
        canonicalWords.slice(start, end + 1).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')),
        phraseWords.map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')),
        `${item.ref} test fixture must be an exact consecutive Arabic partition`,
      );
      cursor = end + 1;
      return {
        id: `${item.ref}:bad:${phraseIndex}`,
        surah,
        ayah,
        start: phraseIndex,
        end: phraseIndex + 0.8,
        arabic: phrase.arabic,
        english: phrase.english,
        confidence: 0.99,
        source: 'transcript-alignment' as const,
        verseWordStart: start,
        verseWordEnd: end,
      };
    });
    assert.equal(cursor, canonicalWords.length, `${item.ref} fixture must cover the complete Ayah`);
    const result = validateStoredProjectSegments(stored, index);
    assert.equal(result.ok, false, `${item.ref} must fail the actual stored-project validation path`);
  }
});

test('assignPhraseTimings never extends captions beyond the detected Ayah occurrence', () => {
  const words = ['w0', 'w1', 'w2', 'w3'];
  const chunks = [{ startIdx: 0, endIdx: 1 }, { startIdx: 2, endIdx: 3 }];
  const timings = assignPhraseTimings(
    4,
    4.3,
    0,
    [
      { versePos: 0, start: 4.0, end: 4.08 },
      { versePos: 1, start: 4.08, end: 4.14 },
      { versePos: 2, start: 4.15, end: 4.22 },
      { versePos: 3, start: 4.22, end: 4.29 },
    ],
    chunks,
    words,
  );
  assert.ok(timings[0].start >= 4);
  assert.ok(timings[1].end <= 4.3, `Final caption end ${timings[1].end} must not exceed detected audio end 4.3`);
});

test('Surah Fatir 35:1-5 segments cleanly with zero duplicated English, intact construct heads, and exact Uthmani timing (فأنا at 62.6s)', async () => {
  const index = await indexPromise;
  const timedWords = [
    ['الحمد', 0.2, 1.1], ['لله', 1.1, 1.8], ['فاطر', 1.8, 2.5], ['السماوات', 2.5, 3.7], ['والارض', 3.7, 4.5],
    ['جاعل', 4.5, 5.2], ['الملائكه', 5.2, 7.9], ['رسلا', 7.9, 8.6], ['اولي', 8.6, 9.9], ['اجنحه', 9.9, 11.1],
    ['مثنى', 11.1, 11.8], ['وثلاث', 11.9, 12.8], ['ورباع', 12.8, 14.1],
    ['يزيد', 14.4, 15.2], ['في', 15.2, 15.4], ['الخلق', 15.4, 16.2], ['ما', 16.2, 16.6], ['يشاء', 16.6, 18.0],
    ['ان', 18.3, 19.4], ['الله', 19.4, 20.2], ['على', 20.2, 20.8], ['كل', 20.8, 21.3], ['شيء', 21.3, 22.2], ['قدير', 23.1, 24.4],
    ['ما', 24.7, 25.1], ['يفتح', 25.1, 25.8], ['الله', 25.8, 26.5], ['للناس', 26.5, 27.6], ['من', 27.6, 27.9], ['رحمه', 27.9, 28.9],
    ['فلا', 29.9, 30.4], ['ممسك', 30.6, 31.1], ['لها', 31.1, 32.0], ['وما', 32.3, 32.8], ['يمسك', 32.8, 33.6],
    ['فلا', 33.6, 34.2], ['مرسل', 34.2, 34.9], ['له', 34.9, 35.6], ['من', 35.6, 36.8], ['بعده', 36.8, 37.8],
    ['وهو', 37.8, 38.4], ['العزيز', 38.4, 39.3], ['الحكيم', 39.3, 41.1],
    ['يا', 41.7, 43.6], ['ايها', 43.6, 44.2], ['الناس', 44.2, 45.3], ['اذكروا', 45.3, 46.1], ['نعمت', 46.1, 46.9], ['الله', 46.9, 47.7], ['عليكم', 47.7, 49.0],
    ['هل', 49.4, 49.8], ['من', 49.8, 50.1], ['خالق', 50.1, 51.1], ['غير', 51.1, 51.7], ['الله', 51.7, 52.6], ['يرزقكم', 52.6, 54.6],
    ['من', 54.6, 54.9], ['السماء', 54.9, 57.0], ['والارض', 57.0, 57.8],
    ['لا', 58.5, 58.7], ['اله', 60.7, 61.4], ['الا', 61.4, 62.2], ['هو', 62.2, 62.6], ['فانا', 62.6, 64.6], ['تؤفكون', 64.8, 66.5],
    ['وان', 67.3, 68.1], ['يكذبوك', 68.1, 69.5], ['فقد', 69.5, 70.2], ['كذبت', 70.2, 71.2], ['رسل', 71.2, 71.8], ['من', 72.9, 73.0], ['قبلك', 73.9, 74.7],
    ['والى', 74.7, 75.2], ['الله', 75.2, 76.1], ['ترجع', 76.1, 76.9], ['الامور', 76.9, 78.8],
    ['يا', 79.8, 81.6], ['ايها', 81.6, 82.2], ['الناس', 82.2, 83.4], ['ان', 83.4, 84.6], ['وعد', 84.6, 85.1], ['الله', 85.1, 86.0], ['حق', 86.0, 86.8],
    ['فلا', 87.6, 88.1], ['تغرنكم', 88.1, 90.8], ['الحياه', 90.8, 91.7], ['الدنيا', 91.7, 93.0],
    ['ولا', 93.4, 94.0], ['يغرنكم', 94.0, 97.0], ['بالله', 97.0, 98.0], ['الغرور', 98.0, 99.8],
  ].map(([text, start, end], i) => ({ index: i, text: String(text), start: Number(start), end: Number(end) }));

  const matched = matchTimedTranscript(timedWords, index);
  assert.equal(matched.length, 5);
  assert.equal(matched[0].wordTimings?.length, 24, '35:1 must match all 24 Uthmani words including السماوات and الملائكه');
  assert.equal(matched[2].wordTimings?.length, 21, '35:3 must match all 21 Uthmani words including فانا -> فَأَنَّىٰ');
  assert.equal(matched[4].wordTimings?.length, 14, '35:5 must match all 14 Uthmani words including الحياه -> ٱلۡحَيَوٰةُ');

  const phrases = await segmentAyahsIntoPhrases(matched, index, { useGemini: false });
  const storedCheck = validateStoredProjectSegments(phrases, index);
  assert.equal(storedCheck.ok, true, storedCheck.reason);

  const ayah35_1 = phrases.filter((p) => p.surah === 35 && p.ayah === 1);
  assert.ok(ayah35_1.length >= 1);
  const verse35_1 = index.byRef.get('35:1')!;
  const joined35_1 = ayah35_1.flatMap((p) => getDisplayArabicWords(p.arabic)).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
  const canonical35_1 = getDisplayArabicWords(verse35_1.arabic).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
  assert.deepEqual(joined35_1, canonical35_1);
  assert.equal(validateVersePhraseList(ayah35_1.map((p) => ({ arabic: p.arabic, english: p.english })), verse35_1.english).ok, true);
  assert.ok(ayah35_1.some((p) => p.arabic.includes('أُوْلِيٓ أَجۡنِحَةٖ') && p.english.includes('with wings')),
    'The wings phrase must keep the exact Arabic and its English meaning together.');

  const ayah35_3 = phrases.filter((p) => p.surah === 35 && p.ayah === 3);
  assert.ok(ayah35_3.length >= 1);
  const verse35_3 = index.byRef.get('35:3')!;
  const joined35_3 = ayah35_3.flatMap((p) => getDisplayArabicWords(p.arabic)).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
  const canonical35_3 = getDisplayArabicWords(verse35_3.arabic).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
  assert.deepEqual(joined35_3, canonical35_3);
  assert.equal(validateVersePhraseList(ayah35_3.map((p) => ({ arabic: p.arabic, english: p.english })), verse35_3.english).ok, true);
  assert.ok(ayah35_3.some((p) => p.arabic.includes('غَيۡرُ ٱللَّهِ') && p.english.includes('other than Allah')),
    'The phrase غَيۡرُ ٱللَّهِ must not be paired with the previous Arabic words.');
  assert.equal(ayah35_3[0].start, 41.7, '35:3 first phrase starts at its first detected recited word');
  assert.ok(ayah35_3[ayah35_3.length - 1].end >= 66.5 && ayah35_3[ayah35_3.length - 1].end <= 66.62,
    `35:3 final phrase end ${ayah35_3[ayah35_3.length - 1].end} should match its last detected word`);
});

test('assignPhraseTimings anchors boundaries across slight STT word overlap and one-sided word hints', () => {
  const words = ['w0', 'w1', 'w2', 'w3', 'w4', 'w5'];
  const chunks = [
    { startIdx: 0, endIdx: 2 },
    { startIdx: 3, endIdx: 5 },
  ];
  // Slight 0.14s overlap between w2 (ends 13.00) and w3 (starts 12.86)
  const overlapped = assignPhraseTimings(
    10,
    18,
    0,
    [
      { versePos: 0, start: 10.0, end: 10.8 },
      { versePos: 2, start: 12.2, end: 13.0 },
      { versePos: 3, start: 12.86, end: 13.7 },
      { versePos: 5, start: 16.8, end: 17.8 },
    ],
    chunks,
    words,
  );
  assert.ok(overlapped[0].end >= 12.85 && overlapped[0].end <= 13.05, `Expected clamped overlap midpoint ~12.93, got ${overlapped[0].end}`);

  // One-sided hint when only first word of second phrase (w3 at 12.6s) is matched
  const oneSided = assignPhraseTimings(
    10,
    18,
    0,
    [
      { versePos: 3, start: 12.6, end: 13.4 },
      { versePos: 5, start: 16.8, end: 17.8 },
    ],
    chunks,
    words,
  );
  assert.ok(Math.abs(oneSided[1].start - 12.56) <= 0.10, `Expected one-sided boundary anchored near 12.6s, got ${oneSided[1].start}`);
});

test('Surah Qaf 50:1, 50:2, 50:6, 50:9, 50:13 use ordered synchronized phrase captions', async () => {
  const index = await indexPromise;
  for (const ayah of [1, 2, 6, 9, 13]) {
    const verse = index.byRef.get(`50:${ayah}`)!;
    const result = splitAyahOccurrenceDeterministic(makeWholeSegment(50, ayah, 0, 20, verse), verse);
    const joinedArabic = result.flatMap((p) => getDisplayArabicWords(p.arabic)).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
    const canonicalArabic = getDisplayArabicWords(verse.arabic).map((w) => w.replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, ''));
    assert.deepEqual(joinedArabic, canonicalArabic, `50:${ayah} Arabic phrases must reconstruct the complete Ayah`);
    const alignment = validateVersePhraseList(result.map((p) => ({ arabic: p.arabic, english: p.english })), verse.english);
    assert.equal(alignment.ok, true, `50:${ayah}: ${alignment.reason}`);
  }
  assert.ok(splitAyahOccurrenceDeterministic(makeWholeSegment(50, 9, 0, 20, index.byRef.get('50:9')!), index.byRef.get('50:9')!).length > 1,
    '50:9 should split the rain clause from the bringing-forth clause');

  const v50_9 = index.byRef.get('50:9')!;
  const timed = makeWholeSegment(50, 9, 102, 116, v50_9);
  timed.wordTimings = [
    { versePos: 6, start: 109.0, end: 110.2 },
    { versePos: 7, start: 110.2, end: 111.7 },
    { versePos: 8, start: 112.4, end: 113.4 },
    { versePos: 9, start: 113.4, end: 115.6 },
  ];
  const timedResult = splitAyahOccurrenceDeterministic(timed, v50_9);
  assert.equal(timedResult.length, 3, 'A second clear reciter pause should create a third phrase caption');
  assert.equal(timedResult[0].start, 102);
  assert.ok(Math.abs(timedResult[1].start - 109.0) <= 0.20, `Second phrase should start near the next timed recited word, got ${timedResult[1].start}`);
  assert.ok(timedResult[1].end <= timedResult[2].start);
  assert.ok(Math.abs(timedResult[2].end - 115.6) < 0.01, 'Final caption must match exact final timed word end 115.6s without fabricated tail extension');
  assert.match(timedResult[0].english, /send down blessed rain/);
  assert.ok(timedResult.slice(1).map((p) => p.english).join(' ').includes('bringing forth gardens and grains'));
});

test('recoverOpeningAndSpeechContinuity restores dropped 50:1 prefix only from genuinely timestamped transcript words', async () => {
  const index = await indexPromise;
  const v50_1 = index.byRef.get('50:1')!;
  const v50_2 = index.byRef.get('50:2')!;
  // Simulate Whisper skipping opening "قٓ وَٱلۡقُرۡءَانِ" so STT matched only 50:1 tail starting at 7.4s (or skipped 50:1)
  const truncated50_1: QuranAyahSegment = {
    id: '50:1:6.3',
    surah: 50,
    ayah: 1,
    start: 6.3,
    end: 7.4,
    arabic: 'ٱلۡمَجِيدِ',
    english: v50_1.english,
    confidence: 0.85,
    source: 'transcript-alignment',
    verseWordStart: 2,
    verseWordEnd: 2,
    isAyahEnd: true,
    wordTimings: [{ versePos: 2, start: 6.3, end: 7.4 }],
  };
  const seg50_2: QuranAyahSegment = {
    id: '50:2:8.0',
    surah: 50,
    ayah: 2,
    start: 8.0,
    end: 22.9,
    arabic: v50_2.arabic,
    english: v50_2.english,
    confidence: 0.92,
    source: 'transcript-alignment',
    verseWordStart: 0,
    verseWordEnd: getDisplayArabicWords(v50_2.arabic).length - 1,
    isAyahEnd: true,
  };
  const recovered = recoverOpeningAndSpeechContinuity(
    [truncated50_1, seg50_2],
    [
      { index: 0, text: 'قٓ', start: 0.0, end: 3.2 },
      { index: 1, text: 'والقرآن', start: 3.63, end: 6.2 },
      { index: 2, text: 'المجيد', start: 6.3, end: 7.4 },
    ],
    [
      { start: 0.0, end: 3.228 },
      { start: 3.634, end: 7.405 },
      { start: 8.0, end: 22.9 },
    ],
    index,
  );
  assert.equal(recovered[0].surah, 50);
  assert.equal(recovered[0].ayah, 1);
  assert.equal(recovered[0].start, 0);
  assert.equal(recovered[0].verseWordStart, 0);
  assert.equal(recovered[0].verseWordEnd, 2);
  assert.equal(recovered[0].arabic, v50_1.arabic);
  assert.equal(recovered[0].audioRecoveredFromSpeechInterval, undefined);
  assert.deepEqual(recovered[0].wordTimings?.map((hint) => [hint.versePos, hint.start, hint.end]), [[0, 0, 3.2], [1, 3.63, 6.2], [2, 6.3, 7.4]]);
});

test('1080x1920 proportional scaling filter prevents stretched backgrounds and enforces 9:16 canvas', () => {
  const settings = sanitizeRenderSettings({
    ...DEFAULT_RENDER_SETTINGS,
    animationType: 'smooth-motion',
    transitionSeconds: 0.3,
  });
  assert.equal(settings.animationType, 'smooth-motion');
  assert.equal(settings.transitionSeconds, 0.3);

  const filter = buildOriginalBaseFilter(settings, {
    colorInfo: { inMatrix: 'bt709', inRange: 'tv' },
    width: 1080,
    height: 1920,
    duration: 10,
  });
  assert.ok(
    filter.includes('scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos'),
    'Must proportionally scale to 1080x1920 without stretching',
  );
  assert.ok(
    filter.includes('pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black,setsar=1'),
    'Must center-pad to exact 1080x1920 with square pixels',
  );
});



test('Al-Imran 3:1-5 uses semantic phrase alignment ranges without changing the canonical English text', async () => {
  const index = await indexPromise;
  const sourceRefs = ['3:1', '3:2', '3:3', '3:4', '3:5'];
  const sourceSegments: QuranAyahSegment[] = sourceRefs.map((ref, i) => {
    const verse = index.byRef.get(ref)!;
    const [surah, ayah] = ref.split(':').map(Number);
    return makeWholeSegment(surah, ayah, i * 5, i * 5 + 4.8, verse);
  });

  const expectedParts: Record<string, string[]> = {
    '3:1': [index.byRef.get('3:1')!.english],
    '3:2': [
      'Allah! There is no god ˹worthy of worship˺',
      'except Him—the Ever-Living, All-Sustaining.',
    ],
    '3:3': [
      'He has revealed to you ˹O Prophet˺ the Book in truth,',
      'confirming what came before it,',
      'as He revealed the Torah and the Gospel',
    ],
    '3:4': [
      'previously, as a guide for people, and ˹also˺ revealed the Standard ˹to distinguish between right and wrong˺.',
      'Surely those who reject Allah’s revelations',
      'will suffer a severe torment.',
      'For Allah is Almighty, capable of punishment.',
    ],
    '3:5': [index.byRef.get('3:5')!.english],
  };

  const toRanges = (full: string, parts: string[]) => {
    const tokens = Array.from(full.matchAll(/\S+/g));
    const tokenIndexForPart = (part: string, from: number) => {
      const words = Array.from(part.matchAll(/\S+/g)).map((m) => m[0]);
      const sourceWords = tokens.map((m) => m[0]);
      for (let start = from; start <= sourceWords.length - words.length; start++) {
        if (words.every((word, offset) => word === sourceWords[start + offset])) return { start, end: start + words.length - 1 };
      }
      throw new Error(`Expected phrase is not an exact canonical translation slice: ${part}`);
    };
    let cursor = 0;
    return parts.map((part) => {
      const span = tokenIndexForPart(part, cursor);
      cursor = span.end + 1;
      return { startToken: span.start, endToken: span.end, confidence: 0.99 };
    });
  };

  const aligner = async (requests: Array<{ id: string; surah: number; ayah: number; canonicalEnglish: string; phrases: Array<{ id: string; arabic: string }> }>) => requests.map((request) => ({
    id: request.id,
    ranges: toRanges(request.canonicalEnglish, expectedParts[`${request.surah}:${request.ayah}`]),
  }));

  const result = await segmentAyahsIntoPhrases(sourceSegments, index, { translationAligner: aligner });
  const byAyah = new Map<string, QuranAyahSegment[]>();
  for (const phrase of result) {
    const key = `${phrase.surah}:${phrase.ayah}`;
    byAyah.set(key, [...(byAyah.get(key) || []), phrase]);
  }

  for (const ref of sourceRefs) {
    const verse = index.byRef.get(ref)!;
    const phrases = byAyah.get(ref) || [];
    assert.deepEqual(phrases.map((phrase) => phrase.english), expectedParts[ref], `${ref} must use its exact semantically aligned canonical translation parts`);
    assert.equal(validateVersePhraseList(phrases.map((phrase) => ({ arabic: phrase.arabic, english: phrase.english })), verse.english).ok, true, `${ref} phrases must reconstruct the canonical English translation`);
    const actualArabic = phrases.flatMap((phrase) => getDisplayArabicWords(phrase.arabic)).map((word) => normalizeTestArabic(word));
    const expectedArabic = getDisplayArabicWords(verse.arabic).map((word) => normalizeTestArabic(word));
    assert.deepEqual(actualArabic, expectedArabic, `${ref} phrases must reconstruct the exact canonical Arabic word sequence`);
  }

  const ayah32 = byAyah.get('3:2')!;
  assert.match(ayah32[0].arabic, /ٱللَّهُ لَآ إِلَٰهَ/);
  assert.match(ayah32[0].english, /There is no god/);
  assert.match(ayah32[1].arabic, /إِلَّا هُوَ/);
  assert.match(ayah32[1].english, /except Him/);

  const ayah34 = byAyah.get('3:4')!;
  assert.match(ayah34[1].arabic, /بِـَٔايَٰتِ.*ٱللَّهِ/);
  assert.match(ayah34[1].english, /Allah’s revelations/);
  assert.match(ayah34[2].arabic, /لَهُمۡ عَذَابٞ شَدِيدٞ/);
  assert.match(ayah34[2].english, /severe torment/);
  assert.match(ayah34[3].arabic, /وَٱللَّهُ.*عَزِيزٞ/);
  assert.match(ayah34[3].english, /Almighty/);
});


test('rejects the previous Al-Imran 3:2 and 3:4 semantic phrase shifts', async () => {
  const index = await loadQuranIndex();
  const sourceRefs = ['3:2', '3:4'];
  const sourceSegments = sourceRefs.map((ref, i) => {
    const verse = index.byRef.get(ref)!;
    return makeWholeSegment(verse.surah, verse.ayah, i * 5, i * 5 + 4.8, verse);
  });
  const oldWrongParts: Record<string, string[]> = {
    '3:2': [
      'Allah!',
      'There is no god ˹worthy of worship˺ except Him—the Ever-Living, All-Sustaining.',
    ],
    '3:4': [
      'previously, as a guide for people,',
      'and ˹also˺ revealed the Standard ˹to distinguish between right and wrong˺.',
      'Surely those who reject Allah’s revelations will suffer a severe torment.',
      'For Allah is Almighty, capable of punishment.',
    ],
  };
  const aligner = async (requests: Array<{ id: string; surah: number; ayah: number; canonicalEnglish: string }>) => requests.map((request) => {
    const ref = `${request.surah}:${request.ayah}`;
    const tokens = Array.from(request.canonicalEnglish.matchAll(/\S+/g)).map((match) => match[0]);
    let cursor = 0;
    const ranges = oldWrongParts[ref].map((part) => {
      const partTokens = Array.from(part.matchAll(/\S+/g)).map((match) => match[0]);
      let start = -1;
      for (let candidate = cursor; candidate <= tokens.length - partTokens.length; candidate++) {
        if (partTokens.every((token, i) => tokens[candidate + i] === token)) { start = candidate; break; }
      }
      assert.notEqual(start, -1, `${ref} regression fixture must be an exact source-text partition`);
      const end = start + partTokens.length - 1;
      cursor = end + 1;
      return { startToken: start, endToken: end, confidence: 0.99 };
    });
    return { id: request.id, ranges };
  });

  const result = await segmentAyahsIntoPhrases(sourceSegments, index, { translationAligner: aligner });
  const verse32 = index.byRef.get('3:2')!;
  const phrases32 = result.filter((phrase) => phrase.surah === 3 && phrase.ayah === 2);
  assert.equal(phrases32.length, 1, '3:2 must collapse to one safe caption rather than use the old incorrect phrase mapping');
  assert.equal(phrases32[0].arabic, verse32.arabic);
  assert.equal(phrases32[0].english, verse32.english);

  const verse34 = index.byRef.get('3:4')!;
  const phrases34 = result.filter((phrase) => phrase.surah === 3 && phrase.ayah === 4);
  assert.equal(validateVersePhraseList(phrases34.map((phrase) => ({ arabic: phrase.arabic, english: phrase.english })), verse34.english).ok, true, '3:4 repaired phrases must pass semantic validation');
  assert.equal(phrases34.map((phrase) => phrase.english).join(' '), verse34.english, '3:4 repaired phrases must reconstruct canonical English');
  assert.notDeepEqual(phrases34.map((phrase) => phrase.english), oldWrongParts['3:4'], '3:4 must reject the old shifted English partition');
  const first34 = phrases34.find((phrase) => /ٱلۡفُرۡقَانَ/.test(phrase.arabic));
  assert.ok(first34 && /Standard/.test(first34.english), '3:4 repaired alignment must keep ٱلۡفُرۡقَانَ paired with Standard');
  const torment34 = phrases34.find((phrase) => /عَذَابٞ/.test(phrase.arabic));
  assert.ok(torment34 && /torment/.test(torment34.english), '3:4 repaired alignment must keep عَذَابٞ paired with torment');
});

test('rejects Al-Anam 6:4-6:7, 6:10, and 6:14 phrase boundaries that shift Arabic meaning into a neighbouring caption', async () => {
  const index = await indexPromise;
  const fixtures: Array<{ ref: string; phrases: Array<{ arabic: string; english: string }> }> = [
    {
      ref: '6:4',
      phrases: [
        { arabic: 'وَمَا تَأْتِيهِم مِّنْ آيَةٍ', english: 'Whenever a sign comes' },
        { arabic: 'مِّنْ آيَاتِ رَبِّهِمْ', english: 'to them from their Lord,' },
        { arabic: 'إِلَّا كَانُوا عَنْهَا مُعْرِضِينَ', english: 'they turn away from it.' },
      ],
    },
    {
      ref: '6:5',
      phrases: [
        { arabic: 'فَقَدْ كَذَّبُوا بِالْحَقِّ لَمَّا جَاءَهُمْ', english: 'They have indeed rejected the truth' },
        { arabic: 'فَسَوْفَ يَأْتِيهِمْ أَنْبَاءُ', english: 'when it came to them,' },
        { arabic: 'مَا كَانُوا بِهِ يَسْتَهْزِءُونَ', english: 'so they will soon face the consequences of their ridicule.' },
      ],
    },
    {
      ref: '6:6',
      phrases: [
        { arabic: 'أَلَمْ يَرَوْا كَمْ أَهْلَكْنَا مِنْ قَبْلِهِمْ مِنْ قَرْنٍ', english: 'Have they not seen how many ˹disbelieving˺ peoples We destroyed before them?' },
        { arabic: 'مَكَّنَّاهُمْ فِي الْأَرْضِ مَا لَمْ نُمَكِّنْ', english: 'We had made them more established in the land than you.' },
        { arabic: 'لَكُمْ وَأَرْسَلْنَا السَّمَاءَ عَلَيْهِم مِدْرَارًا وَجَعَلْنَا الْأَنْهَارَ تَجْرِي مِنْ تَحْتِهِمْ', english: 'We sent down abundant rain for them and made rivers flow at their feet.' },
        { arabic: 'فَأَهْلَكْنَاهُم بِذُنُوبِهِمْ وَأَنْشَأْنَا مِنْ بَعْدِهِمْ قَرْنًا آخَرِينَ', english: 'Then We destroyed them for their sins and replaced them with other peoples.' },
      ],
    },
    {
      ref: '6:7',
      phrases: [
        { arabic: 'وَلَوْ نَزَّلْنَا عَلَيْكَ كِتَابًا فِي قِرْطَاسٍ', english: 'Had We sent down to you ˹O Prophet˺ a revelation in writing' },
        { arabic: 'فَلَمَسُوهُ بِأَيْدِيهِمْ لَقَالَ', english: 'and they were to touch it with their own hands,' },
        { arabic: 'الَّذِينَ كَفَرُوا', english: 'the disbelievers would still have said,' },
        { arabic: 'إِنْ هَذَا إِلَّا سِحْرٌ مُبِينٌ', english: '“This is nothing but pure magic!”' },
      ],
    },
    {
      ref: '6:10',
      phrases: [
        { arabic: 'وَلَقَدِ اسْتُهْزِئَ بِرُسُلٍ مِّن قَبْلِكَ فَحَاقَ', english: '˹Other˺ messengers had already been ridiculed before you ˹O Prophet˺,' },
        { arabic: 'بِالَّذِينَ سَخِرُوا مِنْهُم', english: 'but those who mocked them were overtaken' },
        { arabic: 'مَا كَانُوا بِهِ يَسْتَهْزِءُونَ', english: 'by what they used to ridicule.' },
      ],
    },
    {
      ref: '6:14',
      phrases: [
        { arabic: 'قُلْ أَغَيْرَ اللَّهِ أَتَّخِذُ', english: 'Say, ˹O Prophet,˺ “Will I take any guardian' },
        { arabic: 'وَلِيًّا فَاطِرِ السَّمَاوَاتِ وَالْأَرْضِ', english: 'other than Allah, the Originator of the heavens and the earth, Who provides for all' },
        { arabic: 'وَهُوَ يُطْعِمُ وَلَا يُطْعَمُ', english: 'and is not in need of provision?”' },
        { arabic: 'قُلْ إِنِّي أُمِرْتُ أَنْ أَكُونَ أَوَّلَ مَنْ أَسْلَمَ', english: 'Say, “I have been commanded to be the first to submit' },
        { arabic: 'وَلَا تَكُونَنَّ مِنَ الْمُشْرِكِينَ', english: 'and not be one of the polytheists.”' },
      ],
    },
  ];

  for (const fixture of fixtures) {
    const verse = index.byRef.get(fixture.ref)!;
    const reconstructed = fixture.phrases.map((phrase) => phrase.english).join(' ');
    assert.equal(
      reconstructed.replace(/\s+/g, ' ').trim(),
      verse.english.replace(/\s+/g, ' ').trim(),
      `${fixture.ref} test phrases must be an exact, ordered partition of the canonical translation`,
    );
    const result = validateVersePhraseList(fixture.phrases, verse.english);
    assert.equal(result.ok, false, `${fixture.ref} incorrect phrase mapping must be rejected; received: ${result.reason || 'no reason'}`);
  }
});

test('production alignment locally merges unsafe Al-Anam phrase boundaries and preserves unaffected captions', async () => {
  const index = await indexPromise;
  const wrongParts: Record<string, string[]> = {
    '6:4': [
      'Whenever a sign comes',
      'to them from their Lord,',
      'they turn away from it.',
    ],
    '6:5': [
      'They have indeed rejected the truth',
      'when it came to them,',
      'so they will soon face the consequences of their ridicule.',
    ],
    '6:6': [
      'Have they not seen how many ˹disbelieving˺ peoples We destroyed before them?',
      'We had made them more established in the land',
      'than you.',
      'We sent down abundant rain for them',
      'and made rivers flow at their feet.',
      'Then We destroyed them for their sins and replaced them with other peoples.',
    ],
    '6:7': [
      'Had We sent down to you ˹O Prophet˺ a revelation in writing',
      'and they were to touch it with their own hands,',
      'the disbelievers would still have said,',
      '“This is nothing but pure magic!”',
    ],
    '6:10': [
      '˹Other˺ messengers had already been ridiculed before you ˹O Prophet˺,',
      'but those who mocked them were overtaken',
      'by what they used to ridicule.',
    ],
    '6:14': [
      'Say, ˹O Prophet,˺ “Will I take any guardian',
      'other than Allah, the Originator of the heavens and the earth, Who provides for all',
      'and is not in need of provision?”',
      'Say, “I have been commanded',
      'to be the first to submit',
      'and not be one of the polytheists.”',
    ],
  };
  const refs = Object.keys(wrongParts);
  const sourceSegments = refs.map((ref, i) => {
    const verse = index.byRef.get(ref)!;
    return makeWholeSegment(verse.surah, verse.ayah, i * 5, i * 5 + 4.8, verse);
  });
  const toRanges = (full: string, parts: string[]) => {
    const sourceWords = Array.from(full.matchAll(/\S+/g)).map((match) => match[0]);
    let cursor = 0;
    return parts.map((part) => {
      const partWords = Array.from(part.matchAll(/\S+/g)).map((match) => match[0]);
      let start = -1;
      for (let candidate = cursor; candidate <= sourceWords.length - partWords.length; candidate++) {
        if (partWords.every((word, offset) => word === sourceWords[candidate + offset])) {
          start = candidate;
          break;
        }
      }
      assert.notEqual(start, -1, `Regression fixture must be an exact canonical English partition: ${part}`);
      const end = start + partWords.length - 1;
      cursor = end + 1;
      return { startToken: start, endToken: end, confidence: 0.99 };
    });
  };

  const result = await segmentAyahsIntoPhrases(sourceSegments, index, {
    translationAligner: async (requests) => requests.map((request) => {
      const ref = `${request.surah}:${request.ayah}`;
      assert.equal(request.phrases.length, wrongParts[ref].length, `${ref} fixture must cover the generated Arabic phrase boundaries`);
      return { id: request.id, ranges: toRanges(request.canonicalEnglish, wrongParts[ref]) };
    }),
  });

  const expectedCaptionCounts: Record<string, number> = {
    '6:4': 2,
    '6:5': 1,
    '6:6': 4,
    '6:7': 3,
    '6:10': 2,
    '6:14': 4,
  };
  for (const ref of refs) {
    const verse = index.byRef.get(ref)!;
    const phrases = result.filter((phrase) => `${phrase.surah}:${phrase.ayah}` === ref);
    assert.equal(phrases.length, expectedCaptionCounts[ref], `${ref} must merge only unsafe boundaries while preserving independently valid captions`);
    const validation = validateVersePhraseList(phrases.map((phrase) => ({ arabic: phrase.arabic, english: phrase.english })), verse.english);
    assert.equal(validation.ok, true, `${ref} repaired output must pass semantic validation: ${validation.reason || ''}`);
    assert.equal(phrases.map((phrase) => phrase.english).join(' '), verse.english, `${ref} repaired English must reconstruct the exact canonical translation`);
    const actualArabic = phrases.flatMap((phrase) => getDisplayArabicWords(phrase.arabic)).map(normalizeTestArabic);
    const expectedArabic = getDisplayArabicWords(verse.arabic).map(normalizeTestArabic);
    assert.deepEqual(actualArabic, expectedArabic, `${ref} repaired Arabic must reconstruct the canonical Ayah in order`);
  }

  const ayah64 = result.filter((phrase) => phrase.surah === 6 && phrase.ayah === 4);
  assert.match(ayah64[0].arabic, /تَأۡتِيهِم/);
  assert.match(ayah64[0].english, /comes to them/);
  const ayah66 = result.filter((phrase) => phrase.surah === 6 && phrase.ayah === 6);
  assert.match(ayah66[1].arabic, /مَّكَّنَّـٰهُم.*لَّكُمۡ/);
  assert.match(ayah66[1].english, /more established in the land than you/);
  const ayah67 = result.filter((phrase) => phrase.surah === 6 && phrase.ayah === 7);
  assert.match(normalizeTestArabic(ayah67[1].arabic), /لقال.*ٱلذين.*كفروا/);
  assert.match(ayah67[1].english, /would still have said/);
  const ayah610 = result.filter((phrase) => phrase.surah === 6 && phrase.ayah === 10);
  assert.match(ayah610[0].arabic, /فَحَاقَ.*سَخِرُوا/);
  assert.match(ayah610[0].english, /were overtaken/);
  const ayah614 = result.filter((phrase) => phrase.surah === 6 && phrase.ayah === 14);
  assert.match(ayah614[0].arabic, /وَلِيّٗا.*فَاطِرِ.*يُطۡعِمُ/);
  assert.match(ayah614[0].english, /guardian.*Originator.*provides for all/);
});

test('accepts semantically complete phrase pairings for Al-Anam 6:4-6:7, 6:10, and 6:14', async () => {
  const index = await indexPromise;
  const fixtures: Array<{ ref: string; phrases: Array<{ arabic: string; english: string }> }> = [
    {
      ref: '6:4',
      phrases: [
        { arabic: 'وَمَا تَأْتِيهِم مِّنْ آيَةٍ', english: 'Whenever a sign comes to them' },
        { arabic: 'مِّنْ آيَاتِ رَبِّهِمْ', english: 'from their Lord,' },
        { arabic: 'إِلَّا كَانُوا عَنْهَا مُعْرِضِينَ', english: 'they turn away from it.' },
      ],
    },
    {
      ref: '6:5',
      phrases: [
        { arabic: 'فَقَدۡ كَذَّبُواْ بِٱلۡحَقِّ لَمَّا جَآءَهُمۡ', english: 'They have indeed rejected the truth when it came to them,' },
        { arabic: 'فَسَوۡفَ يَأۡتِيهِمۡ أَنۢبَـٰٓؤُاْ مَا كَانُواْ بِهِۦ يَسۡتَهۡزِءُونَ', english: 'so they will soon face the consequences of their ridicule.' },
      ],
    },
    {
      ref: '6:6',
      phrases: [
        { arabic: 'أَلَمْ يَرَوْا كَمْ أَهْلَكْنَا مِنْ قَبْلِهِمْ مِنْ قَرْنٍ', english: 'Have they not seen how many ˹disbelieving˺ peoples We destroyed before them?' },
        { arabic: 'مَكَّنَّاهُمْ فِي الْأَرْضِ مَا لَمْ نُمَكِّنْ لَكُمْ', english: 'We had made them more established in the land than you.' },
        { arabic: 'وَأَرْسَلْنَا السَّمَاءَ عَلَيْهِم مِدْرَارًا وَجَعَلْنَا الْأَنْهَارَ تَجْرِي مِنْ تَحْتِهِمْ', english: 'We sent down abundant rain for them and made rivers flow at their feet.' },
        { arabic: 'فَأَهْلَكْنَاهُم بِذُنُوبِهِمْ وَأَنْشَأْنَا مِنْ بَعْدِهِمْ قَرْنًا آخَرِينَ', english: 'Then We destroyed them for their sins and replaced them with other peoples.' },
      ],
    },
    {
      ref: '6:7',
      phrases: [
        { arabic: 'وَلَوْ نَزَّلْنَا عَلَيْكَ كِتَابًا فِي قِرْطَاسٍ فَلَمَسُوهُ بِأَيْدِيهِمْ', english: 'Had We sent down to you ˹O Prophet˺ a revelation in writing and they were to touch it with their own hands,' },
        { arabic: 'لَقَالَ الَّذِينَ كَفَرُوا إِنْ هَذَا إِلَّا سِحْرٌ مُبِينٌ', english: 'the disbelievers would still have said, “This is nothing but pure magic!”' },
      ],
    },
    {
      ref: '6:10',
      phrases: [
        { arabic: 'وَلَقَدِ اسْتُهْزِئَ بِرُسُلٍ مِّن قَبْلِكَ', english: '˹Other˺ messengers had already been ridiculed before you ˹O Prophet˺,' },
        { arabic: 'فَحَاقَ بِالَّذِينَ سَخِرُوا مِنْهُم مَّا كَانُوا بِهِ يَسْتَهْزِءُونَ', english: 'but those who mocked them were overtaken by what they used to ridicule.' },
      ],
    },
    {
      ref: '6:14',
      phrases: [
        { arabic: 'قُلْ أَغَيْرَ اللَّهِ أَتَّخِذُ وَلِيًّا فَاطِرِ السَّمَاوَاتِ وَالْأَرْضِ وَهُوَ يُطْعِمُ وَلَا يُطْعَمُ', english: 'Say, ˹O Prophet,˺ “Will I take any guardian other than Allah, the Originator of the heavens and the earth, Who provides for all and is not in need of provision?”' },
        { arabic: 'قُلْ إِنِّي أُمِرْتُ أَنْ أَكُونَ أَوَّلَ مَنْ أَسْلَمَ وَلَا تَكُونَنَّ مِنَ الْمُشْرِكِينَ', english: 'Say, “I have been commanded to be the first to submit and not be one of the polytheists.”' },
      ],
    },
  ];

  for (const fixture of fixtures) {
    const verse = index.byRef.get(fixture.ref)!;
    const reconstructed = fixture.phrases.map((phrase) => phrase.english).join(' ');
    assert.equal(
      reconstructed.replace(/\s+/g, ' ').trim(),
      verse.english.replace(/\s+/g, ' ').trim(),
      `${fixture.ref} positive fixture must preserve the canonical translation exactly`,
    );
    const result = validateVersePhraseList(fixture.phrases, verse.english);
    assert.equal(result.ok, true, `${fixture.ref} correct meaning units must be accepted; received: ${result.reason || 'no reason'}`);
  }
});

test('accepts intact meaning units in Al-Anam 6:9 rather than rejecting safe phrase-by-phrase captions', async () => {
  const index = await indexPromise;
  const verse = index.byRef.get('6:9')!;
  const result = validateVersePhraseList([
    {
      arabic: 'وَلَوْ جَعَلْنَاهُ مَلَكًا لَجَعَلْنَاهُ رَجُلًا',
      english: 'And if We had sent an angel, We would have certainly made it ˹assume the form of˺ a man—',
    },
    {
      arabic: 'وَلَلَبَسْنَا عَلَيْهِم مَّا يَلْبِسُونَ',
      english: 'leaving them more confused than they already are.',
    },
  ], verse.english);
  assert.equal(result.ok, true, result.reason);
});

function normalizeTestArabic(value: string): string {
  return value.normalize('NFKC').replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u08D3-\u08FF]/g, '').replace(/[ـ]/g, '');
}

test('canonical English token slicing rejects gaps, overlaps, edits, and low-confidence boundaries', () => {
  const source = 'Allah! There is no god ˹worthy of worship˺ except Him.';
  assert.deepEqual(sliceCanonicalEnglishByTokenRanges(source, [
    { startToken: 0, endToken: 7, confidence: 0.95 },
    { startToken: 8, endToken: 9, confidence: 0.96 },
  ]), ['Allah! There is no god ˹worthy of worship˺', 'except Him.']);
  assert.throws(() => sliceCanonicalEnglishByTokenRanges(source, [
    { startToken: 0, endToken: 4, confidence: 0.95 },
    { startToken: 6, endToken: 9, confidence: 0.95 },
  ]), /contiguous/);
  assert.throws(() => sliceCanonicalEnglishByTokenRanges(source, [
    { startToken: 0, endToken: 4, confidence: 0.5 },
    { startToken: 5, endToken: 9, confidence: 0.95 },
  ]), /confidence/);
});

function partitionToTokenRanges(fullEnglish: string, parts: string[]) {
  const sourceWords = Array.from(fullEnglish.matchAll(/\S+/g)).map((match) => match[0]);
  let cursor = 0;
  return parts.map((part) => {
    const partWords = Array.from(part.matchAll(/\S+/g)).map((match) => match[0]);
    let start = -1;
    for (let candidate = cursor; candidate <= sourceWords.length - partWords.length; candidate++) {
      if (partWords.every((word, offset) => word === sourceWords[candidate + offset])) {
        start = candidate;
        break;
      }
    }
    assert.notEqual(start, -1, `Fixture phrase is not an exact canonical slice: ${part}`);
    const end = start + partWords.length - 1;
    cursor = end + 1;
    return { startToken: start, endToken: end, confidence: 0.98 };
  });
}

test('rejects Surah Qaf 50:7 verb-complement split, dangling conjunctions, and 50:6 spatial-modifier splits', async () => {
  const index = await indexPromise;
  const verse507 = index.byRef.get('50:7')!;
  const bad507 = [
    { arabic: 'وَٱلۡأَرۡضَ مَدَدۡنَٰهَا وَأَلۡقَيۡنَا', english: 'As for the earth, We spread it out and' },
    { arabic: 'فِيهَا رَوَٰسِيَ', english: 'placed upon it firm mountains,' },
    { arabic: 'وَأَنۢبَتۡنَا فِيهَا', english: 'and produced in it' },
    { arabic: 'مِن كُلِّ زَوۡجِۭ بَهِيجٖ', english: 'every type of pleasant plant—' },
  ];
  const resBad507 = validateVersePhraseList(bad507, verse507.english);
  assert.equal(resBad507.ok, false, '50:7 must reject separating وَأَلۡقَيۡنَا from فِيهَا رَوَٰسِيَ and dangling "and"');

  const shiftedArabicOnly507 = [
    { arabic: 'وَٱلۡأَرۡضَ مَدَدۡنَٰهَا وَأَلۡقَيۡنَا', english: 'As for the earth, We spread it out' },
    { arabic: 'فِيهَا رَوَٰسِيَ', english: 'and placed upon it firm mountains,' },
    { arabic: 'وَأَنۢبَتۡنَا فِيهَا', english: 'and produced in it' },
    { arabic: 'مِن كُلِّ زَوۡجِۭ بَهِيجٖ', english: 'every type of pleasant plant—' },
  ];
  const resShifted = validateVersePhraseList(shiftedArabicOnly507, verse507.english);
  assert.equal(resShifted.ok, false, '50:7 must reject splitting uncomplemented verb وَأَلۡقَيۡنَا from prepositional complement فِيهَا');

  const good507 = [
    { arabic: 'وَٱلۡأَرۡضَ مَدَدۡنَٰهَا', english: 'As for the earth, We spread it out' },
    { arabic: 'وَأَلۡقَيۡنَا فِيهَا رَوَٰسِيَ', english: 'and placed upon it firm mountains,' },
    { arabic: 'وَأَنۢبَتۡنَا فِيهَا', english: 'and produced in it' },
    { arabic: 'مِن كُلِّ زَوۡجِۭ بَهِيجٖ', english: 'every type of pleasant plant—' },
  ];
  const resGood507 = validateVersePhraseList(good507, verse507.english);
  assert.equal(resGood507.ok, true, `Corrected 50:7 phrases must validate: ${resGood507.reason || ''}`);

  const verse506 = index.byRef.get('50:6')!;
  const bad506Spatial = [
    { arabic: 'أَفَلَمۡ يَنظُرُوٓاْ إِلَى ٱلسَّمَآءِ', english: 'Have they not then looked at the sky' },
    { arabic: 'فَوۡقَهُمۡ كَيۡفَ بَنَيۡنَٰهَا وَزَيَّنَّـٰهَا', english: 'above them: how We built it and adorned it ˹with stars˺,' },
    { arabic: 'وَمَا لَهَا مِن فُرُوجٖ', english: 'leaving it flawless?' },
  ];
  const resBad506 = validateVersePhraseList(bad506Spatial, verse506.english);
  assert.equal(resBad506.ok, false, '50:6 must reject splitting spatial modifier فَوۡقَهُمۡ from ٱلسَّمَآءِ');
});

test('production pipeline repairs 50:2 and 50:6 without bloated merges, aligns 50:7, recovers 50:9, and splits 50:10 on >= 5.0s segments', async () => {
  const index = await indexPromise;
  const segments: QuranAyahSegment[] = [];
  for (let ayah = 1; ayah <= 15; ayah++) {
    const verse = index.byRef.get(`50:${ayah}`)!;
    const start = (ayah - 1) * 8;
    const end = start + 8;
    segments.push(makeWholeSegment(50, ayah, start, end, verse));
  }

  const shiftedOrExactParts: Record<string, string[]> = {
    // 50:2: AI shifts "that" backward or includes "among themselves" boundary defect -> local repartition keeps 3 crisp captions.
    '50:2': [
      '˹All will be resurrected,˺ yet the deniers are astonished that a warner has come to them',
      'from among themselves ˹warning of resurrection˺.',
      'So the disbelievers say, “This is an astonishing thing!',
    ],
    // 50:6: AI puts "above them:" onto caption 1 ("how We built...") -> local repartition restores "above them:" to caption 0.
    '50:6': [
      'Have they not then looked at the sky',
      'above them: how We built it and adorned it ˹with stars˺,',
      'leaving it flawless?',
    ],
    // 50:7: Exact progressive 4-caption split.
    '50:7': [
      'As for the earth, We spread it out',
      'and placed upon it firm mountains,',
      'and produced in it',
      'every type of pleasant plant—',
    ],
    // 50:10: Clean timing-gated progressive split at 8.0s.
    '50:10': [
      'and towering palm trees',
      '˹loaded˺ with clustered fruit,',
    ],
  };

  const result = await segmentAyahsIntoPhrases(segments, index, {
    translationAligner: async (requests) => requests.map((request) => {
      const ref = `${request.surah}:${request.ayah}`;
      if (ref === '50:9') {
        // Simulate low-confidence AI alignment for 50:9 -> must recover 3 verified captions locally instead of collapsing to 1 whole Ayah!
        return {
          id: request.id,
          ranges: request.phrases.map((_, idx) => ({ startToken: idx, endToken: idx, confidence: 0.65 })),
        };
      }
      if (shiftedOrExactParts[ref]) {
        assert.equal(request.phrases.length, shiftedOrExactParts[ref].length, `${ref} Arabic chunk count mismatch`);
        return {
          id: request.id,
          ranges: partitionToTokenRanges(request.canonicalEnglish, shiftedOrExactParts[ref]),
        };
      }
      // Deterministic verified phrases for remaining verses in 50:1-15
      const verse = index.byRef.get(ref)!;
      const local = splitAyahOccurrenceDeterministic(makeWholeSegment(request.surah, request.ayah, 0, 8, verse), verse, undefined, false);
      assert.equal(request.phrases.length, local.length, `${ref} chunk count mismatch`);
      return {
        id: request.id,
        ranges: partitionToTokenRanges(request.canonicalEnglish, local.map((p) => p.english)),
      };
    }),
  });

  const byRef = new Map<string, QuranAyahSegment[]>();
  for (const phrase of result) {
    const ref = `${phrase.surah}:${phrase.ayah}`;
    byRef.set(ref, [...(byRef.get(ref) || []), phrase]);
  }

  // 50:2 repaired cleanly to 3 short captions instead of collapsing 0+1 into an oversized caption
  const q502 = byRef.get('50:2')!;
  assert.equal(q502.length, 3, '50:2 must retain 3 progressive captions after local boundary repartition');
  assert.match(q502[0].english, /astonished$/);
  assert.match(q502[1].english, /^that a warner has come to them from among themselves/);

  // 50:6 repaired cleanly to 3 crisp captions with "above them:" attached to sky
  const q506 = byRef.get('50:6')!;
  assert.equal(q506.length, 3, '50:6 must retain 3 progressive captions after local boundary repartition');
  assert.match(q506[0].arabic, /فَوۡقَهُمۡ$/);
  assert.match(q506[0].english, /sky above them:$/);
  assert.match(q506[1].english, /^how We built it/);

  // 50:7 exact 4 captions preserving progressive fragments
  const q507 = byRef.get('50:7')!;
  assert.deepEqual(q507.map((p) => p.english), [
    'As for the earth, We spread it out',
    'and placed upon it firm mountains,',
    'and produced in it',
    'every type of pleasant plant—',
  ]);
  assert.equal(q507[1].arabic, 'وَأَلۡقَيۡنَا فِيهَا رَوَٰسِيَ');
  assert.equal(q507[2].arabic, 'وَأَنۢبَتۡنَا فِيهَا');

  // 50:9 recovered locally into 3 progressive captions (never collapsed to whole Ayah!)
  const q509 = byRef.get('50:9')!;
  assert.deepEqual(q509.map((p) => p.english), [
    'And We send down blessed rain from the sky,',
    'bringing forth gardens',
    'and grains for harvest,',
  ]);

  // 50:10 split cleanly at 8.0s, and stays 1 caption on short (< 5.0s) segments
  const q5010 = byRef.get('50:10')!;
  assert.deepEqual(q5010.map((p) => p.english), [
    'and towering palm trees',
    '˹loaded˺ with clustered fruit,',
  ]);
  const v5010 = index.byRef.get('50:10')!;
  const short5010 = splitAyahOccurrenceDeterministic(makeWholeSegment(50, 10, 0, 3.4, v5010), v5010, undefined, false);
  assert.equal(short5010.length, 1, '50:10 under 5.0s stays 1 readable caption');

  // Progressive dependent fragments preserved (not over-merged into full standalone sentences)
  assert.equal(byRef.get('50:3')!.length, 2);
  assert.equal(byRef.get('50:8')!.length, 2);
  assert.equal(byRef.get('50:11')!.length, 3);
  assert.equal(byRef.get('50:12')!.length, 2);
  assert.equal(byRef.get('50:14')!.length, 2);
  assert.equal(byRef.get('50:15')!.length, 3);

  // Every single Ayah 50:1-15 passes strict validation & Arabic/English canonical reconstruction
  for (let ayah = 1; ayah <= 15; ayah++) {
    const ref = `50:${ayah}`;
    const verse = index.byRef.get(ref)!;
    const phrases = byRef.get(ref)!;
    assert.equal(validateVersePhraseList(phrases.map((p) => ({ arabic: p.arabic, english: p.english })), verse.english).ok, true, `${ref} must pass validation`);
    assert.deepEqual(
      phrases.flatMap((p) => getDisplayArabicWords(p.arabic)).map(normalizeTestArabic),
      getDisplayArabicWords(verse.arabic).map(normalizeTestArabic),
      `${ref} Arabic must reconstruct canonical words`,
    );
  }
});

test('generalizes morphological and spatial alignment across unseen non-Qaf Surahs (15:19, 31:10, 67:19)', async () => {
  const index = await indexPromise;
  for (const ref of ['15:19', '31:10', '67:19']) {
    const verse = index.byRef.get(ref)!;
    const [surah, ayah] = ref.split(':').map(Number);
    const recovered = await segmentAyahsIntoPhrases(
      [makeWholeSegment(surah, ayah, 0, 10, verse)],
      index,
      {
        // Trigger low-confidence recovery path in production function
        translationAligner: async (requests) => requests.map((r) => ({
          id: r.id,
          ranges: r.phrases.map((_, idx) => ({ startToken: idx, endToken: idx, confidence: 0.5 })),
        })),
      },
    );
    assert.ok(recovered.length >= 3, `${ref} must recover multi-phrase progressive captions locally`);
    assert.equal(
      validateVersePhraseList(recovered.map((p) => ({ arabic: p.arabic, english: p.english })), verse.english).ok,
      true,
      `${ref} recovered phrases must validate`,
    );
    assert.deepEqual(
      recovered.flatMap((p) => getDisplayArabicWords(p.arabic)).map(normalizeTestArabic),
      getDisplayArabicWords(verse.arabic).map(normalizeTestArabic),
      `${ref} recovered Arabic must match canonical words`,
    );
  }

  // Verify shifted boundaries in non-Qaf Surahs are rejected by the validator too
  const v1519 = index.byRef.get('15:19')!;
  assert.equal(
    validateVersePhraseList([
      { arabic: 'وَٱلۡأَرۡضَ مَدَدۡنَٰهَا وَأَلۡقَيۡنَا', english: 'As for the earth, We spread it out and' },
      { arabic: 'فِيهَا رَوَٰسِيَ', english: 'placed upon it firm mountains,' },
      { arabic: 'وَأَنۢبَتۡنَا فِيهَا مِن كُلِّ شَيۡءٖ مَّوۡزُونٖ', english: 'and caused everything to grow there in perfect balance.' },
    ], v1519.english).ok,
    false,
    '15:19 must reject verb-complement and dangling-conjunction split identically to 50:7',
  );

  const v6719 = index.byRef.get('67:19')!;
  assert.equal(
    validateVersePhraseList([
      { arabic: 'أَوَلَمۡ يَرَوۡاْ إِلَى ٱلطَّيۡرِ', english: 'Have they not seen the birds' },
      { arabic: 'فَوۡقَهُمۡ صَـٰٓفَّـٰتٖ وَيَقۡبِضۡنَۚ', english: 'above them, spreading and folding their wings?' },
      { arabic: 'مَا يُمۡسِكُهُنَّ إِلَّا ٱلرَّحۡمَٰنُۚ', english: 'None holds them up except the Most Compassionate.' },
      { arabic: 'إِنَّهُۥ بِكُلِّ شَيۡءِۭ بَصِيرٌ', english: 'Indeed, He is All-Seeing of everything.' },
    ], v6719.english).ok,
    false,
    '67:19 must reject splitting spatial modifier فَوۡقَهُمۡ from ٱلطَّيۡرِ',
  );
});
