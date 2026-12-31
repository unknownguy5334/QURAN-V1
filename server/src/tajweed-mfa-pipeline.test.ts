import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PROJECT_DIR, ROOT } from './config.js';
import { loadQuranIndex } from './quran.js';
import {
  matchTajweedRecognitionToQuran,
  phoneticToSkeleton,
  phoneticWordDistance,
  uthmaniWordToPhonetic,
  type TajweedRecognitionInput,
} from './tajweed-quran-matcher.js';
import { alignAndCrossValidateWithMfa } from './alignment-cross-validator.js';
import { alignUtterancesWithMfa, ensureMfaReady, isMfaRuntimeAvailable, shutdownMfaWorker } from './mfa-client.js';
import { segmentAyahsIntoPhrases, validateStoredProjectSegments } from './quran-phrases.js';

const execFileAsync = promisify(execFile);

after(() => {
  shutdownMfaWorker();
});

test('uthmaniWordToPhonetic converts Muqattaat and Uthmani Tajweed words to 38-token phonetic form', () => {
  assert.equal(uthmaniWordToPhonetic('الم'), 'ءaلiفلaaممiiم');
  assert.equal(uthmaniWordToPhonetic('قٓ'), 'قaaف');
  assert.equal(uthmaniWordToPhonetic('يسٓ'), 'يaaسiiن');

  const qSkel = phoneticToSkeleton(uthmaniWordToPhonetic('وَلَقَدۡ'));
  assert.equal(qSkel, 'ولقد');

  const tfSkel = phoneticToSkeleton('walaqad');
  // 'walaqad' without Arabic script check uses Arabic letters
  void tfSkel;
  assert.equal(phoneticToSkeleton('وaلaقaد'), 'ولقد');
  assert.ok(phoneticWordDistance('ولقد', 'ولقد') === 0);
  assert.ok(phoneticWordDistance('توسوس', 'توصوص') <= 0.35);
});

test('matchTajweedRecognitionToQuran identifies Surah Qaf 50:16-17, detects omissions, and preserves repeats', async () => {
  const quranIndex = await loadQuranIndex();

  const displayWordsOf = (arabic: string) =>
    arabic
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter((w) => /[\u0621-\u064A\u0671]/.test(w));

  const buildTfWordsFromRefs = (
    refs: string[],
    opts: { omitWordAt?: number; splitWord?: { idx: number; parts: string[] } } = {},
  ): TajweedRecognitionInput => {
    const words: TajweedRecognitionInput['words'] = [];
    let tMs = 500;
    let globalIdx = 0;
    for (const ref of refs) {
      const verse = quranIndex.byRef.get(ref);
      assert.ok(verse, `Missing verse ${ref}`);
      for (const uthmaniWord of displayWordsOf(verse.arabic)) {
        if (opts.omitWordAt === globalIdx) {
          globalIdx++;
          tMs += 650;
          continue;
        }
        const ph = uthmaniWordToPhonetic(uthmaniWord);
        if (opts.splitWord && opts.splitWord.idx === globalIdx) {
          for (const part of opts.splitWord.parts) {
            words.push({
              index: words.length,
              text: part,
              firstMs: tMs,
              lastMs: tMs + 280,
              confidence: 0.92,
            });
            tMs += 310;
          }
        } else {
          words.push({
            index: words.length,
            text: ph,
            firstMs: tMs,
            lastMs: tMs + 550,
            confidence: 0.95,
          });
          tMs += 640;
        }
        globalIdx++;
      }
      tMs += 400;
    }
    return {
      text: words.map((w) => w.text).join(' '),
      durationSec: (tMs + 500) / 1000,
      modelVersion: '4.0.3',
      words,
    };
  };

  // 1. Consecutive Ayahs with 2:1 TF word split on first token ('وa' + 'لaقaد')
  const qafInput = buildTfWordsFromRefs(['50:16', '50:17'], {
    splitWord: { idx: 0, parts: ['وa', 'لaقaد'] },
  });
  const res1 = matchTajweedRecognitionToQuran(qafInput, quranIndex);
  assert.equal(res1.segments.length, 2);
  assert.equal(res1.segments[0].surah, 50);
  assert.equal(res1.segments[0].ayah, 16);
  assert.equal(res1.segments[1].surah, 50);
  assert.equal(res1.segments[1].ayah, 17);
  assert.equal(res1.segments[0].verseWordStart, 0);

  // 2. Omitted word inside 50:16 is detected in diagnostics
  const omitInput = buildTfWordsFromRefs(['50:16'], { omitWordAt: 4 });
  const resOmit = matchTajweedRecognitionToQuran(omitInput, quranIndex);
  assert.equal(resOmit.segments.length, 1);
  assert.ok(resOmit.diagnostics.omittedWordsCount >= 1, 'Expected omitted word count >= 1');

  // 3. Repeated recitation of 50:16 produces 2 separate segments chronologically
  const repeatInput = buildTfWordsFromRefs(['50:16', '50:16']);
  const resRepeat = matchTajweedRecognitionToQuran(repeatInput, quranIndex);
  assert.equal(resRepeat.segments.length, 2, 'Repeated Ayah occurrences must remain separate chronological segments');
  assert.equal(resRepeat.segments[0].ayah, 16);
  assert.equal(resRepeat.segments[1].ayah, 16);
  assert.ok(resRepeat.diagnostics.repeatedSegmentsCount >= 1);
  assert.ok(resRepeat.segments[1].start > resRepeat.segments[0].end);

  // 4. Standalone Muqatta'at Ayah (36:1 يسٓ) and Muqatta'at opening Ayah (50:1 قٓ وَٱلْقُرْءَانِ ٱلْمَجِيدِ)
  const muqStandalone: TajweedRecognitionInput = {
    text: 'يaaسiiن',
    durationSec: 4,
    words: [{ index: 0, text: 'يaaسiiن', firstMs: 200, lastMs: 2800, confidence: 0.94 }],
  };
  const resMuq = matchTajweedRecognitionToQuran(muqStandalone, quranIndex);
  assert.equal(resMuq.segments.length, 1);
  assert.equal(resMuq.segments[0].surah, 36);
  assert.equal(resMuq.segments[0].ayah, 1);

  const qaf1Input = buildTfWordsFromRefs(['50:1']);
  const resQaf1 = matchTajweedRecognitionToQuran(qaf1Input, quranIndex);
  assert.equal(resQaf1.segments.length, 1);
  assert.equal(resQaf1.segments[0].surah, 50);
  assert.equal(resQaf1.segments[0].ayah, 1);

  // 5. Real TajweedFormer V4 c16_l64 schema: words.length === 1, space-separated tokens, no '|' word bars,
  // connected sandhi across ٱلْ, and U+06BA (ں) dotless noon ghunna in إنسان / من.
  const realStreamPhonemes = [
    'و', 'a', 'ل', 'a', 'ق', 'a', 'د', 'خ', 'a', 'ل', 'a', 'ق', 'ن', 'a', 'ل', 'ء', 'i', 'ں', 'س', 'aa', 'ن', 'a',
    'و', 'a', 'ن', 'a', 'ع', 'ل', 'a', 'م', 'u', 'م', 'aa', 'ت', 'u', 'و', 'a', 'س', 'و', 'i', 'س', 'u',
    'ب', 'i', 'ه', 'ii', 'ن', 'a', 'ف', 'س', 'u', 'ه', 'uu',
    'و', 'a', 'ن', 'a', 'ح', 'ن', 'u', 'ء', 'a', 'ق', 'ر', 'a', 'ب', 'u', 'ء', 'i', 'ل', 'a', 'ي', 'ه', 'i',
    'م', 'i', 'ں', 'ح', 'a', 'ب', 'ل', 'i', 'ل', 'و', 'a', 'ر', 'ii', 'د',
  ];
  const streamTokens = realStreamPhonemes.map((name, idx) => ({
    name,
    firstMs: 500 + idx * 140,
    peakMs: 560 + idx * 140,
    lastMs: 630 + idx * 140,
    confidence: 0.91,
  }));
  const streamInput: TajweedRecognitionInput = {
    text: realStreamPhonemes.join(' '),
    durationSec: 14,
    modelVersion: '4.0.0',
    context: 'c16_l64',
    words: [{
      index: 0,
      text: realStreamPhonemes.join(' '),
      firstMs: streamTokens[0].firstMs,
      lastMs: streamTokens[streamTokens.length - 1].lastMs,
      confidence: 0.91,
      tokens: streamTokens,
    }],
  };
  const resStream = matchTajweedRecognitionToQuran(streamInput, quranIndex);
  assert.equal(resStream.segments.length, 1);
  assert.equal(resStream.segments[0].surah, 50);
  assert.equal(resStream.segments[0].ayah, 16);
  assert.equal(resStream.segments[0].isAyahEnd, true);
});

test(
  'Real Quran-Lab/mfa-quran-hafs worker aligns real recitation audio and produces canonical synced phrases',
  { skip: !isMfaRuntimeAvailable() ? 'MFA Quran Hafs runtime/model files not installed on this machine' : false },
  async (t) => {
    const sampleVideo = path.join(ROOT, 'public/assets/aistudio/7563780799959436566_83cea34c.mp4');
    const exists = await fs.access(sampleVideo).then(() => true).catch(() => false);
    if (!exists) {
      t.skip(`Optional sample video not present at ${sampleVideo}`);
      return;
    }

    const mfaHealth = await ensureMfaReady();
    assert.equal(mfaHealth.ok, true);
    assert.equal(mfaHealth.modelLoaded, true);
    assert.ok((mfaHealth.dictionaryEntries || 0) >= 19000);

    const testId = `testmfa${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const testDir = path.join(PROJECT_DIR, testId);
    await fs.mkdir(testDir, { recursive: true });
    const wavPath = path.join(testDir, 'recitation_slice.wav');

    try {
      await execFileAsync('ffmpeg', [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', sampleVideo, '-t', '12.5',
        '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath,
      ]);

      const quranIndex = await loadQuranIndex();
      const verse50_16 = quranIndex.byRef.get('50:16')!;
      const uthmaniWords50_16 = verse50_16.arabic
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')
        .filter((w) => /[\u0621-\u064A\u0671]/.test(w));

      const rawMfa = await alignUtterancesWithMfa({
        wavPath,
        utterances: [{
          id: 'qaf_50_16',
          startSec: 0,
          endSec: 12.2,
          words: uthmaniWords50_16.map((w, i) => ({ text: w, versePos: i })),
        }],
      });

      assert.equal(rawMfa.ok, true);
      assert.equal(rawMfa.provider, 'mfa-quran-hafs');
      assert.equal(rawMfa.utterances.length, 1);
      const utt = rawMfa.utterances[0];
      assert.equal(utt.words.length, uthmaniWords50_16.length);
      assert.ok(utt.likelihoodPerFrame > -85, `Expected acoustic likelihoodPerFrame > -85, got ${utt.likelihoodPerFrame}`);
      for (let i = 0; i < utt.words.length; i++) {
        const w = utt.words[i];
        assert.ok(w.phones.length >= 1, `Word ${i} must include phoneme alignments`);
        assert.ok(w.end > w.start, `Word ${i} end (${w.end}) must exceed start (${w.start})`);
        if (i > 0) {
          assert.ok(w.start >= utt.words[i - 1].end - 0.002, `Word ${i} overlapped previous word`);
        }
      }

      const seedSegment = {
        id: '50:16:0.00',
        surah: 50,
        ayah: 16,
        start: 0.4,
        end: 11.8,
        arabic: verse50_16.arabic,
        english: verse50_16.english,
        confidence: 0.94,
        source: 'transcript-alignment' as const,
        verseWordStart: 0,
        verseWordEnd: uthmaniWords50_16.length - 1,
        wordTimings: utt.words.map((w, i) => ({
          versePos: i,
          start: Math.max(0, w.start),
          end: w.end,
          confidence: 0.92,
        })),
      };

      const { segments: aligned, report } = await alignAndCrossValidateWithMfa({
        segments: [seedSegment],
        quranIndex,
        wavPath,
        durationSec: 12.5,
        speechIntervals: [{ start: 0.3, end: 11.9 }],
      });

      assert.equal(report.provider, 'tajweedformer-v4+mfa-quran-hafs');
      assert.equal(report.alignedWordsCount, verse50_16.tokens.length);
      assert.equal(aligned.length, 1);
      assert.equal(aligned[0].alignmentProvider, 'tajweedformer-v4+mfa-quran-hafs');

      const phrases = await segmentAyahsIntoPhrases(aligned, quranIndex, {
        speechIntervals: [{ start: 0.3, end: 11.9 }],
      });
      assert.ok(phrases.length >= 1);
      const integrity = validateStoredProjectSegments(phrases, quranIndex);
      assert.equal(integrity.ok, true, integrity.reason);
    } finally {
      await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
    }
  },
);

test('alignAndCrossValidateWithMfa runs honest forced alignment & produces canonical synced phrases on Qaf 50:16 audio', async (t) => {
  const sampleVideo = path.join(ROOT, 'public/assets/aistudio/7563780799959436566_83cea34c.mp4');
  const exists = await fs.access(sampleVideo).then(() => true).catch(() => false);
  if (!exists) {
    t.skip(`Optional sample video not present at ${sampleVideo}`);
    return;
  }

  const testId = `testcv${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const testDir = path.join(PROJECT_DIR, testId);
  await fs.mkdir(testDir, { recursive: true });
  const wavPath = path.join(testDir, 'recitation_slice.wav');

  try {
    await execFileAsync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', sampleVideo, '-t', '12.5',
      '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wavPath,
    ]);

    const quranIndex = await loadQuranIndex();
    const verse50_16 = quranIndex.byRef.get('50:16')!;
    const uthmaniWords50_16 = verse50_16.arabic
      .replace(/\s+/g, ' ')
      .trim()
      .split(' ')
      .filter((w) => /[\u0621-\u064A\u0671]/.test(w));

    const spanStart = 0.4;
    const spanEnd = 11.8;
    const step = (spanEnd - spanStart) / uthmaniWords50_16.length;
    const seedSegment = {
      id: '50:16:0.00',
      surah: 50,
      ayah: 16,
      start: spanStart,
      end: spanEnd,
      arabic: verse50_16.arabic,
      english: verse50_16.english,
      confidence: 0.92,
      source: 'transcript-alignment' as const,
      verseWordStart: 0,
      verseWordEnd: uthmaniWords50_16.length - 1,
      wordTimings: uthmaniWords50_16.map((_w, i) => ({
        versePos: i,
        start: Number((spanStart + i * step).toFixed(3)),
        end: Number((spanStart + (i + 1) * step).toFixed(3)),
        confidence: 0.90,
      })),
    };

    const { segments: aligned, report } = await alignAndCrossValidateWithMfa({
      segments: [seedSegment],
      quranIndex,
      wavPath,
      durationSec: 12.5,
      speechIntervals: [{ start: 0.3, end: 11.9 }],
    });

    const expectedProvider = isMfaRuntimeAvailable()
      ? 'tajweedformer-v4+mfa-quran-hafs'
      : 'tajweedformer-v4+local-phonetic-viterbi-v1';
    assert.equal(report.provider, expectedProvider);
    assert.equal(report.alignedWordsCount, uthmaniWords50_16.length);
    assert.equal(aligned.length, 1);
    assert.equal(aligned[0].alignmentProvider, expectedProvider);
    assert.ok((aligned[0].wordTimings?.length || 0) === uthmaniWords50_16.length);
    for (let i = 0; i < aligned[0].wordTimings!.length; i++) {
      const w = aligned[0].wordTimings![i];
      assert.ok(w.end > w.start, `Word ${i} must have positive duration`);
      if (i > 0) {
        assert.ok(w.start >= aligned[0].wordTimings![i - 1].end - 0.002, `Word ${i} overlapped previous word`);
      }
    }

    const phrases = await segmentAyahsIntoPhrases(aligned, quranIndex, {
      speechIntervals: [{ start: 0.3, end: 11.9 }],
    });
    assert.ok(phrases.length >= 1);
    const integrity = validateStoredProjectSegments(phrases, quranIndex);
    assert.equal(integrity.ok, true, integrity.reason);
  } finally {
    await fs.rm(testDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Partial opening-phrase repetition passes integrity validation while skipped word slices still fail', async () => {
  const quranIndex = await loadQuranIndex();
  const verse = quranIndex.byRef.get('36:65')!;
  const words = verse.arabic.split(/\s+/);
  const partialArabic = words.slice(0, 4).join(' ');

  const repeatedOk = validateStoredProjectSegments([
    {
      id: '36:65:repeat-1',
      surah: 36,
      ayah: 65,
      start: 59.32,
      end: 63.54,
      arabic: partialArabic,
      english: 'On this Day We will seal their mouths,',
      confidence: 0.9,
      source: 'transcript-alignment',
      verseWordStart: 0,
      verseWordEnd: 3,
      isAyahEnd: false,
    },
    {
      id: '36:65:repeat-2',
      surah: 36,
      ayah: 65,
      start: 65.64,
      end: 83.44,
      arabic: verse.arabic,
      english: verse.english,
      confidence: 0.9,
      source: 'transcript-alignment',
      verseWordStart: 0,
      verseWordEnd: words.length - 1,
      isAyahEnd: true,
    },
  ], quranIndex);
  assert.equal(repeatedOk.ok, true, repeatedOk.reason);

  const skippedRejected = validateStoredProjectSegments([
    {
      id: '36:65:skip-1',
      surah: 36,
      ayah: 65,
      start: 59.32,
      end: 62.0,
      arabic: words.slice(0, 3).join(' '),
      english: 'On this Day We will seal',
      confidence: 0.9,
      source: 'transcript-alignment',
      verseWordStart: 0,
      verseWordEnd: 2,
      isAyahEnd: false,
    },
    {
      id: '36:65:skip-2',
      surah: 36,
      ayah: 65,
      start: 63.0,
      end: 83.44,
      arabic: words.slice(5).join(' '),
      english: 'their hands will speak to Us,',
      confidence: 0.9,
      source: 'transcript-alignment',
      verseWordStart: 5,
      verseWordEnd: words.length - 1,
      isAyahEnd: true,
    },
  ], quranIndex);
  assert.equal(skippedRejected.ok, false);
  assert.match(skippedRejected.reason || '', /non-contiguous word slice/);
});

