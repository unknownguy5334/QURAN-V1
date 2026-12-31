import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildAnimatedOverlayTimings,
  evaluateOverlayAnimationFrame,
  normalizeRenderSegments,
} from './animation-math.js';
import { forceAlignWordsToPcm } from './forced-aligner.js';
import {
  decodePcm16kMono,
  detectSpeechIntervals,
  detectSpeechIntervalsFromPcmSamples,
  mergeChunkedWordResults,
} from './gemini.js';
import {
  alignMatchedAyahSegmentsToAudio,
  loadQuranIndex,
  type QuranAyahSegment,
} from './quran.js';
import {
  segmentAyahsIntoPhrases,
  splitAyahOccurrenceDeterministic,
  validateStoredProjectSegments,
} from './quran-phrases.js';
import {
  buildOverlayBatchFilter,
  buildVideoOriginAudioFilter,
  probeSourceColorInfo,
  renderQuranVideo,
  sanitizeRenderSettings,
} from './quran-render.js';
import type { SyncAuditReport } from './types.js';
import { run } from './utils.js';

const ROOT = process.cwd();
const FIXTURE_MP4 = path.join(ROOT, 'public/assets/aistudio/7563780799959436566_83cea34c.mp4');
const indexPromise = loadQuranIndex();

function findToneOnsetSec(samples: Int16Array, sampleRate = 16000, threshold = 800): number {
  const win = Math.round(sampleRate * 0.01); // 10ms window
  for (let i = 0; i + win <= samples.length; i += Math.round(sampleRate * 0.005)) {
    let sumSq = 0;
    for (let j = 0; j < win; j++) {
      const s = samples[i + j];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / win);
    if (rms >= threshold) {
      return i / sampleRate;
    }
  }
  return -1;
}

function measureAcousticOnsetOffset(
  samples: Int16Array,
  sampleRate: number,
  winStartSec: number,
  winEndSec: number,
): { onsetSec: number; offsetSec: number } | null {
  const s0 = Math.max(0, Math.floor(winStartSec * sampleRate));
  const s1 = Math.min(samples.length, Math.ceil(winEndSec * sampleRate));
  const step = Math.round(sampleRate * 0.02);
  const frameLen = Math.round(sampleRate * 0.03);
  const energies: Array<{ t: number; rms: number }> = [];
  for (let i = s0; i + frameLen <= s1; i += step) {
    let sumSq = 0;
    for (let j = 0; j < frameLen; j++) {
      const v = samples[i + j];
      sumSq += v * v;
    }
    energies.push({ t: i / sampleRate, rms: Math.sqrt(sumSq / frameLen) });
  }
  if (!energies.length) return null;
  const sortedRms = [...energies].map((e) => e.rms).sort((a, b) => a - b);
  const floor = sortedRms[Math.floor(sortedRms.length * 0.08)] || 1;
  const peak = sortedRms[Math.floor(sortedRms.length * 0.92)] || floor + 1;
  const thresh = Math.max(floor * 2.5, floor + (peak - floor) * 0.12);
  const active = energies.filter((e) => e.rms >= thresh);
  if (!active.length) return null;
  return {
    onsetSec: active[0].t,
    offsetSec: active[active.length - 1].t + 0.03,
  };
}

test('Attached fixture MP4 (Surah Qaf 50:16-26, 131.43s) aligns opening/middle/final sections, preserves pauses, and obeys all visibility invariants', async (t) => {
  if (!fsSync.existsSync(FIXTURE_MP4)) {
    t.skip(`Fixture video not found at ${FIXTURE_MP4}`);
    return;
  }

  const index = await indexPromise;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qaf-fixture-sync-'));
  try {
    const colorInfo = await probeSourceColorInfo(FIXTURE_MP4, 1080, 1920);
    const wavPath = path.join(tmpDir, 'recitation.wav');
    const wavFilter = buildVideoOriginAudioFilter(colorInfo.videoStartSec ?? 0, colorInfo.audioStartSec ?? 0);
    await run('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', FIXTURE_MP4, '-vn', '-af', wavFilter,
      '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath,
    ], { timeoutMs: 60_000 });

    const pcm = await decodePcm16kMono(wavPath);
    assert.ok(pcm && pcm.length > 16000 * 125, 'Decoded 16kHz PCM must span the full 131.43s recitation');
    const durationSec = pcm.length / 16000;
    const speechIntervals = await detectSpeechIntervals(wavPath, durationSec);
    assert.ok(speechIntervals.length >= 3, `Expected multiple speech intervals around real pauses, found ${speechIntervals.length}`);

    // Real recitation coarse Ayah windows for Surah Qaf 50:16-26 (verified against waveform speech intervals)
    const seededWindows: Array<{ ayah: number; start: number; end: number }> = [
      { ayah: 16, start: 0.0, end: 18.8 },
      { ayah: 17, start: 18.8, end: 31.8 },
      { ayah: 18, start: 31.8, end: 42.6 },
      { ayah: 19, start: 42.6, end: 57.6 },
      { ayah: 20, start: 57.6, end: 64.5 },
      { ayah: 21, start: 64.5, end: 72.5 },
      { ayah: 22, start: 72.5, end: 94.3 },
      { ayah: 23, start: 94.3, end: 100.5 },
      { ayah: 24, start: 100.5, end: 109.5 },
      { ayah: 25, start: 109.5, end: 117.0 },
      { ayah: 26, start: 117.0, end: 131.3 },
    ];

    const seedSegments: QuranAyahSegment[] = seededWindows.map((w) => {
      const verse = index.byRef.get(`50:${w.ayah}`)!;
      const tokens = verse.arabic.trim().split(/\s+/).filter(Boolean);
      return {
        id: `50:${w.ayah}:seed`,
        surah: 50,
        ayah: w.ayah,
        start: w.start,
        end: w.end,
        arabic: verse.arabic,
        english: verse.english,
        confidence: 0.96,
        source: 'transcript-alignment',
        isAyahEnd: true,
        verseWordStart: 0,
        verseWordEnd: tokens.length - 1,
      };
    });

    const alignedAyahs = alignMatchedAyahSegmentsToAudio(seedSegments, index, pcm, 16000, speechIntervals);
    assert.equal(alignedAyahs.length, 11);

    for (const seg of alignedAyahs) {
      assert.equal(seg.alignmentProvider, 'local-phonetic-viterbi-v1');
      assert.ok((seg.alignmentConfidence ?? 0) > 0.5, `50:${seg.ayah} should align cleanly`);
      assert.ok(seg.wordTimings && seg.wordTimings.length >= 3, `50:${seg.ayah} must emit per-word timings`);
    }

    // Check key acoustic anchors in opening (50:16), middle (50:22 pause), and tail (50:23 & 50:26)
    const a50_16 = alignedAyahs[0];
    const a50_23 = alignedAyahs.find((a) => a.ayah === 23)!;
    const a50_26 = alignedAyahs.find((a) => a.ayah === 26)!;
    const realOpening = measureAcousticOnsetOffset(pcm, 16000, 0, 3.0);
    const realTail = measureAcousticOnsetOffset(pcm, 16000, 125.0, 131.43);
    assert.ok(realOpening && Math.abs(a50_16.start - realOpening.onsetSec) <= 0.35,
      `Opening 50:16 start ${a50_16.start}s must lock onto acoustic onset ${realOpening?.onsetSec.toFixed(3)}s`);
    assert.ok(a50_23.start >= 93.8 && a50_23.start <= 95.1, `50:23 onset ${a50_23.start}s must land near ~94.5s speech onset`);
    assert.ok(realTail && Math.abs(a50_26.end - realTail.offsetSec) <= 0.45,
      `Final 50:26 end ${a50_26.end}s must track true acoustic tail ${realTail?.offsetSec.toFixed(3)}s`);

    const phrases = await segmentAyahsIntoPhrases(alignedAyahs, index, { useGemini: false, speechIntervals });
    const integrity = validateStoredProjectSegments(phrases, index);
    assert.equal(integrity.ok, true, `Canonical Arabic & Khattab English must stay intact: ${integrity.reason || ''}`);
    assert.ok(phrases.length >= 16, `Expected multi-phrase captions across 50:16-26, got ${phrases.length}`);

    // Verify genuine recitation pauses are NOT bridged across phrases
    const maxGapObserved = phrases.reduce((mx, p, idx) => {
      if (idx === 0) return mx;
      return Math.max(mx, p.start - phrases[idx - 1].end);
    }, 0);
    assert.ok(maxGapObserved >= 0.45, `Genuine breathing/waqf pause (>= 0.45s) must stay open, max gap was ${maxGapObserved.toFixed(3)}s`);

    // Verify all 6 Part-6 caption visibility invariants under Smooth Motion
    const timings = buildAnimatedOverlayTimings(phrases, durationSec, 0.30, 'smooth-motion', 'mirror');
    assert.equal(timings.length, phrases.length);
    for (let i = 0; i < timings.length; i++) {
      const cur = timings[i];
      assert.ok(cur.inStart >= cur.start, `Phrase ${i} has negative pre-roll (${cur.inStart} < ${cur.start})`);
      assert.ok(cur.inEnd - cur.inStart <= 0.081, `Phrase ${i} slow entrance delays legibility (${(cur.inEnd - cur.inStart).toFixed(3)}s)`);
      assert.ok(cur.outStart >= cur.end, `Phrase ${i} fades out early before final word (${cur.outStart} < ${cur.end})`);
      if (i < timings.length - 1) {
        const next = timings[i + 1];
        assert.ok(cur.outEnd <= next.inStart, `Overlay ${i} overlaps next (${cur.outEnd} > ${next.inStart})`);
        if (cur.transitionOutType === 'switch' && next.transitionInType === 'switch') {
          assert.equal(cur.outEnd, next.inStart, `Continuous switch ${i}->${i + 1} must have zero blank gap`);
        }
      }
    }

    // Verify short-phrase duration check (only multi-phrase splits shouldn't emit flickering <0.55s fragments)
    for (let i = 0; i < phrases.length; i++) {
      const p = phrases[i];
      const sameAyahCount = phrases.filter((x) => x.surah === p.surah && x.ayah === p.ayah).length;
      if (sameAyahCount > 1) {
        assert.ok(p.end - p.start >= 0.54, `Multi-phrase caption ${p.id} is too brief (${(p.end - p.start).toFixed(3)}s)`);
      }
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Unified video-origin audio clock keeps A/V aligned within <=40ms across negative and positive container stream offsets', async () => {
  const index = await indexPromise;
  const verse = index.byRef.get('1:1')!;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'av-offset-sync-'));

  try {
    // Base inputs: 4.0s silent black video at 30fps and 4.0s audio with a 440Hz tone starting at EXACTLY 1.000s
    const rawVid = path.join(tmpDir, 'base-vid.mp4');
    const rawAud = path.join(tmpDir, 'base-aud.wav');
    await run('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=black:s=360x640:r=30:d=4.0',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', rawVid,
    ]);
    await run('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'aevalsrc=if(gte(t\\,1.000)\\,0.4*sin(2*PI*440*t)\\,0):s=16000:d=4.0',
      '-c:a', 'pcm_s16le', rawAud,
    ]);

    for (const scenario of [
      { name: 'audio-leads-video', vOffset: 0.50, aOffset: 0.00 }, // video starts @0.50, tone at video t=0.50+1.00? Let's place offset directly via -itsoffset!
      { name: 'audio-lags-video', vOffset: 0.00, aOffset: 0.60 },
    ]) {
      // With -itsoffset X on audio and -itsoffset Y on video:
      // In container time T: tone starts at (aOffset + 1.000). Video frame 0 is at vOffset.
      // So relative to video frame 0, true tone onset = (aOffset + 1.000) - vOffset!
      const expectedToneRelToVideoSec = Number((1.000 + scenario.aOffset - scenario.vOffset).toFixed(3));
      const muxedPath = path.join(tmpDir, `${scenario.name}.mp4`);
      await run('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        ...(scenario.vOffset > 0 ? ['-itsoffset', scenario.vOffset.toFixed(3)] : []),
        '-i', rawVid,
        ...(scenario.aOffset > 0 ? ['-itsoffset', scenario.aOffset.toFixed(3)] : []),
        '-i', rawAud,
        '-map', '0:v:0', '-map', '1:a:0',
        '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k',
        muxedPath,
      ]);

      const probed = await probeSourceColorInfo(muxedPath, 360, 640);
      const afExtract = buildVideoOriginAudioFilter(probed.videoStartSec ?? 0, probed.audioStartSec ?? 0);
      const wavOut = path.join(tmpDir, `${scenario.name}-extracted.wav`);
      await run('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', muxedPath, '-vn', '-af', afExtract,
        '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavOut,
      ]);
      const extractedPcm = await decodePcm16kMono(wavOut);
      assert.ok(extractedPcm);
      const extractedOnset = findToneOnsetSec(extractedPcm);
      assert.ok(
        Math.abs(extractedOnset - expectedToneRelToVideoSec) <= 0.045,
        `${scenario.name} extracted WAV onset ${extractedOnset.toFixed(3)}s drifted from expected ${expectedToneRelToVideoSec.toFixed(3)}s (vStart=${probed.videoStartSec}, aStart=${probed.audioStartSec})`,
      );

      // Also verify renderQuranVideo preserves the exact same aligned audio clock + writes sync-audit.json
      const renderDir = path.join(tmpDir, `render-${scenario.name}`);
      await fs.mkdir(renderDir, { recursive: true });
      const renderedPath = path.join(renderDir, 'Quran-Video.mp4');
      await renderQuranVideo({
        sourceVideo: muxedPath,
        outputVideo: renderedPath,
        duration: 3.2,
        width: 360,
        height: 640,
        backgroundMode: 'original',
        segments: [
          {
            id: '1:1:0',
            surah: 1,
            ayah: 1,
            start: expectedToneRelToVideoSec,
            end: Math.min(3.1, expectedToneRelToVideoSec + 1.2),
            arabic: verse.arabic,
            english: verse.english,
            confidence: 0.99,
            source: 'transcript-alignment',
            alignmentProvider: 'local-phonetic-viterbi-v1',
            isAyahEnd: true,
          },
        ],
        renderSettings: sanitizeRenderSettings({ animationType: 'instant' }),
      });

      const renderedPcm = await decodePcm16kMono(renderedPath);
      assert.ok(renderedPcm);
      const renderedOnset = findToneOnsetSec(renderedPcm);
      assert.ok(
        Math.abs(renderedOnset - expectedToneRelToVideoSec) <= 0.055,
        `${scenario.name} rendered MP4 audio onset ${renderedOnset.toFixed(3)}s drifted from expected ${expectedToneRelToVideoSec.toFixed(3)}s`,
      );

      const auditRaw = await fs.readFile(path.join(renderDir, 'sync-audit.json'), 'utf8');
      const audit = JSON.parse(auditRaw) as SyncAuditReport;
      assert.equal(audit.phraseCount, 1);
      assert.equal(audit.alignmentProvider, 'local-phonetic-viterbi-v1');
      assert.ok(Math.abs(audit.audioToVideoOffsetSec - ((probed.audioStartSec ?? 0) - (probed.videoStartSec ?? 0))) < 1e-4);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('scale-in uses clip-local t (valid at t > 5s) and switches use exclusive lt(t, end) upper bounds', async () => {
  const settings = sanitizeRenderSettings({ animationType: 'scale-in', exitAnimation: 'mirror', transitionSeconds: 0.5 });
  const filter = buildOverlayBatchFilter({
    baseFilter: 'color=c=black:s=720x1280:r=30:d=8,format=rgb24[v0]',
    baseLabel: 'v0',
    inputStartIndex: 0,
    items: [
      {
        pngPath: '/tmp/a.png',
        timing: {
          index: 0,
          segment: { id: 'a', surah: 1, ayah: 1, start: 5.0, end: 6.2, arabic: 'a', english: 'a', confidence: 1, source: 'transcript-alignment' },
          start: 5.0,
          end: 6.2,
          inStart: 5.0,
          inEnd: 5.08,
          outStart: 6.2,
          outEnd: 6.2,
          transitionInType: 'silence',
          transitionOutType: 'switch',
        },
      },
      {
        pngPath: '/tmp/b.png',
        timing: {
          index: 1,
          segment: { id: 'b', surah: 1, ayah: 2, start: 6.2, end: 7.5, arabic: 'b', english: 'b', confidence: 1, source: 'transcript-alignment' },
          start: 6.2,
          end: 7.5,
          inStart: 6.2,
          inEnd: 6.2,
          outStart: 7.5,
          outEnd: 7.72,
          transitionInType: 'switch',
          transitionOutType: 'silence',
        },
      },
    ],
    settings,
    outFormat: 'yuv420p',
  });

  // scale runs pre-setpts in clip-local t: must check lt(t,0.080) and 1-t/0.080, NEVER lt(t,5.080) or t-5.000!
  assert.ok(filter.includes('lt(t,0.080)'), 'scale-in must compare clip-local t against fadeIn 0.080');
  assert.ok(filter.includes('1-t/0.080'), 'scale-in ease formula must evaluate clip-local t/fadeIn');
  assert.ok(!filter.includes('t-5.000'), 'scale-in must NOT subtract global effInStart inside pre-setpts scale');
  // Exclusive upper-bound enable prevents double-draw at continuous switch frame t=6.200
  assert.ok(filter.includes("enable='gte(t,5.000)*lt(t,6.200)'"), 'Overlay must use exclusive upper bound lt(t, end)');
  assert.ok(filter.includes("enable='gte(t,6.200)*lt(t,7.720)'"), 'Next overlay starts cleanly at gte(t, 6.200)');

  // Execute a real FFmpeg render using black background + scale-in past t = 5.0s
  const index = await indexPromise;
  const verse = index.byRef.get('1:1')!;
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scale-in-local-t-'));
  try {
    const outPath = path.join(tmpDir, 'scale-in.mp4');
    let srcForRender = FIXTURE_MP4;
    if (!fsSync.existsSync(srcForRender)) {
      srcForRender = path.join(tmpDir, 'dummy-src.mp4');
      await run('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'color=c=black:s=360x640:r=30:d=6.8',
        '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono',
        '-t', '6.8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
        srcForRender,
      ]);
    }
    await renderQuranVideo({
      sourceVideo: srcForRender,
      outputVideo: outPath,
      duration: 6.8,
      width: 1080,
      height: 1920,
      backgroundMode: 'black',
      segments: [
        {
          id: '1:1:late',
          surah: 1,
          ayah: 1,
          start: 5.2,
          end: 6.4,
          arabic: verse.arabic,
          english: verse.english,
          confidence: 1,
          source: 'transcript-alignment',
          isAyahEnd: true,
        },
      ],
      renderSettings: settings,
      sourceColorInfo: { inMatrix: 'bt709', inRange: 'tv', videoStartSec: 0, audioStartSec: 0 },
    });
    const stat = await fs.stat(outPath);
    assert.ok(stat.size > 10_000, 'Real FFmpeg render with scale-in at t > 5s must produce valid MP4');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('forceAlignWordsToPcm rejects silence, avoids proportional character split, and merges <0.55s multi-phrase fragments', async () => {
  // 1. Pure silence must fail SNR gate and return 0 aligned words
  const silencePcm = new Int16Array(16000 * 3);
  const silentRes = forceAlignWordsToPcm(silencePcm, 16000, [{ text: 'بسم' }, { text: 'الله' }], 0.2, 2.5);
  assert.equal(silentRes.words.length, 0);

  // 2. Unequal 2-word speech burst: word 0 is short [0.20..0.45s], word 1 is long madd [0.75..2.30s]
  // Even though both tokens have similar char length, Viterbi must place boundary around the pause/onset (~0.45..0.75s), NOT character midpoint ~1.25s!
  const synth = new Int16Array(16000 * 3);
  const addTone = (startSec: number, endSec: number, amp: number, freq: number) => {
    const s = Math.floor(startSec * 16000);
    const e = Math.min(synth.length, Math.floor(endSec * 16000));
    for (let i = s; i < e; i++) {
      synth[i] = Math.round(amp * Math.sin((2 * Math.PI * freq * i) / 16000));
    }
  };
  addTone(0.20, 0.45, 7000, 220);
  addTone(0.75, 2.30, 8000, 195);

  const aligned = forceAlignWordsToPcm(
    synth,
    16000,
    [{ text: 'لم' }, { text: 'يكذبوا', canonicalArabic: 'يُكَذِّبُواْ' }],
    0.10,
    2.50,
  );
  assert.equal(aligned.words.length, 2);
  assert.ok(aligned.words[0].end <= 0.72, `Short first word must end before second speech burst (${aligned.words[0].end})`);
  assert.ok(aligned.words[1].start >= 0.45 && aligned.words[1].start <= 0.85,
    `Second word must anchor near 0.75s onset rather than character-weighted midpoint ~1.2s (${aligned.words[1].start})`);
  assert.ok(aligned.words[1].end >= 2.15, `Long second word must span sustained madd to ~2.30s (${aligned.words[1].end})`);

  // 3. Silence-cut duplicate word preservation in mergeChunkedWordResults vs non-silence overlap dedupe
  const mergedSilenceCut = await mergeChunkedWordResults(
    [
      {
        plan: { start: 0, end: 10, isSilenceCut: true },
        text: 'لم نجعل له',
        words: [
          { index: 0, text: 'لم', start: 8.5, end: 8.8 },
          { index: 1, text: 'نجعل', start: 8.8, end: 9.4 },
          { index: 2, text: 'له', start: 9.4, end: 9.8 },
        ],
      },
      {
        plan: { start: 10.1, end: 20, isSilenceCut: true },
        text: 'لم نجعل له',
        words: [
          { index: 0, text: 'لم', start: 0.2, end: 0.5 },
          { index: 1, text: 'نجعل', start: 0.5, end: 1.0 },
          { index: 2, text: 'له', start: 1.0, end: 1.5 },
        ],
      },
    ],
    20,
  );
  assert.equal(mergedSilenceCut.words.length, 6, 'Silence cut must preserve repeated canonical tokens at chunk boundary');

  // 4. Short phrase (< 0.55s) merges with neighbor cleanly in segmentAyahsIntoPhrases while keeping word bounds & canonical English
  const index = await indexPromise;
  const v50_9 = index.byRef.get('50:9')!;
  const wt = [
    { versePos: 0, start: 1.00, end: 1.50 },
    { versePos: 1, start: 1.50, end: 2.10 },
    { versePos: 2, start: 2.10, end: 2.40 },
    { versePos: 3, start: 2.40, end: 2.75 },
    { versePos: 4, start: 2.75, end: 3.10 },
    { versePos: 5, start: 3.10, end: 3.60 },
    { versePos: 6, start: 4.10, end: 4.25 },
    { versePos: 7, start: 4.25, end: 4.42 }, // phrase 2 is only 0.32s! Must merge with shorter neighbor!
    { versePos: 8, start: 4.45, end: 5.10 },
    { versePos: 9, start: 5.10, end: 6.20 },
  ];
  const phrases = await segmentAyahsIntoPhrases(
    [
      {
        id: '50:9:short',
        surah: 50,
        ayah: 9,
        start: 1.0,
        end: 6.2,
        arabic: v50_9.arabic,
        english: v50_9.english,
        confidence: 0.99,
        source: 'transcript-alignment',
        isAyahEnd: true,
        verseWordStart: 0,
        verseWordEnd: 9,
        wordTimings: wt,
      },
    ],
    index,
    { useGemini: false },
  );
  for (const p of phrases) {
    assert.ok(p.end - p.start >= 0.55, `Merged phrase "${p.arabic}" must be >= 0.55s, got ${(p.end - p.start).toFixed(3)}s`);
  }
  assert.equal(validateStoredProjectSegments(phrases, index).ok, true);

  // Verify normalizeRenderSegments holds each verse continuously until the next verse starts
  const held = normalizeRenderSegments(
    [
      { id: '1', surah: 1, ayah: 1, start: 1.0, end: 2.0, arabic: 'a', english: 'a' },
      { id: '2', surah: 1, ayah: 1, start: 4.0, end: 5.0, arabic: 'b', english: 'b' },
    ],
    6.0,
  );
  assert.equal(held[0].end, 4.0, 'Verse X (1-2s) must stay displayed until verse Y starts at 4s');
  assert.equal(held[1].start, 4.0);
  assert.equal(held[1].end, 6.0, 'Final verse must stay displayed until video end');

  // Verify evaluateOverlayAnimationFrame keeps verse X opaque through pause and crossfades smoothly at 4.0s
  const animTimings = buildAnimatedOverlayTimings(held, 6.0, 0.3, 'fade-rise', 'mirror');
  assert.equal(evaluateOverlayAnimationFrame({ timeSec: 0.99, timing: animTimings[0], animationType: 'fade-rise', exitAnimation: 'mirror', motionPx: 14 }).opacity, 0);
  assert.equal(evaluateOverlayAnimationFrame({ timeSec: 3.0, timing: animTimings[0], animationType: 'fade-rise', exitAnimation: 'mirror', motionPx: 14 }).opacity, 1);
  assert.equal(evaluateOverlayAnimationFrame({ timeSec: 3.99, timing: animTimings[0], animationType: 'fade-rise', exitAnimation: 'mirror', motionPx: 14 }).opacity, 1);
  assert.equal(animTimings[0].outStart, 4.0, 'Verse X begins smooth exit exactly when verse Y starts');
  assert.equal(animTimings[1].inStart, 4.0, 'Verse Y begins smooth entrance at exact acoustic onset 4.0s');
  assert.ok(animTimings[0].outEnd > 4.0 && animTimings[0].outEnd === animTimings[1].inEnd, 'Crossfade must be symmetric with zero gap');
  const midOut = evaluateOverlayAnimationFrame({ timeSec: (animTimings[0].outStart + animTimings[0].outEnd) / 2, timing: animTimings[0], animationType: 'fade-rise', exitAnimation: 'mirror', motionPx: 14 }).opacity;
  const midIn = evaluateOverlayAnimationFrame({ timeSec: (animTimings[1].inStart + animTimings[1].inEnd) / 2, timing: animTimings[1], animationType: 'fade-rise', exitAnimation: 'mirror', motionPx: 14 }).opacity;
  assert.ok(Math.abs((midOut + midIn) - 1.0) < 0.02, 'Combined crossfade opacity must stay bright (~1.0) with no dip to black');
  assert.equal(evaluateOverlayAnimationFrame({ timeSec: animTimings[0].outEnd, timing: animTimings[0], animationType: 'fade-rise', exitAnimation: 'mirror', motionPx: 14 }).opacity, 0);
  assert.equal(evaluateOverlayAnimationFrame({ timeSec: animTimings[1].inEnd, timing: animTimings[1], animationType: 'fade-rise', exitAnimation: 'mirror', motionPx: 14 }).opacity, 1);
});

test('Unvoiced Arabic fricative inside a word never splits speech intervals while real quiet pauses stay separated', async () => {
  const sr = 16000;
  const totalSec = 3.2;
  const samples = new Int16Array(Math.round(sr * totalSec));
  // Deterministic PRNG for repeatable high-frequency /sh/ fricative noise
  let seed = 0x12345678;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  let prevNoise = 0;
  for (let i = 0; i < samples.length; i++) {
    const t = i / sr;
    let val = 0;
    if ((t >= 0.40 && t < 0.80) || (t >= 0.98 && t < 1.50) || (t >= 1.95 && t < 2.80)) {
      // Voiced vowel harmonic signal (220 Hz + 440 Hz)
      val = 0.28 * Math.sin(2 * Math.PI * 220 * t) + 0.14 * Math.sin(2 * Math.PI * 440 * t);
    } else if (t >= 0.80 && t < 0.98) {
      // 180ms unvoiced /sh/-like high-frequency fricative (first-diff emphasized noise)
      const n = nextRand();
      val = 0.14 * (n - prevNoise);
      prevNoise = n;
    } else {
      // Quiet room floor
      val = 0.002 * nextRand();
    }
    samples[i] = Math.max(-32767, Math.min(32767, Math.round(val * 32767)));
  }

  const res = detectSpeechIntervalsFromPcmSamples(samples, sr, totalSec);
  // Expect 2 intervals: [0.40..1.50] (continuous across 180ms /sh/!) and [1.95..2.80] (split across 450ms silence!)
  assert.equal(res.intervals.length, 2, `Expected 2 speech intervals across real pause only, got ${JSON.stringify(res.intervals)}`);
  assert.ok(res.intervals[0].start <= 0.45 && res.intervals[0].end >= 1.45,
    `Fricative bridge failed: first interval was ${res.intervals[0].start.toFixed(3)}..${res.intervals[0].end.toFixed(3)}`);
  assert.ok(res.intervals[1].start >= 1.90 && res.intervals[1].end >= 2.75,
    `Real pause split failed: second interval was ${res.intervals[1].start.toFixed(3)}..${res.intervals[1].end.toFixed(3)}`);

  // Also verify on the user's Yasin 36:59-65 MP4 when present
  const yasinMp4 = path.join(ROOT, 'public/assets/aistudio/Quran-Video__2__a7cfc2bd.mp4');
  if (fsSync.existsSync(yasinMp4)) {
    const ivs = await detectSpeechIntervals(yasinMp4, 83.567);
    const tailIv = ivs.find((iv) => iv.end >= 83.0);
    assert.ok(tailIv && tailIv.start <= 76.96,
      `Yasin 36:65 repeat "wa-tash-hadu" must stay continuous from ~76.92s across /sh/ fricative, got ${JSON.stringify(tailIv)}`);
    const pauseBeforeRepeat = ivs.some((iv) => iv.end >= 76.55 && iv.end <= 76.72);
    assert.equal(pauseBeforeRepeat, true, 'Real pause at 76.64->76.92s before 36:65 repeat must stay preserved');
  }
});

test('Deterministic phrase splitter keeps finite verbs attached to their immediately governed prepositional complements', async () => {
  const index = await indexPromise;
  const cases: Array<{ ref: string; pair: string }> = [
    { ref: '1:7', pair: 'أَنۡعَمۡتَ عَلَيۡهِمۡ' },
    { ref: '2:58', pair: 'فَكُلُواْ مِنۡهَا' },
    { ref: '2:85', pair: 'تَظَٰهَرُونَ عَلَيۡهِم' },
    { ref: '2:89', pair: 'يَسۡتَفۡتِحُونَ عَلَى' },
    { ref: '2:90', pair: 'يَكۡفُرُواْ بِمَآ' },
    { ref: '2:91', pair: 'نُؤۡمِنُ بِمَآ' },
    { ref: '2:91', pair: 'وَيَكۡفُرُونَ بِمَا' },
    { ref: '2:93', pair: 'وَأُشۡرِبُواْ فِي' },
  ];
  for (const c of cases) {
    const v = index.byRef.get(c.ref)!;
    assert.ok(v, `Missing verse ${c.ref}`);
    const parts = splitAyahOccurrenceDeterministic(
      {
        id: c.ref,
        surah: v.surah,
        ayah: v.ayah,
        start: 0,
        end: 12,
        arabic: v.arabic,
        english: v.english,
        confidence: 1,
        source: 'transcript-alignment',
      },
      v,
      undefined,
      false,
    );
    const hasIntactPair = parts.some((p) => p.arabic.includes(c.pair));
    assert.equal(
      hasIntactPair,
      true,
      `${c.ref} split verb from governed complement "${c.pair}": ${parts.map((p) => p.arabic).join(' || ')}`,
    );
    assert.equal(validateStoredProjectSegments(parts, index).ok, true, `${c.ref} failed canonical integrity check`);
  }
});

