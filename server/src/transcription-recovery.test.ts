import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  alignWordsToAcousticLandmarksFromPcm,
  classifyAudioIntervalFromPcmSamples,
  detectSpeechIntervalsFromPcmSamples,
  mergeChunkedWordResults,
  normalizeRawTimedWords,
  planAudioChunks,
  transcribe,
  validateAndReanchorWordTimings,
  type AudioChunkPlan,
} from './gemini.js';
import { canMatchCanonicalQuranAyah, loadQuranIndex, matchPlainArabicTextToAyahs } from './quran.js';
import { segmentAyahsIntoPhrases, validateStoredProjectSegments } from './quran-phrases.js';
import type { TimedWord } from './types.js';

const SR = 16000;

function makePcmBuffer(durationSec: number): Int16Array {
  return new Int16Array(Math.round(durationSec * SR));
}

function addVoicedSyllable(
  samples: Int16Array,
  startSec: number,
  endSec: number,
  amplitude = 0.35,
  f0 = 210,
  modulationHz = 0,
): void {
  const s = Math.max(0, Math.floor(startSec * SR));
  const e = Math.min(samples.length, Math.floor(endSec * SR));
  const fade = Math.min(Math.floor(0.02 * SR), Math.floor((e - s) / 4));
  for (let i = s; i < e; i++) {
    const t = i / SR;
    const rel = i - s;
    const rem = e - 1 - i;
    const win = fade > 0 ? Math.min(1, rel / fade, rem / fade) : 1;
    const envMod = modulationHz > 0 ? 0.55 + 0.45 * Math.sin(2 * Math.PI * modulationHz * (t - startSec)) : 1;
    const val =
      0.62 * Math.sin(2 * Math.PI * f0 * t)
      + 0.26 * Math.sin(2 * Math.PI * f0 * 2 * t)
      + 0.12 * Math.sin(2 * Math.PI * f0 * 3 * t);
    const next = samples[i] + Math.round(amplitude * win * envMod * val * 32767);
    samples[i] = Math.max(-32768, Math.min(32767, next));
  }
}

function addNoiseBed(samples: Int16Array, startSec: number, endSec: number, amplitude = 0.002): void {
  const s = Math.max(0, Math.floor(startSec * SR));
  const e = Math.min(samples.length, Math.floor(endSec * SR));
  let seed = 1234567;
  for (let i = s; i < e; i++) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    const white = ((seed / 0xffffffff) * 2 - 1);
    const next = samples[i] + Math.round(amplitude * white * 32767);
    samples[i] = Math.max(-32768, Math.min(32767, next));
  }
}

function addWhiteNoiseBurst(samples: Int16Array, startSec: number, endSec: number, amplitude = 0.18): void {
  addNoiseBed(samples, startSec, endSec, amplitude);
}

function addSubBassHumBurst(samples: Int16Array, startSec: number, endSec: number, amplitude = 0.25, freq = 55): void {
  const s = Math.max(0, Math.floor(startSec * SR));
  const e = Math.min(samples.length, Math.floor(endSec * SR));
  for (let i = s; i < e; i++) {
    const t = i / SR;
    const next = samples[i] + Math.round(amplitude * Math.sin(2 * Math.PI * freq * t) * 32767);
    samples[i] = Math.max(-32768, Math.min(32767, next));
  }
}

async function writePcmWav(filePath: string, samples: Int16Array, sampleRate = SR): Promise<void> {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20);  // PCM format
  buf.writeUInt16LE(1, 22);  // Mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(samples[i], 44 + i * 2);
  }
  await fs.writeFile(filePath, buf);
}

test('Reproduces original 4-uncovered-interval failure when 4 genuine speech intervals remain unrecoverable', async () => {
  const samples = makePcmBuffer(20);
  addNoiseBed(samples, 0, 20, 0.002);
  const intervals = [
    { start: 0.5, end: 3.0 },
    { start: 4.5, end: 7.0 },
    { start: 8.5, end: 11.0 },
    { start: 12.5, end: 15.0 },
    { start: 16.5, end: 19.0 },
  ];
  for (const iv of intervals) addVoicedSyllable(samples, iv.start, iv.end, 0.32, 210);

  await assert.rejects(
    () =>
      transcribe('/nonexistent/repro.wav', 20, {
        speechIntervals: intervals,
        pcmSamples: { samples, sampleRate: SR },
        sliceAndTranscribeChunk: async () => ({
          text: 'الحمد لله',
          words: [
            { index: 0, text: 'الْحَمْدُ', start: 0.6, end: 1.5 },
            { index: 1, text: 'لِلَّهِ', start: 1.6, end: 2.8 },
          ],
        }),
        // Recovery yields nothing -> validation MUST reject rather than weakening or faking words
        recoverRegion: async () => ({ words: [], text: '' }),
      }),
    /Precise transcription failed: 4 detected speech interval\(s\) have no verified word timestamps/,
  );
});

test('Scenario 1: 4 non-speech false-positive intervals (noise/breath/sub-bass/click) are safely excluded', async () => {
  const duration = 26;
  const samples = makePcmBuffer(duration);
  addNoiseBed(samples, 0, duration, 0.0015);
  // Real speech intervals
  addVoicedSyllable(samples, 0.5, 4.0, 0.35, 205);
  addVoicedSyllable(samples, 18.0, 21.5, 0.34, 215);
  // 4 non-speech false positives between them
  const falsePositives = [
    { start: 5.0, end: 6.2 },   // white-noise hiss / breath
    { start: 7.5, end: 9.0 },   // 55 Hz sub-bass hum
    { start: 10.5, end: 11.8 }, // broadband friction / static
    { start: 13.5, end: 14.9 }, // 50 Hz rumble
  ];
  addWhiteNoiseBurst(samples, falsePositives[0].start, falsePositives[0].end, 0.14);
  addSubBassHumBurst(samples, falsePositives[1].start, falsePositives[1].end, 0.28, 55);
  addWhiteNoiseBurst(samples, falsePositives[2].start, falsePositives[2].end, 0.16);
  addSubBassHumBurst(samples, falsePositives[3].start, falsePositives[3].end, 0.25, 50);

  // Confirm acoustic classifier rejects all 4 non-speech intervals & accepts speech
  for (const fp of falsePositives) {
    const cls = classifyAudioIntervalFromPcmSamples(samples, SR, fp.start, fp.end, duration);
    assert.equal(cls.label, 'non-speech', `Expected ${fp.start}-${fp.end}s to be non-speech, got ${cls.label} (${cls.reason})`);
  }
  const realCls = classifyAudioIntervalFromPcmSamples(samples, SR, 0.5, 4.0, duration);
  assert.equal(realCls.label, 'speech');

  const injectedIntervals = [
    { start: 0.5, end: 4.0 },
    ...falsePositives,
    { start: 18.0, end: 21.5 },
  ];

  const res = await transcribe('/nonexistent/fp.wav', duration, {
    speechIntervals: injectedIntervals,
    pcmSamples: { samples, sampleRate: SR },
    sliceAndTranscribeChunk: async (plan) => {
      if (plan.start <= 1.0) {
        return {
          text: 'بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ',
          words: [
            { index: 0, text: 'بِسْمِ', start: 0.6, end: 1.3 },
            { index: 1, text: 'اللَّهِ', start: 1.4, end: 2.2 },
            { index: 2, text: 'الرَّحْمَٰنِ', start: 2.3, end: 3.1 },
            { index: 3, text: 'الرَّحِيمِ', start: 3.2, end: 3.9 },
          ],
        };
      }
      return {
        text: 'الْحَمْدُ لِلَّهِ رَبِّ الْعَالَمِينَ',
        words: [
          { index: 0, text: 'الْحَمْدُ', start: 18.0 - plan.start + 0.1, end: 18.0 - plan.start + 0.8 },
          { index: 1, text: 'لِلَّهِ', start: 18.0 - plan.start + 0.9, end: 18.0 - plan.start + 1.6 },
          { index: 2, text: 'رَبِّ', start: 18.0 - plan.start + 1.7, end: 18.0 - plan.start + 2.4 },
          { index: 3, text: 'الْعَالَمِينَ', start: 18.0 - plan.start + 2.5, end: 18.0 - plan.start + 3.4 },
        ],
      };
    },
  });

  assert.equal(res.diagnostics?.excludedFalsePositivesCount, 4);
  assert.equal(res.words.length, 8);
  assert.equal(
    res.diagnostics?.intervals.filter((iv) => iv.classification === 'non-speech-false-positive').length,
    4,
  );
});

test('Scenario 2: 4 genuine speech intervals omitted initially are recovered via context-padded retry', async () => {
  const duration = 22;
  const samples = makePcmBuffer(duration);
  addNoiseBed(samples, 0, duration, 0.002);
  const intervals = [
    { start: 0.5, end: 2.5 },
    { start: 4.5, end: 6.5 },
    { start: 8.5, end: 10.5 },
    { start: 12.5, end: 14.5 },
    { start: 16.5, end: 19.0 },
  ];
  for (const iv of intervals) addVoicedSyllable(samples, iv.start, iv.end, 0.35, 210);

  const recoveryCalls: Array<{ start: number; end: number; targetStart: number; targetEnd: number }> = [];
  const res = await transcribe('/nonexistent/omit4.wav', duration, {
    speechIntervals: intervals,
    pcmSamples: { samples, sampleRate: SR },
    sliceAndTranscribeChunk: async (plan) => {
      if (plan.start < 1) {
        return {
          text: 'قُلْ هُوَ اللَّهُ أَحَدٌ',
          words: [
            { index: 0, text: 'قُلْ', start: 0.6, end: 1.0 },
            { index: 1, text: 'هُوَ', start: 1.1, end: 1.5 },
            { index: 2, text: 'اللَّهُ', start: 1.6, end: 2.0 },
            { index: 3, text: 'أَحَدٌ', start: 2.1, end: 2.4 },
          ],
        };
      }
      return { text: '', words: [] };
    },
    recoverRegion: async (win) => {
      recoveryCalls.push({ start: win.start, end: win.end, targetStart: win.targetStart, targetEnd: win.targetEnd });
      // Context padding must be <= win.targetStart and >= win.targetEnd (when inside bounds)
      assert.ok(win.start <= win.targetStart - 0.5, 'Recovery clip must include preceding context');
      assert.ok(win.end >= win.targetEnd + 0.5, 'Recovery clip must include trailing context');
      const recoveredWords: TimedWord[] = win.intervals.flatMap((iv, idx) => [
        { index: idx * 2, text: 'سُبْحَانَ', start: iv.start - win.start + 0.15, end: iv.start - win.start + 0.9 },
        { index: idx * 2 + 1, text: 'اللَّهِ', start: iv.start - win.start + 1.0, end: iv.end - win.start - 0.1 },
      ]);
      return {
        text: recoveredWords.map((w) => w.text).join(' '),
        words: recoveredWords,
        provider: 'targeted-retry',
      };
    },
  });

  assert.ok(recoveryCalls.length >= 1);
  assert.ok((res.diagnostics?.recoveredRegionsCount ?? 0) >= 1);
  for (const iv of intervals) {
    assert.ok(
      res.words.some((w) => w.end > iv.start && w.start < iv.end),
      `Recovered timeline must cover interval ${iv.start}-${iv.end}s`,
    );
  }
});

test('Scenario 3A: Plain Arabic text without timestamps uses PCM acoustic landmark forced alignment (not uniform splitting)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quran-forced-align-'));
  const wavPath = path.join(tmpDir, 'plain-only.wav');
  try {
    const duration = 6.0;
    const samples = makePcmBuffer(duration);
    addNoiseBed(samples, 0, duration, 0.0015);
    // Word 1: [0.4..1.0], short dip pause, Word 2 (long): [1.2..2.8], inter-phrase pause, Word 3: [3.4..4.2], Word 4 (madd): [4.4..5.6]
    addVoicedSyllable(samples, 0.4, 1.0, 0.36, 200);
    addVoicedSyllable(samples, 1.2, 2.8, 0.38, 205);
    addVoicedSyllable(samples, 3.4, 4.2, 0.34, 210);
    addVoicedSyllable(samples, 4.4, 5.6, 0.36, 205);
    await writePcmWav(wavPath, samples, SR);

    const plainText = 'قُلْ هُوَ اللَّهُ أَحَدٌ';
    const mockAi = {
      interactions: {
        create: async () => { throw new Error('404 not found'); },
      },
      models: {
        generateContent: async () => ({
          text: plainText,
        }),
      },
    };

    const speechIntervals = detectSpeechIntervalsFromPcmSamples(samples, SR, duration).intervals;
    const res = await transcribe(wavPath, duration, {
      ai: mockAi,
      speechIntervals,
      pcmSamples: { samples, sampleRate: SR },
    });

    assert.equal(res.words.length, 4);
    assert.equal(res.diagnostics?.forcedAlignedRegionsCount, 1);
    // Verify words were NOT divided uniformly across [0..6s] (which would put boundaries at 1.5, 3.0, 4.5)
    const durations = res.words.map((w) => Number((w.end - w.start).toFixed(2)));
    assert.ok(res.words[0].start >= 0.35, `Opening word should start at speech onset (~0.4s), got ${res.words[0].start}`);
    assert.ok(Math.max(...durations) - Math.min(...durations) > 0.15, `Acoustic weighting/dips should vary word durations, got ${durations.join(', ')}`);

    // Also test alignWordsToAcousticLandmarksFromPcm directly on non-speech noise -> MUST return aligned: false
    const noiseOnly = makePcmBuffer(4.0);
    addWhiteNoiseBurst(noiseOnly, 0.4, 3.6, 0.12);
    const badAlign = alignWordsToAcousticLandmarksFromPcm(plainText, noiseOnly, SR, 0.4, 3.6);
    assert.equal(badAlign.aligned, false);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Scenario 3B: Plain Arabic text matching a canonical Ayah without alignable word timestamps keeps ONE whole-Ayah caption', async () => {
  const index = await loadQuranIndex();
  const verse3_4 = index.byRef.get('3:4')!; // 22 words
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'quran-whole-ayah-fallback-'));
  const wavPath = path.join(tmpDir, 'fallback-whole-ayah.wav');
  try {
    const duration = 2.0;
    const samples = makePcmBuffer(duration);
    addNoiseBed(samples, 0, duration, 0.001);
    // Genuine voiced speech segment, but 1.1s is too short to reliably isolate 22 word boundaries
    addVoicedSyllable(samples, 0.4, 1.5, 0.34, 210);
    await writePcmWav(wavPath, samples, SR);

    const mockAi = {
      interactions: {
        create: async () => { throw new Error('404 interactions unavailable'); },
      },
      models: {
        generateContent: async () => ({
          text: verse3_4.arabic,
        }),
      },
    };

    const res = await transcribe(wavPath, duration, {
      ai: mockAi,
      speechIntervals: [{ start: 0.4, end: 1.5 }],
      pcmSamples: { samples, sampleRate: SR },
      verifyPlainTextAsQuran: (txt) => canMatchCanonicalQuranAyah(txt, index),
    });

    assert.equal(res.words.length, 0);
    assert.equal(res.unalignedVerifiedRegions?.length, 1);
    assert.equal(res.diagnostics?.wholeAyahFallbackRegionsCount, 1);

    const reg = res.unalignedVerifiedRegions![0];
    const ayahMatches = matchPlainArabicTextToAyahs(reg.text, reg.start, reg.end, index);
    assert.equal(ayahMatches.length, 1);
    assert.equal(ayahMatches[0].surah, 3);
    assert.equal(ayahMatches[0].ayah, 4);
    assert.equal(ayahMatches[0].audioRecoveredFromSpeechInterval, true);

    const phrased = await segmentAyahsIntoPhrases(ayahMatches, index, {
      speechIntervals: [{ start: 0.4, end: 1.5 }],
      translationAligner: async () => {
        throw new Error('Should not run phrase translation aligner on single whole-Ayah fallback');
      },
    });
    assert.equal(phrased.length, 1);
    assert.equal(phrased[0].start, 0.4);
    assert.equal(phrased[0].end, 1.5);
    assert.equal(phrased[0].english, verse3_4.english.trim());
    assert.equal(validateStoredProjectSegments(phrased, index).ok, true);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Scenario 4: One failed chunk in a >60s audio track is flagged and recovered without failing the timeline', async () => {
  const duration = 64;
  const intervals = [
    { start: 1.0, end: 12.0 },
    { start: 14.0, end: 26.0 },
    { start: 29.0, end: 41.0 },
    { start: 44.0, end: 56.0 },
    { start: 57.5, end: 62.5 },
  ];
  const samples = makePcmBuffer(duration);
  addNoiseBed(samples, 0, duration, 0.002);
  for (const iv of intervals) addVoicedSyllable(samples, iv.start, iv.end, 0.35, 200);

  let failedChunkFired = false;
  const res = await transcribe('/nonexistent/long-chunk-fail.wav', duration, {
    speechIntervals: intervals,
    pcmSamples: { samples, sampleRate: SR },
    sliceAndTranscribeChunk: async (plan, idx, localIvs) => {
      if (idx === 1 && !failedChunkFired) {
        failedChunkFired = true;
        throw new Error('503 transient provider overload on chunk 2');
      }
      const words: TimedWord[] = localIvs.flatMap((iv, k) => [
        { index: k * 2, text: 'اللَّهُ', start: iv.start + 0.2, end: (iv.start + iv.end) / 2 - 0.1 },
        { index: k * 2 + 1, text: 'أَكْبَرُ', start: (iv.start + iv.end) / 2, end: iv.end - 0.15 },
      ]);
      return { text: words.map((w) => w.text).join(' '), words };
    },
  });

  assert.equal(failedChunkFired, true);
  assert.ok(res.diagnostics?.chunks.some((c) => c.status === 'recovered'));
  assert.ok((res.diagnostics?.recoveredRegionsCount ?? 0) >= 1);
  for (const iv of intervals) {
    assert.ok(res.words.some((w) => w.end > iv.start && w.start < iv.end));
  }
});

test('Scenario 5: Missing words at start and end of a chunk are detected via partial-gap check and recovered', async () => {
  const duration = 18;
  const interval = { start: 1.0, end: 17.0 };
  const samples = makePcmBuffer(duration);
  addNoiseBed(samples, 0, duration, 0.002);
  addVoicedSyllable(samples, interval.start, interval.end, 0.36, 210);

  const recoveredTargets: Array<{ start: number; end: number }> = [];
  const res = await transcribe('/nonexistent/partial-edge-gap.wav', duration, {
    speechIntervals: [interval],
    pcmSamples: { samples, sampleRate: SR },
    sliceAndTranscribeChunk: async () => ({
      text: 'فِي الْكِتَابِ',
      // Missing ~4s at beginning (1.0-5.2s) and ~4s at end (12.5-17.0s)
      words: [
        { index: 0, text: 'فِي', start: 5.2, end: 7.5 },
        { index: 1, text: 'الْكِتَابِ', start: 7.6, end: 12.5 },
      ],
    }),
    recoverRegion: async (win) => {
      recoveredTargets.push({ start: win.targetStart, end: win.targetEnd });
      if (win.targetEnd < 6.5) {
        return {
          text: 'بِسْمِ اللَّهِ',
          words: [
            { index: 0, text: 'بِسْمِ', start: Math.max(0.05, 1.1 - win.start), end: Math.max(0.5, 2.8 - win.start) },
            { index: 1, text: 'اللَّهِ', start: Math.max(0.6, 2.9 - win.start), end: Math.max(1.2, 4.9 - win.start) },
          ],
        };
      }
      return {
        text: 'الْعَظِيمِ الْحَكِيمِ',
        words: [
          { index: 0, text: 'الْعَظِيمِ', start: Math.max(0.1, 12.8 - win.start), end: Math.max(0.5, 14.6 - win.start) },
          { index: 1, text: 'الْحَكِيمِ', start: Math.max(0.6, 14.8 - win.start), end: Math.max(1.2, 16.8 - win.start) },
        ],
      };
    },
  });

  assert.equal(recoveredTargets.length, 2, 'Expected both opening and closing missing gaps to be recovered');
  assert.ok(res.words[0].start < 1.5, `Opening word recovered near 1.1s, got ${res.words[0].start}`);
  assert.ok(res.words[res.words.length - 1].end > 16.0, `Closing word recovered near 16.8s, got ${res.words[res.words.length - 1].end}`);
});

test('Scenario 6: Overlapping forced-cut boundaries deduplicate overlap tokens without dropping non-overlap edge words', async () => {
  const c1Plan: AudioChunkPlan = { start: 0, end: 20, isSilenceCut: false };
  const c2Plan: AudioChunkPlan = { start: 18.2, end: 36, isSilenceCut: false };

  const c1Words: TimedWord[] = [
    { index: 0, text: 'وَإِذَا', start: 16.5, end: 17.3 },
    { index: 1, text: 'قِيلَ', start: 17.4, end: 18.2 },
    { index: 2, text: 'لَهُمْ', start: 18.3, end: 19.0 },
    { index: 3, text: 'لَا', start: 19.1, end: 19.8 },
  ];
  // Chunk 2 overlaps on "لَهُمْ لَا", followed by a genuinely repeated Quranic token "تُفْسِدُوا ... تُفْسِدُوا"
  const c2Words: TimedWord[] = [
    { index: 0, text: 'لَهُمْ', start: 0.1, end: 0.8 },
    { index: 1, text: 'لَا', start: 0.9, end: 1.6 },
    { index: 2, text: 'تُفْسِدُوا', start: 1.7, end: 2.5 },
    { index: 3, text: 'فِي', start: 2.6, end: 3.1 },
    { index: 4, text: 'الْأَرْضِ', start: 3.2, end: 4.0 },
    { index: 5, text: 'تُفْسِدُوا', start: 4.2, end: 5.0 },
  ];

  const merged = await mergeChunkedWordResults(
    [
      { plan: c1Plan, words: c1Words, text: c1Words.map((w) => w.text).join(' ') },
      { plan: c2Plan, words: c2Words, text: c2Words.map((w) => w.text).join(' ') },
    ],
    36,
  );

  assert.deepEqual(
    merged.words.map((w) => w.text),
    ['وَإِذَا', 'قِيلَ', 'لَهُمْ', 'لَا', 'تُفْسِدُوا', 'فِي', 'الْأَرْضِ', 'تُفْسِدُوا'],
  );

  // Also ensure planAudioChunks gives >= 1.2s overlap when cutting continuously active speech
  const plans = planAudioChunks([{ start: 0, end: 40 }], 40, 15, 20);
  assert.ok(plans.length >= 2);
  const forcedCutOverlap = plans[0].end - plans[1].start;
  assert.ok(forcedCutOverlap >= 1.19, `Expected forced-cut overlap >= 1.2s, got ${forcedCutOverlap}`);
});

test('Scenario 7: Leaked global timestamps in a chunk are normalized once (neither clamped to chunkEnd nor double-offset)', async () => {
  const chunkStart = 20.0;
  const chunkDur = 15.0;
  const leakedGlobalWords = [
    { text: 'بِسْمِ', start: 21.0, end: 22.0 },
    { text: 'اللَّهِ', start: 22.1, end: 23.2 },
    { text: 'الرَّحْمَٰنِ', start: 23.3, end: 24.6 },
  ];

  const norm = normalizeRawTimedWords(leakedGlobalWords, chunkDur, { chunkStartOffset: chunkStart });
  assert.equal(norm.length, 3);
  assert.ok(Math.abs(norm[0].start - 1.0) < 0.05, `Expected local start ~1.0s, got ${norm[0].start}`);
  assert.ok(Math.abs(norm[2].end - 4.6) < 0.05, `Expected local end ~4.6s, got ${norm[2].end}`);

  // And if a hook already returned global timestamps directly to mergeChunkedWordResults, do NOT double-add chunkStart
  const merged = await mergeChunkedWordResults(
    [
      {
        plan: { start: 0, end: 20, isSilenceCut: true },
        words: [{ index: 0, text: 'أَعُوذُ', start: 1.0, end: 2.0 }],
        text: 'أَعُوذُ',
      },
      {
        plan: { start: 20, end: 35, isSilenceCut: true },
        words: leakedGlobalWords.map((w, i) => ({ index: i, ...w })),
        text: 'بِسْمِ اللَّهِ الرَّحْمَٰنِ',
      },
    ],
    35,
  );
  assert.equal(merged.words.length, 4);
  assert.ok(merged.words[1].start >= 20.9 && merged.words[1].start <= 21.2, `Start should stay ~21.0s, got ${merged.words[1].start}`);
  assert.ok(merged.words[3].end <= 24.8, `End should stay ~24.6s, got ${merged.words[3].end}`);
});

test('Scenario 8: Quiet Quran recitation and mixed loud+quiet reciters are separated cleanly from pauses', () => {
  const duration = 12.0;
  const quietSamples = makePcmBuffer(duration);
  addNoiseBed(quietSamples, 0, duration, 0.0004);
  // Quiet recitation only (amplitude ~0.028) across two distinct intervals
  addVoicedSyllable(quietSamples, 0.6, 3.2, 0.028, 195);
  addVoicedSyllable(quietSamples, 5.2, 8.6, 0.026, 200);

  const quietVad = detectSpeechIntervalsFromPcmSamples(quietSamples, SR, duration);
  assert.equal(quietVad.intervals.length, 2, `Expected 2 quiet speech intervals, got ${JSON.stringify(quietVad.intervals)}`);
  assert.ok(Math.abs(quietVad.intervals[0].start - 0.6) < 0.2);
  assert.ok(Math.abs(quietVad.intervals[1].start - 5.2) < 0.2);

  // Mixed loud reciter (amplitude 0.68) followed by soft reciter (amplitude 0.045)
  const mixedSamples = makePcmBuffer(duration);
  addNoiseBed(mixedSamples, 0, duration, 0.0005);
  addVoicedSyllable(mixedSamples, 0.8, 3.4, 0.68, 220);
  addVoicedSyllable(mixedSamples, 5.6, 8.8, 0.045, 190);

  const mixedVad = detectSpeechIntervalsFromPcmSamples(mixedSamples, SR, duration);
  assert.equal(mixedVad.intervals.length, 2, `Expected both loud & soft intervals detected, got ${JSON.stringify(mixedVad.intervals)}`);
  assert.ok(mixedVad.intervals[1].end - mixedVad.intervals[1].start >= 2.6, 'Quiet reciter must not be clipped');
});

test('Scenario 9: Long sustained Arabic syllable (madd >= 2.6s) remains one continuous interval without splitting', () => {
  const duration = 6.0;
  const samples = makePcmBuffer(duration);
  addNoiseBed(samples, 0, duration, 0.001);
  // Sustained madd vowel with gentle vibrato for 3.2 seconds
  addVoicedSyllable(samples, 0.8, 4.0, 0.30, 190, 2.5);

  const vad = detectSpeechIntervalsFromPcmSamples(samples, SR, duration);
  assert.equal(vad.intervals.length, 1, `Sustained madd should remain 1 continuous interval, got ${JSON.stringify(vad.intervals)}`);
  assert.ok(vad.intervals[0].end - vad.intervals[0].start >= 2.9);
});

test('Scenario 10: Natural pauses between Ayahs (0.7s-1.2s) are preserved accurately without over-merging', () => {
  const duration = 12.0;
  const samples = makePcmBuffer(duration);
  addNoiseBed(samples, 0, duration, 0.001);
  addVoicedSyllable(samples, 0.5, 3.0, 0.35, 200);
  // Natural waqf stop: 0.9s silence
  addVoicedSyllable(samples, 3.9, 6.8, 0.33, 205);
  // Natural breath stop: 0.75s silence
  addVoicedSyllable(samples, 7.55, 10.6, 0.34, 210);

  const vad = detectSpeechIntervalsFromPcmSamples(samples, SR, duration);
  assert.equal(vad.intervals.length, 3, `Expected 3 Ayah intervals separated by natural pauses, got ${JSON.stringify(vad.intervals)}`);
  assert.ok(vad.intervals[1].start - vad.intervals[0].end >= 0.65);
  assert.ok(vad.intervals[2].start - vad.intervals[1].end >= 0.55);
});

test('Scenario 11: Healthy complete recording passes validation with zero redundant recovery retries', async () => {
  const duration = 12.0;
  const samples = makePcmBuffer(duration);
  addNoiseBed(samples, 0, duration, 0.001);
  const intervals = [
    { start: 0.6, end: 4.5 },
    { start: 5.8, end: 10.2 },
  ];
  for (const iv of intervals) addVoicedSyllable(samples, iv.start, iv.end, 0.35, 210);

  let recoveryCalled = false;
  const res = await transcribe('/nonexistent/healthy.wav', duration, {
    speechIntervals: intervals,
    pcmSamples: { samples, sampleRate: SR },
    sliceAndTranscribeChunk: async () => ({
      text: 'بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ الْحَمْدُ لِلَّهِ رَبِّ الْعَالَمِينَ',
      words: [
        { index: 0, text: 'بِسْمِ', start: 0.7, end: 1.5 },
        { index: 1, text: 'اللَّهِ', start: 1.6, end: 2.5 },
        { index: 2, text: 'الرَّحْمَٰنِ', start: 2.6, end: 3.5 },
        { index: 3, text: 'الرَّحِيمِ', start: 3.6, end: 4.4 },
        { index: 4, text: 'الْحَمْدُ', start: 5.9, end: 6.8 },
        { index: 5, text: 'لِلَّهِ', start: 6.9, end: 7.8 },
        { index: 6, text: 'رَبِّ', start: 7.9, end: 8.8 },
        { index: 7, text: 'الْعَالَمِينَ', start: 8.9, end: 10.1 },
      ],
    }),
    recoverRegion: async () => {
      recoveryCalled = true;
      return { words: [], text: '' };
    },
  });

  assert.equal(recoveryCalled, false);
  assert.equal(res.diagnostics?.recoveredRegionsCount, 0);
  assert.equal(res.diagnostics?.excludedFalsePositivesCount, 0);
  assert.equal(res.words.length, 8);
});
