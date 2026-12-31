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
import { alignQuranPhraseTranslationsWithGemini } from '/app/applet/server/src/gemini.js';
import { renderQuranVideo } from '/app/applet/server/src/quran-render.js';
import { validateRenderedProject } from '/app/applet/server/src/validation.js';

const execFileAsync = promisify(execFile);

function displayWords(arabic: string): string[] {
  return arabic.trim().split(/\s+/).filter(Boolean);
}

async function main() {
  const projDir = '/app/applet/data/projects/8bdd990d95d54e85ba50d471824a5d84';
  const projectJson = JSON.parse(await fs.readFile(path.join(projDir, 'project.json'), 'utf8'));
  const speechIntervals = JSON.parse(await fs.readFile(path.join(projDir, 'speech-intervals.json'), 'utf8'));
  const wavPath = path.join(projDir, 'recitation.wav');
  const sourcePath = path.join(projDir, 'source.mp4');
  const quranIndex = await loadQuranIndex();

  // Exact acoustic segments present in recitation.wav (verified by audio listening & VAD intervals):
  const timeline: Array<{ ref: string; wStart: number; wEnd: number; tStart: number; tEnd: number; dropOpeningAlif?: boolean }> = [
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
    { ref: '36:65', wStart: 0, wEnd: 7, tStart: 65.48, tEnd: 77.24 },
    { ref: '36:65', wStart: 6, wEnd: 10, tStart: 77.40, tEnd: 83.32 },
  ];

  // Build realistic TajweedFormer V4 c16_l64 stream (with ghunna U+06BA, no word bars, plus token-level timestamps)
  const streamTokens: Array<{ name: string; firstMs: number; peakMs: number; lastMs: number; confidence: number }> = [];
  for (const item of timeline) {
    const verse = quranIndex.byRef.get(item.ref)!;
    const words = displayWords(verse.arabic).slice(item.wStart, item.wEnd + 1);
    const charParts: string[] = [];
    for (let wi = 0; wi < words.length; wi++) {
      let ph = uthmaniWordToPhonetic(words[wi]).replace(/ن/g, (m, off, s) => (off < s.length - 1 ? 'ں' : m));
      if (item.dropOpeningAlif && wi === 0) ph = ph.replace(/^ء?[aiu]/, '');
      // Split phonetic string into TF stream tokens (aa/ii/uu or single chars)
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
    }
    const spanMs = (item.tEnd - item.tStart) * 1000;
    const step = spanMs / Math.max(1, charParts.length);
    for (let i = 0; i < charParts.length; i++) {
      const fMs = Math.round(item.tStart * 1000 + i * step);
      const lMs = Math.round(item.tStart * 1000 + (i + 1) * step - 5);
      streamTokens.push({
        name: charParts[i],
        firstMs: fMs,
        peakMs: Math.round((fMs + lMs) / 2),
        lastMs: Math.max(fMs + 20, lMs),
        confidence: 0.90,
      });
    }
  }

  const tfInput: TajweedRecognitionInput = {
    text: streamTokens.map((t) => t.name).join(' '),
    durationSec: projectJson.duration,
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

  console.log('--- STEP 1: matchTajweedRecognitionToQuran ---');
  const { segments: matched, diagnostics } = matchTajweedRecognitionToQuran(tfInput, quranIndex, speechIntervals);
  console.log('Diagnostics:', diagnostics);
  for (const m of matched) {
    console.log(`  ${m.surah}:${m.ayah} [${m.verseWordStart}..${m.verseWordEnd}] ${m.start.toFixed(2)}..${m.end.toFixed(2)}s (${m.wordTimings?.length || 0} hints)`);
  }

  console.log('\n--- STEP 2: alignAndCrossValidateWithMfa ---');
  const { segments: aligned, report } = await alignAndCrossValidateWithMfa({
    segments: matched,
    quranIndex,
    wavPath,
    durationSec: projectJson.duration,
    speechIntervals,
  });
  console.log('Alignment report:', report);
  for (const a of aligned) {
    console.log(`  ${a.surah}:${a.ayah} [${a.verseWordStart}..${a.verseWordEnd}] ${a.start.toFixed(3)}..${a.end.toFixed(3)}s`);
    for (const wt of a.wordTimings || []) {
      const wTxt = displayWords(quranIndex.byRef.get(`${a.surah}:${a.ayah}`)!.arabic)[wt.versePos];
      console.log(`    [${wt.versePos}] ${wTxt}: ${wt.start.toFixed(3)}..${wt.end.toFixed(3)}s`);
    }
  }

  console.log('\n--- STEP 3: segmentAyahsIntoPhrases (1280x960 + Gemini) ---');
  const phrases = await segmentAyahsIntoPhrases(aligned, quranIndex, {
    useGemini: true,
    speechIntervals,
    translationAligner: alignQuranPhraseTranslationsWithGemini,
    renderWidth: 1280,
    renderHeight: 960,
  });
  const integrity = validateStoredProjectSegments(phrases, quranIndex);
  console.log('Integrity:', integrity);
  for (let i = 0; i < phrases.length; i++) {
    const p = phrases[i];
    console.log(`  P${i + 1} [${p.surah}:${p.ayah} w${p.verseWordStart}..${p.verseWordEnd}] ${p.start.toFixed(3)}..${p.end.toFixed(3)}s (${(p.end - p.start).toFixed(2)}s)`);
    console.log(`    AR: ${p.arabic}`);
    console.log(`    EN: ${p.english}`);
  }

  await fs.mkdir('/app/applet/data/_repro_out', { recursive: true });
  const outMp4 = '/app/applet/data/_repro_out/yasin_fixed_black43.mp4';
  console.log('\n--- STEP 4: renderQuranVideo (black-4-3, exact renderSettings) ---');
  const rendered = await renderQuranVideo({
    sourceVideo: sourcePath,
    outputVideo: outMp4,
    duration: projectJson.duration,
    width: projectJson.sourceWidth,
    height: projectJson.sourceHeight,
    backgroundMode: 'black-4-3',
    segments: phrases,
    renderSettings: projectJson.renderSettings,
  });
  const validation = await validateRenderedProject({
    segments: phrases,
    index: quranIndex,
    duration: projectJson.duration,
    renderSettings: projectJson.renderSettings,
    renderWidth: rendered.width,
    renderHeight: rendered.height,
    layoutReportPath: '/app/applet/data/_repro_out/layout-report.json',
    speechIntervals,
    outputVideoPath: outMp4,
  });
  console.log('Render result:', rendered.width, 'x', rendered.height);
  console.log('Validation:', validation);
  const { stdout: probeOut } = await execFileAsync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration,size:stream=codec_name,width,height,start_time,duration',
    '-of', 'json', outMp4,
  ]);
  console.log('FFprobe:', probeOut);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
