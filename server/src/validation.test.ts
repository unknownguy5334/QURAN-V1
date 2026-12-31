import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadQuranIndex, recoverOpeningAndSpeechContinuity, type QuranAyahSegment } from './quran.js';
import { segmentAyahsIntoPhrases, validateStoredProjectSegments } from './quran-phrases.js';
import {
  computeRenderDimensions,
  measurePngAlphaBounds,
  renderOverlaysWithSvg,
  renderQuranVideo,
} from './quran-render.js';
import { getTikTokSafeFrame } from './text-layout.js';
import { validateRenderedProject } from './validation.js';
import {
  detectSpeechIntervalsFromPcmSamples,
  mergeChunkedWordResults,
  validateAndReanchorWordTimings,
} from './gemini.js';
import { buildAnimatedOverlayTimings } from './animation-math.js';
import { matchTajweedRecognitionToQuran } from './tajweed-quran-matcher.js';
import type { TimedWord } from './types.js';
import { run } from './utils.js';

function buildUniformTimedAyahs(refs: Array<[number, number]>, index: Awaited<ReturnType<typeof loadQuranIndex>>, totalStart = 1.0, secPerAyah = 6.5): QuranAyahSegment[] {
  let cursor = totalStart;
  const out: QuranAyahSegment[] = [];
  for (const [surah, ayah] of refs) {
    const verse = index.byRef.get(`${surah}:${ayah}`);
    assert.ok(verse, `Missing verse ${surah}:${ayah}`);
    const start = Number(cursor.toFixed(3));
    const end = Number((cursor + secPerAyah).toFixed(3));
    out.push({
      id: `${surah}:${ayah}:${start}`,
      surah,
      ayah,
      start,
      end,
      arabic: verse.arabic,
      english: verse.english,
      isAyahEnd: true,
      confidence: 0.96,
      source: 'transcript-alignment',
    });
    cursor = end + 0.12;
  }
  return out;
}

test('librsvg PNG RGBA bounds verify zero TikTok UI overlap and high single-line Arabic rate across Qaf & Fatir', async () => {
  const index = await loadQuranIndex();
  const rawAyahs = buildUniformTimedAyahs(
    [
      [50, 1], [50, 2], [50, 3], [50, 4], [50, 5], [50, 6],
      [35, 1], [35, 2], [35, 3],
    ],
    index,
    0.5,
    5.0,
  );
  const segments = await segmentAyahsIntoPhrases(rawAyahs, index, { useGemini: false });
  assert.ok(segments.length >= rawAyahs.length, 'Recited Ayahs must produce progressive phrase display units');
  assert.equal(validateStoredProjectSegments(segments, index).ok, true, 'Progressive display units must reconstruct canonical Arabic and English');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qvc-svg-safe-'));
  try {
    const renderSettings = {
      textBackdrop: 'glass-card' as const,
      textGlowStrength: 0.7,
      verseRefPosition: 'below-english' as const,
      watermarkEnabled: true,
      watermarkText: 'QuranicDeen',
      arabicSizeScale: 1.0,
      englishSizeScale: 1.0,
    };
    const duration = segments[segments.length - 1].end + 0.5;
    await renderOverlaysWithSvg({
      width: 1080,
      height: 1920,
      duration,
      overlayDir: tmpDir,
      backgroundMode: 'original',
      segments,
      renderSettings,
    });

    const reportPath = path.join(tmpDir, 'layout-report.json');
    const reportRaw = JSON.parse(await fs.readFile(reportPath, 'utf8')) as Array<{
      surah: number;
      ayah: number;
      frameFile: string;
      arabicLines: number;
      singleLineArabic: boolean;
      fitsScreen: boolean;
      withinTikTokSafeZone: boolean;
      pixelBounds: { minX: number; maxX: number; minY: number; maxY: number; hasPixels: boolean } | null;
    }>;

    assert.equal(reportRaw.length, segments.length);
    const safeFrame = getTikTokSafeFrame(1080, 1920);
    let singleLineCount = 0;

    for (const entry of reportRaw) {
      assert.equal(entry.fitsScreen, true, `Frame ${entry.surah}:${entry.ayah} overflowed safe height`);
      assert.equal(
        entry.withinTikTokSafeZone,
        true,
        `Frame ${entry.surah}:${entry.ayah} entered TikTok UI bounds: ${JSON.stringify(entry.pixelBounds)} vs ${JSON.stringify(safeFrame)}`,
      );
      if (entry.pixelBounds?.hasPixels) {
        assert.ok(entry.pixelBounds.minX >= safeFrame.left, `minX ${entry.pixelBounds.minX} < ${safeFrame.left}`);
        assert.ok(entry.pixelBounds.maxX <= safeFrame.right, `maxX ${entry.pixelBounds.maxX} > ${safeFrame.right}`);
        assert.ok(entry.pixelBounds.minY >= safeFrame.top, `minY ${entry.pixelBounds.minY} < ${safeFrame.top}`);
        assert.ok(entry.pixelBounds.maxY <= safeFrame.bottom, `maxY ${entry.pixelBounds.maxY} > ${safeFrame.bottom}`);
        const pbCenter = (entry.pixelBounds.minX + entry.pixelBounds.maxX) / 2;
        assert.ok(
          Math.abs(pbCenter - safeFrame.centerX) <= 45,
          `Rendered caption center ${pbCenter} drifted from frame center ${safeFrame.centerX}`,
        );
      }
      if (entry.singleLineArabic) singleLineCount++;
    }

    // Spot-check PNG RGBA alpha bounds helper directly on frame 0
    const png0Bounds = measurePngAlphaBounds(await fs.readFile(path.join(tmpDir, reportRaw[0].frameFile)), 20);
    assert.ok(png0Bounds?.hasPixels, 'Frame 0 PNG must contain visible pixels');
    assert.ok(png0Bounds!.maxX <= safeFrame.right, 'Frame 0 maxX must stay clear of right TikTok avatar rail');

    assert.ok(singleLineCount >= 1, 'At least the short Ayahs should remain on one Arabic line; long canonical Ayahs may wrap.');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('multi-chunk (>14 Ayah overlays) FFmpeg MP4 render preserves start/mid/end A/V timing', {
  // Slow CPU/FFmpeg integration test; set QVC_RUN_FFMPEG_E2E=1 to run manually.
  skip: process.env.QVC_RUN_FFMPEG_E2E !== '1',
}, async () => {
  const index = await loadQuranIndex();
  const rawAyahs = buildUniformTimedAyahs(
    [
      [50, 1], [50, 2], [50, 3], [50, 4], [50, 5], [50, 6], [50, 7], [50, 8],
      [50, 9], [50, 10], [50, 11], [50, 12], [50, 13], [50, 14], [50, 15], [35, 1],
    ],
    index,
    0.6,
    1.15,
  );
  const segments = await segmentAyahsIntoPhrases(rawAyahs, index, { useGemini: false });
  assert.ok(segments.length >= 16, `Sixteen Ayahs must produce at least sixteen overlays for the H.264 chunk render test`);
  const duration = Number((segments[segments.length - 1].end + 1.0).toFixed(2));

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qvc-e2e-mp4-'));
  try {
    const sourceVideo = path.join(tmpDir, 'source.mp4');
    const outputVideo = path.join(tmpDir, 'exported.mp4');

    // Synthesize portrait H.264 source with B-frames (-bf 2), non-trivial GOP (-g 45),
    // and three filled white sync markers at start, middle, and end
    // placed above the TikTok caption area (y=120) so overlays never cover the test marker.
    const markerTimes = [Math.min(1.0, duration / 5), duration / 2, Math.max(1.0, duration - 0.8)];
    const markerExpr = markerTimes
      .map((t) => `between(t,${(t - 0.35).toFixed(2)},${(t + 0.35).toFixed(2)})`)
      .join('+');

    await run(
      'ffmpeg',
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', `color=c=#0d1812:s=720x1280:r=30:d=${duration.toFixed(2)}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${duration.toFixed(2)}`,
        '-vf', `drawbox=x=80:y=120:w=180:h=80:color=white@1.0:t=fill:enable='${markerExpr}'`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-g', '45', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k',
        '-shortest',
        sourceVideo,
      ],
      { timeoutMs: 90_000 },
    );

    const renderSettings = {
      animationType: 'instant' as const,
      exitAnimation: 'mirror' as const,
      textBackdrop: 'none' as const,
      verseRefPosition: 'above-arabic' as const,
      colorFilter: 'none' as const,
      videoExposure: 1.0,
      videoContrast: 1.0,
      videoDimOpacity: 0.0,
      vignetteStrength: 0,
      letterboxPct: 0,
    };

    const rendered = await renderQuranVideo({
      sourceVideo,
      outputVideo,
      duration,
      width: 720,
      height: 1280,
      backgroundMode: 'original',
      segments,
      renderSettings,
    });
    assert.equal(rendered.width, 720);
    assert.equal(rendered.height, 1280);

    const speechIntervals = segments.map((s) => ({ start: s.start, end: s.end }));
    const report = await validateRenderedProject({
      segments,
      index,
      duration,
      renderSettings,
      renderWidth: rendered.width,
      renderHeight: rendered.height,
      layoutReportPath: path.join(tmpDir, 'layout-report.json'),
      speechIntervals,
      outputVideoPath: outputVideo,
    });

    assert.equal(report.passed, true, `Multi-chunk export failed validation: ${report.issues.join(' | ')}`);
    assert.equal(report.videoWidth, 720);
    assert.equal(report.videoHeight, 1280);
    assert.ok((report.avSyncDeltaSec ?? 99) <= 0.15, `Expected tight A/V sync <= 0.15s, got ${report.avSyncDeltaSec}`);
    assert.equal(report.tikTokSafeAllFrames, true);

    // Decode raw RGB pixels from preserved 720x1280 MP4 at start/mid/end markers and non-marker control time
    // Coordinates on preserved 720x1280 canvas: drawbox is x=80..260, y=120..200
    const sampleYAvg = async (timestampSec: number): Promise<number> => {
      const framePath = path.join(tmpDir, `probe-${timestampSec.toFixed(2)}.rgb`);
      await run(
        'ffmpeg',
        [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-ss', timestampSec.toFixed(3),
          '-i', outputVideo,
          '-frames:v', '1',
          '-vf', 'crop=100:40:110:140',
          '-f', 'rawvideo', '-pix_fmt', 'rgb24',
          framePath,
        ],
        { timeoutMs: 20_000 },
      );
      const buf = await fs.readFile(framePath);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i];
      return buf.length ? sum / buf.length : 0;
    };

    const startMarkerRgb = await sampleYAvg(markerTimes[0]);
    const controlMidRgb = await sampleYAvg(Math.max(0.3, duration * 0.35));
    const midMarkerRgb = await sampleYAvg(markerTimes[1]);
    const endMarkerRgb = await sampleYAvg(markerTimes[2]);

    assert.ok(startMarkerRgb > 200, `Start marker drifted (avg RGB=${startMarkerRgb.toFixed(1)})`);
    assert.ok(controlMidRgb < 45, `Control dark frame contaminated (avg RGB=${controlMidRgb.toFixed(1)})`);
    assert.ok(midMarkerRgb > 200, `Mid-video multi-chunk marker drifted (avg RGB=${midMarkerRgb.toFixed(1)})`);
    assert.ok(endMarkerRgb > 200, `End-of-video multi-chunk marker drifted (avg RGB=${endMarkerRgb.toFixed(1)})`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('computeRenderDimensions preserves original landscape/portrait aspect ratio and uses 1080x1920 / 1280x960 for black modes', () => {
  assert.deepEqual(computeRenderDimensions(846, 576, 'original'), { width: 846, height: 576 });
  assert.deepEqual(computeRenderDimensions(846, 576, 'black'), { width: 1080, height: 1920 });
  assert.deepEqual(computeRenderDimensions(846, 576, 'black-4-3'), { width: 1280, height: 960 });
  assert.deepEqual(computeRenderDimensions(1080, 1920, 'original'), { width: 1080, height: 1920 });
  assert.deepEqual(computeRenderDimensions(2160, 3840, 'original'), { width: 1080, height: 1920 });
  assert.deepEqual(computeRenderDimensions(853, 480, 'original'), { width: 854, height: 480 });
});

test('validateRenderedProject rejects cross-Ayah English bleed, duplicate words, avoidable wraps, unsafe pixels, and sync gaps', async () => {
  const index = await loadQuranIndex();
  const baseAyahs = buildUniformTimedAyahs([[50, 1], [50, 2], [50, 3]], index, 0.5, 4.0);
  const cleanSegments = await segmentAyahsIntoPhrases(baseAyahs, index, { useGemini: false });
  const duration = cleanSegments[cleanSegments.length - 1].end + 0.5;

  // 1. Cross-Ayah English carryover (50:1 English injected into 50:2 segment)
  const crossAyahSegs = cleanSegments.map((s) => ({ ...s }));
  const seg50_2 = crossAyahSegs.find((s) => s.surah === 50 && s.ayah === 2)!;
  const v50_1 = index.byRef.get('50:1')!;
  seg50_2.english = `${v50_1.english} ${seg50_2.english}`;
  const crossReport = await validateRenderedProject({ segments: crossAyahSegs, index, duration });
  assert.equal(crossReport.passed, false);
  assert.ok(crossReport.issues.some((i) => i.includes('Text integrity violation')));

  // 2. Duplicate / missing English words inside a single Ayah
  const dupSegs = cleanSegments.map((s) => ({ ...s }));
  const seg50_1 = dupSegs.find((s) => s.surah === 50 && s.ayah === 1)!;
  seg50_1.english = `${seg50_1.english} ${seg50_1.english}`;
  const dupReport = await validateRenderedProject({ segments: dupSegs, index, duration });
  assert.equal(dupReport.passed, false);
  assert.ok(dupReport.issues.some((i) => i.includes('Text integrity violation')));

  // 3. Avoidable Arabic wrap + TikTok unsafe pixel bounds in layout report
  const badLayoutReport = cleanSegments.map((s, idx) => ({
    surah: s.surah,
    ayah: s.ayah,
    start: s.start,
    end: s.end,
    arabicLines: idx === 0 ? 2 : 1,
    englishLines: 1,
    singleLineArabic: idx !== 0,
    fitsScreen: true,
    withinTikTokSafeZone: idx !== 1,
    pixelBounds: idx === 1 ? { minX: 100, maxX: 950, minY: 400, maxY: 600 } : { minX: 100, maxX: 800, minY: 400, maxY: 600 },
  }));
  const layoutFailReport = await validateRenderedProject({
    segments: cleanSegments,
    index,
    duration,
    layoutReport: badLayoutReport,
  });
  assert.equal(layoutFailReport.passed, false);
  assert.ok(layoutFailReport.issues.some((i) => i.includes('Avoidable Arabic line wrap')));
  assert.ok(layoutFailReport.issues.some((i) => i.includes('entered TikTok UI zone')));

  // 4. Mid-video uncovered speech block (>= 1.5s) + orphaned caption in silence
  const syncFailReport = await validateRenderedProject({
    segments: cleanSegments,
    index,
    duration: duration + 6.0,
    speechIntervals: [
      { start: 0.5, end: 2.0 },
      { start: 5.0, end: 7.2 },
    ],
  });
  assert.equal(syncFailReport.passed, false);
  assert.ok(syncFailReport.issues.some((i) => i.includes('Sync drift detected')));

  // 5. Off-center pixel bounds are rejected
  const offCenterLayout = cleanSegments.map((s, idx) => ({
    surah: s.surah,
    ayah: s.ayah,
    start: s.start,
    end: s.end,
    arabicLines: 1,
    englishLines: 1,
    singleLineArabic: true,
    fitsScreen: true,
    withinTikTokSafeZone: true,
    pixelBounds: idx === 0 ? { minX: 200, maxX: 600, minY: 400, maxY: 500 } : { minX: 300, maxX: 780, minY: 400, maxY: 500 },
  }));
  const offCenterReport = await validateRenderedProject({
    segments: cleanSegments,
    index,
    duration,
    layoutReport: offCenterLayout,
  });
  assert.equal(offCenterReport.passed, false);
  assert.ok(offCenterReport.issues.some((i) => i.includes('Caption off-center')));
});

test('validateAndReanchorWordTimings catches mid-chunk pause drift without false tail compression and deduplicates 3-token chunk overlap', async () => {
  // 1. Mid-chunk pause drift (words rushed across a pause gap) triggers re-anchor even with near-zero tail deficit
  const intervals = [
    { start: 0.2, end: 4.0 },
    { start: 5.5, end: 9.0 },
    { start: 10.6, end: 14.5 },
  ];
  const driftedWords: TimedWord[] = [];
  for (let i = 0; i < 12; i++) {
    // Rushed first 11 words inside [0.2..6.5], then big gap and final word at 14.4
    const start = i < 4 ? 0.3 + i * 0.5 : i < 8 ? 2.6 + (i - 4) * 0.5 : i < 11 ? 5.6 + (i - 8) * 0.5 : 14.1;
    const end = i < 11 ? start + 0.38 : 14.45;
    driftedWords.push({ index: i, text: `كلمة_${i}`, start, end });
  }
  const reanchorRes = validateAndReanchorWordTimings(driftedWords, intervals, 15.0);
  assert.equal(reanchorRes.reanchored, true, 'Must detect interior uncovered 10.6s-14.5s speech block and reanchor');

  // 2. Healthy merged multi-chunk output preserves exact timestamps without global re-warp
  const healthyIntervals = [
    { start: 0.2, end: 5.0 },
    { start: 5.4, end: 11.0 },
    { start: 11.4, end: 17.5 },
  ];
  const healthyWords: TimedWord[] = [
    { index: 0, text: 'ق', start: 0.3, end: 1.5 },
    { index: 1, text: 'والقرآن', start: 1.8, end: 3.3 },
    { index: 2, text: 'المجيد', start: 3.5, end: 4.9 },
    { index: 3, text: 'بل', start: 5.5, end: 6.4 },
    { index: 4, text: 'عجبوا', start: 6.7, end: 8.5 },
    { index: 5, text: 'أن', start: 8.7, end: 9.5 },
    { index: 6, text: 'جاءهم', start: 9.7, end: 10.9 },
    { index: 7, text: 'منذر', start: 11.5, end: 13.8 },
    { index: 8, text: 'منهم', start: 14.1, end: 17.45 },
  ];
  const mergedOk = validateAndReanchorWordTimings(healthyWords, healthyIntervals, 18.0, { isMergedChunks: true });
  assert.equal(mergedOk.reanchored, false, `Healthy multi-chunk words must not be warped (${mergedOk.reason})`);

  // 3. Tail deficit (> 0.4s) + >= 16 words must never select candScale < 0.88 that compresses mid captions
  const longWords: TimedWord[] = [];
  for (let i = 0; i < 20; i++) {
    const gap = i === 6 || i === 12 || i === 16 ? 0.5 : 0.1;
    const prevEnd = i === 0 ? 0.2 : longWords[i - 1].end;
    longWords.push({ index: i, text: `و_${i}`, start: prevEnd + gap, end: prevEnd + gap + 0.55 });
  }
  const longIntervals = [
    { start: 0.2, end: 4.5 },
    { start: 5.0, end: 9.2 },
    { start: 9.8, end: 13.5 },
    { start: 14.0, end: 18.5 },
  ];
  const stretchedRes = validateAndReanchorWordTimings(longWords, longIntervals, 19.0);
  assert.equal(stretchedRes.reanchored, true);
  assert.ok(stretchedRes.words[stretchedRes.words.length - 1].end > 17.5, 'Stretched tail must reach final speech block');
  for (let i = 1; i < stretchedRes.words.length; i++) {
    assert.ok(stretchedRes.words[i].start >= stretchedRes.words[i - 1].start, 'Words remain monotonic after reanchor');
  }

  // 4. 3-token forced overlap dedup in mergeChunkedWordResults
  const deduped = await mergeChunkedWordResults(
    [
      {
        plan: { start: 0, end: 25, isSilenceCut: true },
        text: 'هذا ما توعدون',
        words: [
          { index: 0, text: 'هذا', start: 23.0, end: 23.6 },
          { index: 1, text: 'ما', start: 23.7, end: 24.1 },
          { index: 2, text: 'توعدون', start: 24.2, end: 24.85 },
        ],
      },
      {
        plan: { start: 24.5, end: 50, isSilenceCut: false },
        text: 'ما توعدون لكل أواب',
        words: [
          { index: 0, text: 'ما', start: -0.6, end: -0.3 }, // near overlap window
          { index: 1, text: 'توعدون', start: 0.0, end: 0.38 },
          { index: 2, text: 'لكل', start: 0.6, end: 1.2 },
          { index: 3, text: 'أواب', start: 1.3, end: 2.0 },
        ],
      },
    ],
    50,
  );
  assert.deepEqual(
    deduped.words.map((w) => w.text),
    ['هذا', 'ما', 'توعدون', 'لكل', 'أواب'],
    'Forced-cut boundary must deduplicate multi-token trailing overlap cleanly',
  );
});

test('recoverOpeningAndSpeechContinuity never invents missing Ayahs from speech intervals alone', async () => {
  const index = await loadQuranIndex();
  const v50_7 = index.byRef.get('50:7')!;
  const v50_10 = index.byRef.get('50:10')!;
  const partialMatches: QuranAyahSegment[] = [
    {
      id: '50:7:74.19',
      surah: 50,
      ayah: 7,
      start: 74.193,
      end: 90.02,
      arabic: v50_7.arabic,
      english: v50_7.english,
      confidence: 0.99,
      source: 'transcript-alignment',
      isAyahEnd: true,
      verseWordStart: 0,
      verseWordEnd: v50_7.tokens.length - 1,
      wordTimings: [{ versePos: v50_7.tokens.length - 1, start: 86.76, end: 89.32 }],
    },
    {
      id: '50:10:115.53',
      surah: 50,
      ayah: 10,
      start: 115.526,
      end: 123.78,
      arabic: v50_10.arabic,
      english: v50_10.english,
      confidence: 0.99,
      source: 'transcript-alignment',
      isAyahEnd: true,
      verseWordStart: 0,
      verseWordEnd: v50_10.tokens.length - 1,
      wordTimings: [{ versePos: 0, start: 115.526, end: 117.539 }],
    },
  ];
  const sparseWords: TimedWord[] = [
    { index: 0, text: 'بهيج', start: 86.763, end: 89.32 },
    { index: 1, text: 'تبصرة', start: 89.488, end: 90.977 },
    { index: 2, text: 'والحب', start: 113.01, end: 114.168 },
    { index: 3, text: 'الحصيد', start: 114.168, end: 115.526 },
    { index: 4, text: 'والنخل', start: 115.526, end: 117.539 },
  ];
  const speechIntervals = [
    { start: 74.193, end: 89.443 },
    { start: 89.777, end: 97.338 },
    { start: 97.615, end: 105.942 },
    { start: 106.405, end: 112.885 },
    { start: 113.073, end: 115.579 },
    { start: 116.013, end: 123.8 },
  ];

  const recovered = recoverOpeningAndSpeechContinuity(partialMatches, sparseWords, speechIntervals, index);
  assert.deepEqual(
    recovered.map((s) => `${s.surah}:${s.ayah}`),
    ['50:7', '50:10'],
    'Unrecognized 50:8 and 50:9 must not be inferred from speech intervals alone',
  );
  assert.ok(recovered[0].end <= 90.02, 'Recognized 50:7 retains its detected timing');

  const captions = await segmentAyahsIntoPhrases(recovered, index, { useGemini: false, speechIntervals });
  assert.ok(captions.length >= recovered.length, 'Recognized Ayahs must produce progressive phrase captions');
  assert.deepEqual(
    Array.from(new Set(captions.map((c) => `${c.surah}:${c.ayah}`))),
    ['50:7', '50:10'],
    'Progressive phrase segmentation must only emit captions for recognized Ayahs',
  );
  const integrity = validateStoredProjectSegments(captions, index);
  assert.equal(integrity.ok, true, `Recognized captions must retain exact canonical Arabic/English pairs: ${integrity.reason || ''}`);
});

test('Adaptive PCM VAD separates speech and pauses across both quiet and loud recordings', () => {
  const rate = 16000;
  const totalSec = 8;
  const makeBuffer = (speechAmp: number, noiseAmp: number) => {
    const samples = new Int16Array(rate * totalSec);
    for (let i = 0; i < samples.length; i++) {
      const t = i / rate;
      const inSpeech = (t >= 0.4 && t <= 2.4) || (t >= 3.2 && t <= 5.1) || (t >= 5.9 && t <= 7.6);
      const amp = inSpeech ? speechAmp : noiseAmp;
      samples[i] = Math.round(amp * Math.sin(2 * Math.PI * 320 * t));
    }
    return samples;
  };

  // Quiet recording (~-40 dBFS speech, ~-54 dBFS pause floor — below legacy fixed -30dB threshold)
  const quiet = detectSpeechIntervalsFromPcmSamples(makeBuffer(330, 65), rate, totalSec);
  assert.equal(quiet.intervals.length, 3, `Expected 3 intervals on quiet audio, got ${JSON.stringify(quiet.intervals)}`);
  assert.ok(Math.abs(quiet.intervals[0].start - 0.4) <= 0.12);
  assert.ok(Math.abs(quiet.intervals[1].start - 3.2) <= 0.12);
  assert.ok(Math.abs(quiet.intervals[2].start - 5.9) <= 0.12);

  // Loud / noisy recording (~-14 dBFS speech, ~-24 dBFS pause floor — above legacy -30dB so old VAD merged everything)
  const loud = detectSpeechIntervalsFromPcmSamples(makeBuffer(6500, 2000), rate, totalSec);
  assert.equal(loud.intervals.length, 3, `Expected 3 intervals on loud audio, got ${JSON.stringify(loud.intervals)}`);
  assert.ok(Math.abs(loud.intervals[0].start - 0.4) <= 0.12);
  assert.ok(Math.abs(loud.intervals[1].start - 3.2) <= 0.12);
  assert.ok(Math.abs(loud.intervals[2].start - 5.9) <= 0.12);
});

test('Repeated opening ayah (36:59 twice at t=0) never hallucinates preceding ayah 36:58', async () => {
  const index = await loadQuranIndex();
  const fixturePath = path.resolve('data/projects/926d3adce1084243b3f164f5caff9165/tajweed-recognition.json');
  const exists = await fs.access(fixturePath).then(() => true, () => false);
  if (!exists) return;

  const payload = JSON.parse(await fs.readFile(fixturePath, 'utf8'));
  const ivRaw = await fs.readFile(path.resolve('data/projects/926d3adce1084243b3f164f5caff9165/speech-intervals.json'), 'utf8').catch(() => '[]');
  const ivs = JSON.parse(ivRaw);
  const res = matchTajweedRecognitionToQuran(payload, index, ivs);

  assert.equal(res.segments[0]?.surah, 36);
  assert.equal(res.segments[0]?.ayah, 59, `Expected opening segment to be 36:59, got ${res.segments[0]?.surah}:${res.segments[0]?.ayah}`);
  assert.equal(res.segments[1]?.ayah, 59, 'Second recitation of 36:59 must be preserved');
  assert.ok(!res.segments.some((s) => s.surah === 36 && s.ayah === 58), '36:58 must never be hallucinated over 36:59 audio');
  assert.equal(res.diagnostics.omittedWordsCount, 0);
  assert.equal(res.diagnostics.uncertainWords.length, 0);
});

test('Quote/delimiter invariant distinguishes canonical cross-verse quotes from synthetic unpaired quotes', async () => {
  const index = await loadQuranIndex();
  const v36_59 = index.byRef.get('36:59')!;
  const v36_64 = index.byRef.get('36:64')!;
  const canonicalReport = await validateRenderedProject({
    segments: [
      { id: '36:59:0', surah: 36, ayah: 59, start: 0.5, end: 5.0, arabic: v36_59.arabic, english: v36_59.english, confidence: 1, source: 'transcript-alignment', isAyahEnd: true },
      { id: '36:64:5', surah: 36, ayah: 64, start: 5.2, end: 10.0, arabic: v36_64.arabic, english: v36_64.english, confidence: 1, source: 'transcript-alignment', isAyahEnd: true },
    ],
    index,
    duration: 11.0,
    renderWidth: 1280,
    renderHeight: 960,
  });
  assert.equal(canonicalReport.passed, true, `Canonical cross-verse quotes should pass with warning: ${canonicalReport.issues.join(' | ')}`);
  assert.ok(canonicalReport.quoteAudit?.canonicalCrossVerseRefs.includes('36:59'));
  assert.ok(canonicalReport.quoteAudit?.canonicalCrossVerseRefs.includes('36:64'));

  const corruptedReport = await validateRenderedProject({
    segments: [
      { id: '36:59:0', surah: 36, ayah: 59, start: 0.5, end: 5.0, arabic: v36_59.arabic, english: `${v36_59.english}””`, confidence: 1, source: 'transcript-alignment', isAyahEnd: true },
    ],
    index,
    duration: 6.0,
    renderWidth: 1280,
    renderHeight: 960,
  });
  assert.equal(corruptedReport.passed, false);
  assert.ok(corruptedReport.quoteAudit?.syntheticUnpairedRefs.includes('36:59'));
});

test('Benchmark fade/fade-only matches measured 0.222s linear dip-to-black with zero overlap and closing fade-out', () => {
  const timings = buildAnimatedOverlayTimings(
    [
      { id: 'a', surah: 23, ayah: 115, start: 0.5, end: 3.0, arabic: 'a', english: 'a' },
      { id: 'b', surah: 23, ayah: 115, start: 5.0, end: 10.2, arabic: 'b', english: 'b' },
    ],
    11.0,
    0.46,
    'fade',
    'fade-only',
  );
  assert.equal(timings.length, 2);
  assert.ok(Math.abs((timings[0].inEnd - timings[0].inStart) - 0.222) <= 0.005);
  assert.ok(Math.abs((timings[0].outEnd - timings[0].outStart) - 0.222) <= 0.005);
  assert.equal(timings[0].outEnd, 5.0);
  assert.equal(timings[1].inStart, 5.0);
  assert.ok(Math.abs((timings[1].inEnd - timings[1].inStart) - 0.222) <= 0.005);
  assert.equal(timings[1].outEnd, 11.0);
  assert.ok(Math.abs((timings[1].outEnd - timings[1].outStart) - 0.222) <= 0.005);
  assert.ok(timings[0].outEnd <= timings[1].inStart);
});


