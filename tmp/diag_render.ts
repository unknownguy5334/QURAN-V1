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
  const t0 = Date.now();
  const log = (msg: string) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);
  const quranIndex = await loadQuranIndex();
  const outRoot = '/app/applet/data/_repro_out';
  await fs.mkdir(outRoot, { recursive: true });

  const yasinSrc = '/app/applet/public/assets/aistudio/Quran-Video__2__a7cfc2bd.mp4';
  const yasinWav = path.join(outRoot, 'yasin.wav');
  await execFileAsync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', yasinSrc, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', yasinWav]);
  const yasinDur = 83.567;
  const yasinSpeech = await detectSpeechIntervals(yasinWav, yasinDur);
  log(`Yasin speech intervals: ${yasinSpeech.length}`);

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

  // Check tfWords mode as well as c16_l64
  const tfWordsPayload = buildTfPayload(yasinTimeline, yasinDur, quranIndex, 'tfWords');
  const { segments: matchedWords } = matchTajweedRecognitionToQuran(tfWordsPayload, quranIndex, yasinSpeech);
  log(`tfWords matched: ${matchedWords.length}`);
  if (matchedWords.length !== 12) {
    console.log('tfWords details:', matchedWords.map((m) => `${m.surah}:${m.ayah}[${m.verseWordStart}..${m.verseWordEnd}]`));
  }

  const tfStreamPayload = buildTfPayload(yasinTimeline, yasinDur, quranIndex, 'c16_l64');
  const { segments: matchedStream } = matchTajweedRecognitionToQuran(tfStreamPayload, quranIndex, yasinSpeech);
  log(`c16_l64 matched: ${matchedStream.length}`);

  const { segments: aligned } = await alignAndCrossValidateWithMfa({
    segments: matchedStream,
    quranIndex,
    wavPath: yasinWav,
    durationSec: yasinDur,
    speechIntervals: yasinSpeech,
  });
  log(`aligned ${aligned.length} segments`);

  const phrases43 = await segmentAyahsIntoPhrases(aligned, quranIndex, {
    useGemini: true,
    speechIntervals: yasinSpeech,
    translationAligner: alignQuranPhraseTranslationsWithGemini,
    renderWidth: 1280,
    renderHeight: 960,
  });
  log(`phrases43 count: ${phrases43.length}, integrity: ${validateStoredProjectSegments(phrases43, quranIndex).ok}`);

  const phrases916 = await segmentAyahsIntoPhrases(aligned, quranIndex, {
    useGemini: true,
    speechIntervals: yasinSpeech,
    translationAligner: alignQuranPhraseTranslationsWithGemini,
    renderWidth: 1080,
    renderHeight: 1920,
  });
  log(`phrases916 count: ${phrases916.length}, integrity: ${validateStoredProjectSegments(phrases916, quranIndex).ok}`);

  const out43 = path.join(outRoot, 'yasin_fixed_black43.mp4');
  const r43 = await renderQuranVideo({
    sourceVideo: yasinSrc,
    outputVideo: out43,
    duration: yasinDur,
    width: 1280,
    height: 960,
    backgroundMode: 'black-4-3',
    segments: phrases43,
  });
  const v43 = await validateRenderedProject({
    segments: phrases43,
    index: quranIndex,
    duration: yasinDur,
    renderSettings: r43.settings,
    renderWidth: r43.width,
    renderHeight: r43.height,
    layoutReportPath: path.join(outRoot, 'layout-43.json'),
    speechIntervals: yasinSpeech,
    outputVideoPath: out43,
  });
  log(`render 4:3 done: passed=${v43.passed} issues=${JSON.stringify(v43.issues)}`);

  const out916 = path.join(outRoot, 'yasin_fixed_916.mp4');
  const r916 = await renderQuranVideo({
    sourceVideo: yasinSrc,
    outputVideo: out916,
    duration: yasinDur,
    width: 1280,
    height: 960,
    backgroundMode: 'black',
    segments: phrases916,
  });
  const v916 = await validateRenderedProject({
    segments: phrases916,
    index: quranIndex,
    duration: yasinDur,
    renderSettings: r916.settings,
    renderWidth: r916.width,
    renderHeight: r916.height,
    layoutReportPath: path.join(outRoot, 'layout-916.json'),
    speechIntervals: yasinSpeech,
    outputVideoPath: out916,
  });
  log(`render 9:16 done: passed=${v916.passed} issues=${JSON.stringify(v916.issues)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
