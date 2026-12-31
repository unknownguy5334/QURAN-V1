import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadQuranIndex } from '/app/applet/server/src/quran.js';
import {
  matchTajweedRecognitionToQuran,
  uthmaniWordToPhonetic,
  type TajweedRecognitionInput,
} from '/app/applet/server/src/tajweed-quran-matcher.js';
import { alignAndCrossValidateWithMfa } from '/app/applet/server/src/alignment-cross-validator.js';
import { segmentAyahsIntoPhrases, validateStoredProjectSegments } from '/app/applet/server/src/quran-phrases.js';
import { alignQuranPhraseTranslationsWithGemini, detectSpeechIntervals } from '/app/applet/server/src/gemini.js';
import { renderQuranVideo, renderQuranTestClip } from '/app/applet/server/src/quran-render.js';
import { validateRenderedProject } from '/app/applet/server/src/validation.js';

const execFileAsync = promisify(execFile);

function displayWords(arabic: string): string[] {
  return arabic.trim().split(/\s+/).filter(Boolean);
}

type TimelineSlice = {
  ref: string;
  wStart: number;
  wEnd: number;
  tStart: number;
  tEnd: number;
  dropOpeningAlif?: boolean;
};

function buildTfPayload(
  timeline: TimelineSlice[],
  durationSec: number,
  quranIndex: Awaited<ReturnType<typeof loadQuranIndex>>,
  mode: 'c16_l64' | 'tfWords',
): TajweedRecognitionInput {
  const streamTokens: Array<{ name: string; firstMs: number; peakMs: number; lastMs: number; confidence: number }> = [];
  const wordEntries: TajweedRecognitionInput['words'] = [];

  for (const item of timeline) {
    const verse = quranIndex.byRef.get(item.ref)!;
    const words = displayWords(verse.arabic).slice(item.wStart, item.wEnd + 1);
    const wordPhonetics = words.map((w, wi) => {
      let ph = uthmaniWordToPhonetic(w).replace(/ن/g, (m, off, s) => (off < s.length - 1 ? 'ں' : m));
      if (item.dropOpeningAlif && wi === 0) ph = ph.replace(/^ء?[aiu]/, '');
      return ph;
    });

    const totalChars = Math.max(1, wordPhonetics.reduce((s, p) => s + p.length, 0));
    const spanMs = (item.tEnd - item.tStart) * 1000;
    let cursorMs = item.tStart * 1000;

    for (let wi = 0; wi < wordPhonetics.length; wi++) {
      const ph = wordPhonetics[wi];
      const wDurMs = (ph.length / totalChars) * spanMs;
      const wStartMs = Math.round(cursorMs);
      const wEndMs = Math.round(cursorMs + wDurMs - 5);
      const charParts: string[] = [];
      let p = 0;
      while (p < ph.length) {
        const two = ph.slice(p, p + 2);
        if (two === 'aa' || two === 'ii' || two === 'uu') {
          charParts.push(two);
          p += 2;
        } else {
          charParts.push(ph[p]);
          p += 1;
        }
      }
      const wTokens: typeof streamTokens = [];
      const step = Math.max(20, wDurMs / Math.max(1, charParts.length));
      for (let i = 0; i < charParts.length; i++) {
        const fMs = Math.round(cursorMs + i * step);
        const lMs = Math.round(cursorMs + (i + 1) * step - 4);
        const tok = {
          name: charParts[i],
          firstMs: fMs,
          peakMs: Math.round((fMs + lMs) / 2),
          lastMs: Math.max(fMs + 15, lMs),
          confidence: 0.90,
        };
        streamTokens.push(tok);
        wTokens.push(tok);
      }
      wordEntries.push({
        index: wordEntries.length,
        text: ph,
        firstMs: wStartMs,
        lastMs: Math.max(wStartMs + 30, wEndMs),
        confidence: 0.90,
        tokens: wTokens,
      });
      cursorMs += wDurMs;
    }
  }

  if (mode === 'c16_l64') {
    return {
      text: streamTokens.map((t) => t.name).join(' '),
      durationSec,
      modelVersion: '4.0.0',
      context: 'c16_l64',
      words: [{
        index: 0,
        text: streamTokens.map((t) => t.name).join(' '),
        firstMs: streamTokens[0].firstMs,
        lastMs: streamTokens[streamTokens.length - 1].lastMs,
        confidence: 0.90,
        tokens: streamTokens,
      }],
    };
  }

  return {
    text: wordEntries.map((w) => w.text).join(' '),
    durationSec,
    modelVersion: '4.0.0',
    context: 'word-level',
    words: wordEntries,
  };
}

async function main() {
  const quranIndex = await loadQuranIndex();
  const outRoot = '/app/applet/data/_repro_out';
  await fs.mkdir(outRoot, { recursive: true });

  // 1. Test Yasin 36:59-36:65 with REAL split pause inside 36:65 #2 (70.30..70.70s) in BOTH c16_l64 AND tfWords
  const projDir = '/app/applet/data/projects/8bdd990d95d54e85ba50d471824a5d84';
  const yasinProj = JSON.parse(await fs.readFile(path.join(projDir, 'project.json'), 'utf8'));
  const yasinSpeech = JSON.parse(await fs.readFile(path.join(projDir, 'speech-intervals.json'), 'utf8'));
  const yasinTimeline: TimelineSlice[] = [
    { ref: '36:59', wStart: 0, wEnd: 3, tStart: 0.44, tEnd: 6.66 },
    { ref: '36:59', wStart: 0, wEnd: 3, tStart: 7.00, tEnd: 12.16 },
    { ref: '36:60', wStart: 0, wEnd: 8, tStart: 12.32, tEnd: 21.56 },
    { ref: '36:60', wStart: 9, wEnd: 12, tStart: 22.02, tEnd: 26.74 },
    { ref: '36:61', wStart: 0, wEnd: 4, tStart: 27.14, tEnd: 32.34 },
    { ref: '36:62', wStart: 0, wEnd: 4, tStart: 32.68, tEnd: 37.14 },
    { ref: '36:62', wStart: 5, wEnd: 7, tStart: 37.50, tEnd: 40.96 },
    { ref: '36:63', wStart: 0, wEnd: 1, tStart: 41.24, tEnd: 43.84 },
    { ref: '36:63', wStart: 0, wEnd: 1, tStart: 44.32, tEnd: 47.20 },
    { ref: '36:63', wStart: 0, wEnd: 4, tStart: 47.54, tEnd: 53.14 },
    { ref: '36:64', wStart: 0, wEnd: 4, tStart: 53.46, tEnd: 58.76, dropOpeningAlif: true },
    { ref: '36:65', wStart: 0, wEnd: 3, tStart: 59.10, tEnd: 64.88 },
    { ref: '36:65', wStart: 0, wEnd: 3, tStart: 65.48, tEnd: 70.30 },
    { ref: '36:65', wStart: 4, wEnd: 7, tStart: 70.70, tEnd: 77.24 },
    { ref: '36:65', wStart: 6, wEnd: 10, tStart: 77.40, tEnd: 83.32 },
  ];

  for (const mode of ['c16_l64', 'tfWords'] as const) {
    const tfPayload = buildTfPayload(yasinTimeline, yasinProj.duration, quranIndex, mode);
    const { segments: matched } = matchTajweedRecognitionToQuran(tfPayload, quranIndex, yasinSpeech);
    console.log(`[Yasin ${mode}] matched ${matched.length} occurrences:`);
    for (const m of matched) {
      console.log(`  ${m.surah}:${m.ayah} [${m.verseWordStart}..${m.verseWordEnd}] ${m.start.toFixed(2)}..${m.end.toFixed(2)}s`);
    }
    assert.equal(matched[0].ayah, 59);
    assert.equal(matched[1].ayah, 59);
    assert.ok(matched.some((m) => m.ayah === 63 && m.verseWordStart === 0 && m.verseWordEnd === 1));
    assert.ok(matched.some((m) => m.ayah === 63 && m.verseWordStart === 0 && m.verseWordEnd === 4));
    assert.ok(matched.some((m) => m.ayah === 64));
    assert.ok(matched.some((m) => m.ayah === 65 && (m.verseWordEnd ?? 0) === 10));

    if (mode === 'c16_l64') {
      const { segments: aligned } = await alignAndCrossValidateWithMfa({
        segments: matched,
        quranIndex,
        wavPath: path.join(projDir, 'recitation.wav'),
        durationSec: yasinProj.duration,
        speechIntervals: yasinSpeech,
      });
      const phrases916 = await segmentAyahsIntoPhrases(aligned, quranIndex, {
        useGemini: true,
        speechIntervals: yasinSpeech,
        translationAligner: alignQuranPhraseTranslationsWithGemini,
        renderWidth: 1080,
        renderHeight: 1920,
      });
      assert.equal(validateStoredProjectSegments(phrases916, quranIndex).ok, true);
      const out916 = path.join(outRoot, 'yasin_fixed_9_16.mp4');
      const r916 = await renderQuranVideo({
        sourceVideo: path.join(projDir, 'source.mp4'),
        outputVideo: out916,
        duration: yasinProj.duration,
        width: yasinProj.sourceWidth,
        height: yasinProj.sourceHeight,
        backgroundMode: 'black',
        segments: phrases916,
        renderSettings: yasinProj.renderSettings,
      });
      const v916 = await validateRenderedProject({
        segments: phrases916,
        index: quranIndex,
        duration: yasinProj.duration,
        renderSettings: yasinProj.renderSettings,
        renderWidth: r916.width,
        renderHeight: r916.height,
        layoutReportPath: path.join(outRoot, 'layout-916.json'),
        speechIntervals: yasinSpeech,
        outputVideoPath: out916,
      });
      console.log('[Yasin 9:16 Validation]', v916);
      assert.equal(v916.passed, true, `Yasin 9:16 failed: ${v916.issues.join(' | ')}`);
    }
  }

  // 2. Test Qaf 50:29-30 real original-background clip (TikDownloader.io_7611977801360624918_7cab5b61.mp4)
  const qafSrc = '/app/applet/public/assets/aistudio/TikDownloader.io_7611977801360624918_7cab5b61.mp4';
  const qafWav = path.join(outRoot, 'qaf.wav');
  await execFileAsync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', qafSrc, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', qafWav]);
  const qafDur = 60.4;
  const qafSpeech = await detectSpeechIntervals(qafWav, qafDur);
  console.log('\n[Qaf Speech Intervals]', qafSpeech);

  // Use actual detected speech intervals from Qaf WAV to simulate TF output on Qaf 50:29-50:30
  const qafTimeline: TimelineSlice[] = [
    { ref: '50:29', wStart: 6, wEnd: 8, tStart: qafSpeech[0]?.start ?? 0.3, tEnd: qafSpeech[0]?.end ?? 5.2 },
    { ref: '50:29', wStart: 6, wEnd: 10, tStart: qafSpeech[1]?.start ?? 5.5, tEnd: qafSpeech[1]?.end ?? 11.4 },
    { ref: '50:30', wStart: 0, wEnd: 2, tStart: qafSpeech[2]?.start ?? 11.8, tEnd: qafSpeech[2]?.end ?? 16.5 },
    { ref: '50:30', wStart: 0, wEnd: 4, tStart: qafSpeech[3]?.start ?? 16.9, tEnd: qafSpeech[3]?.end ?? 22.8 },
    { ref: '50:30', wStart: 0, wEnd: 5, tStart: qafSpeech[4]?.start ?? 23.1, tEnd: qafSpeech[4]?.end ?? 30.8 },
    { ref: '50:30', wStart: 5, wEnd: 8, tStart: qafSpeech[5]?.start ?? 31.1, tEnd: qafSpeech[5]?.end ?? 38.4 },
    { ref: '50:30', wStart: 0, wEnd: 4, tStart: qafSpeech[6]?.start ?? 38.7, tEnd: qafSpeech[6]?.end ?? 43.8 },
    { ref: '50:30', wStart: 0, wEnd: 5, tStart: qafSpeech[7]?.start ?? 44.1, tEnd: qafSpeech[7]?.end ?? 50.8 },
    { ref: '50:30', wStart: 5, wEnd: 8, tStart: qafSpeech[8]?.start ?? 51.1, tEnd: qafSpeech[8]?.end ?? 59.5 },
  ];
  const qafTf = buildTfPayload(qafTimeline, qafDur, quranIndex, 'c16_l64');
  const { segments: qafMatched } = matchTajweedRecognitionToQuran(qafTf, quranIndex, qafSpeech);
  console.log(`[Qaf] matched ${qafMatched.length} occurrences:`);
  for (const m of qafMatched) {
    console.log(`  ${m.surah}:${m.ayah} [${m.verseWordStart}..${m.verseWordEnd}] ${m.start.toFixed(2)}..${m.end.toFixed(2)}s`);
  }
  const { segments: qafAligned } = await alignAndCrossValidateWithMfa({
    segments: qafMatched,
    quranIndex,
    wavPath: qafWav,
    durationSec: qafDur,
    speechIntervals: qafSpeech,
  });
  const qafPhrases = await segmentAyahsIntoPhrases(qafAligned, quranIndex, {
    useGemini: true,
    speechIntervals: qafSpeech,
    translationAligner: alignQuranPhraseTranslationsWithGemini,
    renderWidth: 846,
    renderHeight: 576,
  });
  console.log('[Qaf Integrity]', validateStoredProjectSegments(qafPhrases, quranIndex));
  for (let i = 0; i < qafPhrases.length; i++) {
    const p = qafPhrases[i];
    console.log(`  Q${i + 1} [${p.surah}:${p.ayah} w${p.verseWordStart}..${p.verseWordEnd}] ${p.start.toFixed(2)}..${p.end.toFixed(2)}s | AR=${p.arabic} | EN=${p.english}`);
  }
  const qafOrigOut = path.join(outRoot, 'qaf_original.mp4');
  const rOrig = await renderQuranVideo({
    sourceVideo: qafSrc,
    outputVideo: qafOrigOut,
    duration: qafDur,
    width: 846,
    height: 576,
    backgroundMode: 'original',
    segments: qafPhrases,
  });
  const vOrig = await validateRenderedProject({
    segments: qafPhrases,
    index: quranIndex,
    duration: qafDur,
    renderSettings: rOrig.settings,
    renderWidth: rOrig.width,
    renderHeight: rOrig.height,
    layoutReportPath: path.join(outRoot, 'layout-qaf-orig.json'),
    speechIntervals: qafSpeech,
    outputVideoPath: qafOrigOut,
  });
  console.log('[Qaf Original Validation]', vOrig);
  assert.equal(vOrig.passed, true, `Qaf Original failed: ${vOrig.issues.join(' | ')}`);

  // Also test renderQuranTestClip with clipStart=22 (midpoint seek sync check)
  const testClipOut = path.join(outRoot, 'qaf_test_clip.mp4');
  const clipRes = await renderQuranTestClip({
    sourceVideo: qafSrc,
    outputVideo: testClipOut,
    totalDuration: qafDur,
    width: 846,
    height: 576,
    clipStart: 22,
    clipDuration: 10,
    backgroundMode: 'original',
    segments: qafPhrases,
  });
  const { stdout: clipProbe } = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration:stream=codec_name,width,height,start_time,duration', '-of', 'json', testClipOut,
  ]);
  console.log('[Qaf Test Clip]', clipRes.width, 'x', clipRes.height, clipProbe);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
