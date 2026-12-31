import fs from 'node:fs/promises';

export type PhoneticStateKind = 'sil' | 'fric' | 'son' | 'vowel' | 'madd';

export interface PhoneticStateSpec {
  wordIndex: number; // -1 for inter-word / boundary silence
  kind: PhoneticStateKind;
  minFrames: number;
  softMaxFrames: number;
  maxFrames: number;
  selfStayPenalty: number;
  excessPenalty: number;
}

export interface AcousticFrame {
  index: number;
  timeSec: number;
  rmsDb: number;
  subBassDb: number;
  f1Db: number;
  f2Db: number;
  fricDb: number;
  voiceDb: number;
  voicing: number;
  spectralFlux: number;
  zcr: number;
  speechProb: number;
}

export interface AcousticFrameSequence {
  sampleRate: number;
  hopSec: number;
  durationSec: number;
  noiseRmsDb: number;
  noiseVoiceDb: number;
  noiseFricDb: number;
  speechMedianDb: number;
  frames: AcousticFrame[];
}

export interface ForceAlignWordInput {
  text: string;
  canonicalArabic?: string;
  isPhraseFinal?: boolean;
  hintStart?: number;
  hintEnd?: number;
}

export interface ForceAlignedWord {
  wordIndex: number;
  text: string;
  start: number;
  end: number;
  confidence: number;
  acousticSnrDb: number;
  voicedRatio: number;
  lowConfidence: boolean;
}

export interface ForceAlignResult {
  words: ForceAlignedWord[];
  overallConfidence: number;
  speechStartSec: number;
  speechEndSec: number;
  uncertainWordIndices: number[];
  provider: 'local-phonetic-viterbi-v1';
  reason?: string;
}

export async function readPcmWavSamples(wavPath: string): Promise<{
  samples: Int16Array;
  sampleRate: number;
  durationSec: number;
}> {
  const buf = await fs.readFile(wavPath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error(`Invalid WAV file: ${wavPath}`);
  }
  let sampleRate = 16000;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = 44;
  let dataSize = buf.length - 44;

  let offset = 12;
  while (offset + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', offset, offset + 4);
    const chunkSize = buf.readUInt32LE(offset + 4);
    if (chunkId === 'fmt ' && offset + 24 <= buf.length) {
      channels = buf.readUInt16LE(offset + 10);
      sampleRate = buf.readUInt32LE(offset + 12);
      bitsPerSample = buf.readUInt16LE(offset + 22);
    } else if (chunkId === 'data') {
      dataOffset = offset + 8;
      dataSize = Math.min(chunkSize, buf.length - dataOffset);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (bitsPerSample !== 16) {
    throw new Error(`Unsupported WAV bit depth (${bitsPerSample}); expected 16-bit PCM.`);
  }
  const totalFrames = Math.floor(dataSize / (2 * Math.max(1, channels)));
  const samples = new Int16Array(totalFrames);
  if (channels === 1 && (buf.byteOffset + dataOffset) % 2 === 0) {
    const view = new Int16Array(buf.buffer, buf.byteOffset + dataOffset, totalFrames);
    samples.set(view);
  } else {
    for (let i = 0; i < totalFrames; i++) {
      let acc = 0;
      for (let c = 0; c < channels; c++) {
        acc += buf.readInt16LE(dataOffset + (i * channels + c) * 2);
      }
      samples[i] = Math.round(acc / channels);
    }
  }
  return {
    samples,
    sampleRate,
    durationSec: totalFrames / Math.max(1, sampleRate),
  };
}

function fft512InPlace(re: Float64Array, im: Float64Array): void {
  const n = 512;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang);
    const wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let curRe = 1;
      let curIm = 0;
      const half = len >> 1;
      for (let j = 0; j < half; j++) {
        const idxA = i + j;
        const idxB = idxA + half;
        const vRe = re[idxB] * curRe - im[idxB] * curIm;
        const vIm = re[idxB] * curIm + im[idxB] * curRe;
        re[idxB] = re[idxA] - vRe;
        im[idxB] = im[idxA] - vIm;
        re[idxA] += vRe;
        im[idxA] += vIm;
        const nextRe = curRe * wRe - curIm * wIm;
        curIm = curRe * wIm + curIm * wRe;
        curRe = nextRe;
      }
    }
  }
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = clamp(Math.floor(sorted.length * p), 0, sorted.length - 1);
  return sorted[idx];
}

export interface AcousticNoiseBaseline {
  noiseRmsDb: number;
  noiseVoiceDb: number;
  noiseFricDb: number;
  speechMedianDb?: number;
  speechMedianRmsDb?: number;
}

export interface ForceAlignOptions {
  speechIntervals?: Array<{ start: number; end: number }>;
}

export function extractAcousticFramesFromPcm(
  samples: Int16Array,
  sampleRate = 16000,
  noiseBaseline?: AcousticNoiseBaseline,
): AcousticFrameSequence {
  const sr = Math.max(8000, sampleRate);
  const hopSamples = Math.max(80, Math.round(sr * 0.01)); // 10ms hop
  const winSamples = Math.min(512, Math.max(160, Math.round(sr * 0.025))); // 25ms window
  const hopSec = hopSamples / sr;
  const durationSec = samples.length / sr;

  const hann = new Float64Array(winSamples);
  for (let i = 0; i < winSamples; i++) {
    hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / Math.max(1, winSamples - 1)));
  }

  const hzPerBin = sr / 512;
  const bSubLo = Math.max(1, Math.round(60 / hzPerBin));
  const bSubHi = Math.max(bSubLo, Math.round(220 / hzPerBin));
  const bF1Lo = Math.max(1, Math.round(250 / hzPerBin));
  const bF1Hi = Math.max(bF1Lo, Math.round(950 / hzPerBin));
  const bF2Lo = bF1Hi + 1;
  const bF2Hi = Math.max(bF2Lo, Math.round(2650 / hzPerBin));
  const bFricLo = Math.max(bF2Hi + 1, Math.round(2800 / hzPerBin));
  const bFricHi = Math.min(255, Math.max(bFricLo, Math.round(7600 / hzPerBin)));

  const lagMin = Math.max(16, Math.round(sr / 420));
  const lagMax = Math.min(winSamples - 32, Math.round(sr / 75));

  const re = new Float64Array(512);
  const im = new Float64Array(512);
  const prevLogBand = new Float64Array(24);
  let hasPrevBand = false;

  const rawFrames: AcousticFrame[] = [];
  let frameIndex = 0;

  for (let pos = 0; pos + winSamples <= samples.length; pos += hopSamples) {
    re.fill(0);
    im.fill(0);

    let energySum = 0;
    let zc = 0;
    let prevSign = samples[pos] >= 0;

    for (let i = 0; i < winSamples; i++) {
      const s = samples[pos + i] / 32768;
      energySum += s * s;
      const sign = samples[pos + i] >= 0;
      if (i > 0 && sign !== prevSign) zc++;
      prevSign = sign;
      re[i] = s * hann[i];
    }

    const rms = Math.sqrt(energySum / winSamples);
    const rmsDb = 20 * Math.log10(rms + 1e-9);

    fft512InPlace(re, im);

    let eSub = 0;
    let eF1 = 0;
    let eF2 = 0;
    let eFric = 0;
    for (let k = bSubLo; k <= bSubHi; k++) eSub += re[k] * re[k] + im[k] * im[k];
    for (let k = bF1Lo; k <= bF1Hi; k++) eF1 += re[k] * re[k] + im[k] * im[k];
    for (let k = bF2Lo; k <= bF2Hi; k++) eF2 += re[k] * re[k] + im[k] * im[k];
    for (let k = bFricLo; k <= bFricHi; k++) eFric += re[k] * re[k] + im[k] * im[k];

    const subBassDb = 10 * Math.log10(eSub / Math.max(1, bSubHi - bSubLo + 1) + 1e-12);
    const f1Db = 10 * Math.log10(eF1 / Math.max(1, bF1Hi - bF1Lo + 1) + 1e-12);
    const f2Db = 10 * Math.log10(eF2 / Math.max(1, bF2Hi - bF2Lo + 1) + 1e-12);
    const fricDb = 10 * Math.log10(eFric / Math.max(1, bFricHi - bFricLo + 1) + 1e-12);
    const voiceDb = 10 * Math.log10((eF1 + eF2) / Math.max(1, bF2Hi - bF1Lo + 1) + 1e-12);

    // Spectral flux across 24 log-spaced sub-bands (250Hz .. 7200Hz)
    let flux = 0;
    for (let b = 0; b < 24; b++) {
      const k0 = Math.max(bF1Lo, Math.floor(bF1Lo + ((bFricHi - bF1Lo) * b) / 24));
      const k1 = Math.min(bFricHi, Math.max(k0, Math.floor(bF1Lo + ((bFricHi - bF1Lo) * (b + 1)) / 24) - 1));
      let bandE = 0;
      for (let k = k0; k <= k1; k++) bandE += re[k] * re[k] + im[k] * im[k];
      const logE = Math.log10(bandE / Math.max(1, k1 - k0 + 1) + 1e-10);
      if (hasPrevBand && logE > prevLogBand[b]) {
        flux += logE - prevLogBand[b];
      }
      prevLogBand[b] = logE;
    }
    hasPrevBand = true;

    // Normalized pitch autocorrelation for harmonicity / voicing
    let voicing = 0;
    if (rms > 0.0008 && lagMax > lagMin) {
      let bestCorr = 0;
      const checkLen = winSamples - lagMax;
      if (checkLen > 32) {
        for (let lag = lagMin; lag <= lagMax; lag += 2) {
          let num = 0;
          let eA = 0;
          let eB = 0;
          for (let i = 0; i < checkLen; i++) {
            const a = samples[pos + i] / 32768;
            const b = samples[pos + i + lag] / 32768;
            num += a * b;
            eA += a * a;
            eB += b * b;
          }
          const denom = Math.sqrt(eA * eB + 1e-12);
          const corr = num / denom;
          if (corr > bestCorr) bestCorr = corr;
        }
      }
      voicing = clamp(bestCorr, 0, 1);
    }

    rawFrames.push({
      index: frameIndex++,
      timeSec: (pos + winSamples * 0.5) / sr,
      rmsDb,
      subBassDb,
      f1Db,
      f2Db,
      fricDb,
      voiceDb,
      voicing,
      spectralFlux: flux,
      zcr: zc / Math.max(1, winSamples - 1),
      speechProb: 0,
    });
  }

  if (!rawFrames.length) {
    return {
      sampleRate: sr,
      hopSec,
      durationSec,
      noiseRmsDb: -60,
      noiseVoiceDb: -60,
      noiseFricDb: -60,
      speechMedianDb: -60,
      frames: [],
    };
  }

  const sortedRms = rawFrames.map((f) => f.rmsDb).sort((a, b) => a - b);
  const sortedVoice = rawFrames.map((f) => f.voiceDb).sort((a, b) => a - b);
  const sortedFric = rawFrames.map((f) => f.fricDb).sort((a, b) => a - b);

  // Use 6th percentile so densely voiced recitation windows (without long silence pads)
  // still estimate quiet breath/inter-syllable background rather than sustained speech,
  // and clamp to optional global baseline when available.
  const localNoiseRms = percentile(sortedRms, 0.06);
  const localNoiseVoice = percentile(sortedVoice, 0.06);
  const localNoiseFric = percentile(sortedFric, 0.06);

  const speechMedianDb = percentile(sortedVoice, 0.72);
  const speechMedianRmsDb = percentile(sortedRms, 0.72);
  const speechRefVoiceDb = noiseBaseline?.speechMedianDb !== undefined
    ? Math.max(speechMedianDb, noiseBaseline.speechMedianDb - 3)
    : speechMedianDb;
  const speechRefRmsDb = noiseBaseline?.speechMedianRmsDb !== undefined
    ? Math.max(speechMedianRmsDb, noiseBaseline.speechMedianRmsDb - 3)
    : speechMedianRmsDb;

  // Anchor background floor using global noise when available, without letting an isolated -30dB zero
  // pocket drop the effective voice floor far below typical recitation energy and inflate breath tails.
  const rawNoiseVoice = noiseBaseline ? Math.min(localNoiseVoice, noiseBaseline.noiseVoiceDb) : localNoiseVoice;
  const noiseVoiceDb = Math.max(rawNoiseVoice, speechRefVoiceDb - 24);
  const noiseRmsDb = Math.max(
    noiseBaseline ? Math.min(localNoiseRms, noiseBaseline.noiseRmsDb) : localNoiseRms,
    speechRefRmsDb - 24,
  );
  const noiseFricDb = noiseBaseline ? Math.min(localNoiseFric, noiseBaseline.noiseFricDb) : localNoiseFric;

  const voiceDynamic = Math.max(4, percentile(sortedVoice, 0.92) - noiseVoiceDb);
  const fricDynamic = Math.max(4, percentile(sortedFric, 0.92) - noiseFricDb);

  for (const frame of rawFrames) {
    const voiceSnr = frame.voiceDb - noiseVoiceDb;
    const fricSnr = frame.fricDb - noiseFricDb;
    const rmsSnr = frame.rmsDb - noiseRmsDb;
    const subBassPenalty = Math.max(0, frame.subBassDb - frame.voiceDb - 8) * 0.08;

    const voiceTerm = clamp((voiceSnr - 3.6) / Math.max(4.5, voiceDynamic * 0.55), 0, 1);
    const isLowEnergyBreathDip =
      frame.voiceDb < speechRefVoiceDb - 11.5
      && frame.rmsDb < speechRefRmsDb - 7.5
      && frame.voicing < 0.48;
    const fricScale = isLowEnergyBreathDip ? 0.25 : 0.85;
    const fricTerm =
      frame.zcr >= 0.14 && frame.voicing < 0.55
        ? clamp((fricSnr - 4.5) / Math.max(5.0, fricDynamic * 0.55), 0, 1) * fricScale
        : 0;
    const harmonicBoost = frame.voicing >= 0.44 && voiceSnr >= 2.8 && !isLowEnergyBreathDip
      ? (frame.voicing - 0.35) * 0.45
      : 0;
    const rmsGate = !isLowEnergyBreathDip && (rmsSnr >= 2.8 || voiceSnr >= 3.8 || fricSnr >= 5.5) ? 1 : 0.25;

    frame.speechProb = clamp(
      (Math.max(voiceTerm, fricTerm) + harmonicBoost - subBassPenalty) * rmsGate,
      0.01,
      0.99,
    );
  }

  return {
    sampleRate: sr,
    hopSec,
    durationSec,
    noiseRmsDb,
    noiseVoiceDb,
    noiseFricDb,
    speechMedianDb,
    frames: rawFrames,
  };
}

const FRICATIVE_CHARS = new Set(['ت', 'ث', 'ح', 'خ', 'س', 'ش', 'ص', 'ط', 'ف', 'ق', 'ك', 'ه', 'ة']);
const SONORANT_CHARS = new Set(['ب', 'ج', 'د', 'ذ', 'ر', 'ز', 'ض', 'ظ', 'ع', 'غ', 'ل', 'م', 'ن', 'ء', 'أ', 'إ', 'ؤ', 'ئ']);
const MADD_LETTERS = new Set(['ا', 'آ', 'ى', 'و', 'ي', 'ٱ']);
const SHORT_VOWEL_MARKS = new Set(['\u064E', '\u064F', '\u0650', '\u064B', '\u064C', '\u064D']);
const SHADDA = '\u0651';
const SUKOON = '\u0652';
const DAGGER_ALEF = '\u0670';
const MADDAH_ABOVE = '\u0653';
const WAQF_MARKS_RE = /[\u06D6-\u06DC\u06DF]/;

function stripNonArabicLettersAndMarks(word: string): string {
  return word
    .normalize('NFKC')
    .replace(/[\u06D6-\u06ED\u0640\u0610-\u061A\u0660-\u0669\u06F0-\u06F9.,!?;:"'()\[\]{}«»ـ]/g, '')
    .trim();
}

function hasFinalMaddOrAridSukoon(cleanWord: string): boolean {
  // Base consonants/madd letters (keep dagger alef \u0670 and maddah \u0653 as madd markers, strip harakat/sukun/shadda/tanwin)
  const base = Array.from(cleanWord).filter((ch) => !/[\u064B-\u0652\u0654-\u065F]/.test(ch));
  if (!base.length) return false;
  const last = base[base.length - 1];
  if (MADD_LETTERS.has(last) || last === DAGGER_ALEF || last === MADDAH_ABOVE) return true;
  if (base.length >= 2) {
    const prev = base[base.length - 2];
    if (MADD_LETTERS.has(prev) || prev === DAGGER_ALEF || prev === MADDAH_ABOVE) return true;
  }
  return false;
}

function isFinalSyllableIndex(chars: string[], idx: number): boolean {
  let trailingLetters = 0;
  for (let j = idx + 1; j < chars.length; j++) {
    const ch = chars[j];
    if (MADD_LETTERS.has(ch) || ch === DAGGER_ALEF || ch === MADDAH_ABOVE) return false;
    if (/[\u064B-\u065F\u0670\u06D6-\u06ED\u08D3-\u08FF]/.test(ch)) continue;
    trailingLetters++;
    if (trailingLetters > 1) return false;
  }
  return true;
}

export function buildArabicWordPhoneticStates(
  word: string,
  wordIndex: number,
  options: { isPhraseFinal?: boolean } = {},
): PhoneticStateSpec[] {
  const hasWaqf = WAQF_MARKS_RE.test(word);
  const canPauseHold = Boolean(options.isPhraseFinal || hasWaqf);
  const clean = stripNonArabicLettersAndMarks(word);
  if (!clean) {
    return [{
      wordIndex,
      kind: 'vowel',
      minFrames: 3,
      softMaxFrames: 25,
      maxFrames: 120,
      selfStayPenalty: 0.02,
      excessPenalty: 0.25,
    }];
  }

  const chars = Array.from(clean);
  const rawStates: PhoneticStateSpec[] = [];
  let wordHasExtendedFinalMadd = false;

  const pushState = (
    kind: PhoneticStateKind,
    minFrames: number,
    softMaxFrames: number,
    maxFrames: number,
    selfStayPenalty: number,
    excessPenalty: number,
  ) => {
    const prev = rawStates[rawStates.length - 1];
    if (prev && prev.kind === kind && kind !== 'madd') {
      prev.minFrames = Math.min(8, prev.minFrames + Math.max(1, Math.floor(minFrames * 0.6)));
      prev.softMaxFrames = Math.min(120, prev.softMaxFrames + Math.round(softMaxFrames * 0.6));
      prev.maxFrames = Math.min(600, prev.maxFrames + maxFrames);
      prev.excessPenalty = Math.min(prev.excessPenalty, excessPenalty);
      return;
    }
    rawStates.push({ wordIndex, kind, minFrames, softMaxFrames, maxFrames, selfStayPenalty, excessPenalty });
  };

  let letterCount = 0;
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next1 = chars[i + 1] || '';
    const next2 = chars[i + 2] || '';
    const hasShadda = next1 === SHADDA || next2 === SHADDA;
    const hasSukoon = next1 === SUKOON || next2 === SUKOON;
    const hasMaddah = next1 === MADDAH_ABOVE || next2 === MADDAH_ABOVE;
    const hasDagger = next1 === DAGGER_ALEF || next2 === DAGGER_ALEF;

    if (SHORT_VOWEL_MARKS.has(ch)) {
      if (!rawStates.length || rawStates[rawStates.length - 1].kind !== 'vowel') {
        pushState('vowel', 2, 18, 42, 0.04, 0.28);
      }
      continue;
    }
    if (ch === DAGGER_ALEF || ch === MADDAH_ABOVE) {
      const isFinalSyll = isFinalSyllableIndex(chars, i);
      const isExtended = hasMaddah || (canPauseHold && isFinalSyll);
      if (isExtended && canPauseHold && isFinalSyll) wordHasExtendedFinalMadd = true;
      const longCap = hasMaddah ? 220 : isExtended ? (options.isPhraseFinal ? 190 : 150) : 48;
      const hardCap = hasMaddah ? 400 : isExtended ? (options.isPhraseFinal ? 360 : 280) : 95;
      pushState('madd', 6, longCap, hardCap, isExtended ? 0.004 : 0.015, isExtended ? 0.025 : 0.20);
      continue;
    }
    if (ch === SHADDA || ch === SUKOON || /[\u064B-\u065F]/.test(ch)) {
      continue;
    }

    letterCount++;
    const isInitial = letterCount === 1;
    const isFinalLetter = i >= chars.length - 2;
    const isFinalSyll = isFinalSyllableIndex(chars, i);

    if (FRICATIVE_CHARS.has(ch)) {
      pushState('fric', hasShadda ? 4 : 2, hasShadda ? 22 : 14, hasShadda ? 42 : 30, 0.06, 0.30);
      if (hasDagger || hasMaddah) {
        const isExtended = hasMaddah || (canPauseHold && isFinalSyll);
        if (isExtended && canPauseHold && isFinalSyll) wordHasExtendedFinalMadd = true;
        pushState(
          'madd',
          6,
          hasMaddah ? 220 : isExtended ? (options.isPhraseFinal ? 190 : 150) : 48,
          hasMaddah ? 400 : isExtended ? (options.isPhraseFinal ? 360 : 280) : 95,
          isExtended ? 0.004 : 0.015,
          isExtended ? 0.025 : 0.20,
        );
      } else if (!hasSukoon && !SHORT_VOWEL_MARKS.has(next1)) {
        pushState('vowel', 2, 16, 36, 0.04, 0.28);
      }
    } else if (MADD_LETTERS.has(ch)) {
      const prevKind = rawStates[rawStates.length - 1]?.kind;
      const followedByShortVowel = SHORT_VOWEL_MARKS.has(next1) || (hasShadda && SHORT_VOWEL_MARKS.has(next2));
      if ((ch === 'و' || ch === 'ي') && (isInitial || followedByShortVowel)) {
        pushState('son', hasShadda ? 4 : 2, hasShadda ? 24 : 16, hasShadda ? 45 : 34, 0.05, 0.28);
        if (followedByShortVowel) {
          pushState('vowel', 2, 16, 36, 0.04, 0.28);
        }
      } else if (ch === 'ٱ' && isInitial) {
        pushState('vowel', 1, 10, 24, 0.05, 0.28);
      } else if (hasMaddah || prevKind === 'vowel' || prevKind === 'fric' || prevKind === 'son' || letterCount <= 2) {
        const isExtendedMadd = hasMaddah || (canPauseHold && isFinalSyll);
        if (isExtendedMadd && canPauseHold && isFinalSyll) wordHasExtendedFinalMadd = true;
        const softCap = hasMaddah ? 220 : isExtendedMadd ? (options.isPhraseFinal ? 190 : 150) : 42;
        const hardCap = hasMaddah ? 400 : isExtendedMadd ? (options.isPhraseFinal ? 360 : 280) : 88;
        pushState('madd', hasMaddah ? 8 : 5, softCap, hardCap, isExtendedMadd ? 0.004 : 0.015, isExtendedMadd ? 0.025 : 0.20);
      } else {
        pushState('madd', 4, 42, 88, 0.015, 0.20);
      }
    } else if (SONORANT_CHARS.has(ch)) {
      // Noon/Meem can sustain ghunnah slightly longer (up to ~400ms, max ~750ms; gentle release on phrase-final stops)
      const isGhunnah = ch === 'ن' || ch === 'م';
      const sonSoft = isGhunnah ? (canPauseHold && isFinalLetter ? 45 : 32) : 18;
      const sonMax = isGhunnah ? (canPauseHold && isFinalLetter ? 95 : (hasShadda ? 80 : 55)) : 40;
      pushState('son', hasShadda ? 4 : 2, sonSoft, sonMax, 0.04, 0.22);
      if (hasDagger || hasMaddah) {
        const isExtended = hasMaddah || (canPauseHold && isFinalSyll);
        if (isExtended && canPauseHold && isFinalSyll) wordHasExtendedFinalMadd = true;
        pushState(
          'madd',
          6,
          hasMaddah ? 220 : isExtended ? (options.isPhraseFinal ? 190 : 150) : 48,
          hasMaddah ? 400 : isExtended ? (options.isPhraseFinal ? 360 : 280) : 95,
          isExtended ? 0.004 : 0.015,
          isExtended ? 0.025 : 0.20,
        );
      } else if (!hasSukoon && !SHORT_VOWEL_MARKS.has(next1) && !isFinalLetter) {
        pushState('vowel', 2, 16, 36, 0.04, 0.28);
      }
    } else {
      pushState('vowel', 2, 16, 36, 0.04, 0.28);
    }
  }

  // Phrase-final or waqf-marked word may carry sustained madd al-arid lis-sukoon ONLY when its
  // final syllable contains a Madd / Arid-Madd vowel; closed short syllables (e.g. تُبَّعٖۚ) allow only a gentle release.
  if (canPauseHold) {
    const canSustainAridMadd = hasFinalMaddOrAridSukoon(clean);
    const softTail = canSustainAridMadd
      ? (wordHasExtendedFinalMadd ? 50 : (options.isPhraseFinal ? 180 : 120))
      : 34;
    const maxTail = canSustainAridMadd
      ? (wordHasExtendedFinalMadd ? 105 : (options.isPhraseFinal ? 300 : 200))
      : 68;
    const excessTail = canSustainAridMadd && !wordHasExtendedFinalMadd ? 0.035 : 0.14;
    const stayTail = canSustainAridMadd && !wordHasExtendedFinalMadd ? 0.006 : 0.02;
    const last = rawStates[rawStates.length - 1];
    if (last && last.kind !== 'madd') {
      rawStates.push({
        wordIndex,
        kind: canSustainAridMadd && !wordHasExtendedFinalMadd ? 'madd' : 'vowel',
        minFrames: 2,
        softMaxFrames: softTail,
        maxFrames: maxTail,
        selfStayPenalty: stayTail,
        excessPenalty: excessTail,
      });
    } else if (last && canSustainAridMadd && !wordHasExtendedFinalMadd) {
      last.softMaxFrames = Math.max(last.softMaxFrames, softTail);
      last.maxFrames = Math.max(last.maxFrames, maxTail);
      last.selfStayPenalty = stayTail;
      last.excessPenalty = excessTail;
    }
  }

  // Compact overly long sequences (> 7 states) to keep alignment crisp and O(T * S) fast
  while (rawStates.length > 7) {
    let merged = false;
    for (let i = 0; i < rawStates.length - 1; i++) {
      if (rawStates[i].kind === 'vowel' && rawStates[i + 1].kind === 'son') {
        rawStates.splice(i, 1);
        merged = true;
        break;
      }
    }
    if (!merged) {
      rawStates.splice(Math.floor(rawStates.length / 2), 1);
    }
  }

  const totalMin = rawStates.reduce((acc, s) => acc + s.minFrames, 0);
  if (totalMin > 9) {
    const scale = 8 / totalMin;
    for (const s of rawStates) {
      s.minFrames = Math.max(1, Math.round(s.minFrames * scale));
    }
  }

  return rawStates.length
    ? rawStates
    : [{ wordIndex, kind: 'vowel', minFrames: 3, softMaxFrames: 25, maxFrames: 120, selfStayPenalty: 0.03, excessPenalty: 0.25 }];
}

function scoreFrameEmission(
  frame: AcousticFrame,
  seq: AcousticFrameSequence,
  kind: PhoneticStateKind,
  isWordBoundaryOnset: boolean,
): number {
  const voiceSnr = frame.voiceDb - seq.noiseVoiceDb;
  const fricSnr = frame.fricDb - seq.noiseFricDb;
  const rmsSnr = frame.rmsDb - seq.noiseRmsDb;
  const silP = 1 - frame.speechProb;

  if (kind === 'sil') {
    if (frame.speechProb < 0.30 && rmsSnr < 3.0) {
      return 0.70 + silP * 0.85;
    }
    return -3.8 * frame.speechProb - Math.max(0, voiceSnr - 3.0) * 0.35;
  }

  // Penalty during pause frames; keep symmetric baseline across all active phonetic states
  // so no single state ('madd') greedily steals frames from adjacent words.
  const silencePenalty = frame.speechProb < 0.25 ? -3.4 * (1 - frame.speechProb) : 0;
  const activeBonus = (frame.speechProb - 0.32) * 1.55;
  const onsetBonus = isWordBoundaryOnset ? Math.min(0.85, frame.spectralFlux * 0.28) : 0;

  switch (kind) {
    case 'fric': {
      const fricRich = clamp((fricSnr - 3.0) / 10, 0, 1);
      const unvoicedBoost = frame.voicing < 0.55 ? 0.30 : -0.10;
      const zcrBoost = frame.zcr > 0.14 ? 0.30 : 0;
      return activeBonus + silencePenalty + fricRich * 0.85 + unvoicedBoost + zcrBoost + onsetBonus;
    }
    case 'son': {
      const voiceRich = clamp((voiceSnr - 2.5) / 10, 0, 1);
      const voicedBoost = frame.voicing >= 0.40 ? 0.45 : -0.15;
      return activeBonus + silencePenalty + voiceRich * 0.80 + voicedBoost + onsetBonus * 0.6;
    }
    case 'vowel': {
      const f1Rich = clamp((voiceSnr - 3.0) / 10, 0, 1);
      const harmonic = frame.voicing >= 0.45 ? 0.50 : -0.20;
      return activeBonus + silencePenalty + f1Rich * 0.85 + harmonic;
    }
    case 'madd': {
      const voiceRich = clamp((voiceSnr - 3.0) / 10, 0, 1);
      const harmonic = frame.voicing >= 0.48 ? 0.52 : -0.35;
      return activeBonus + silencePenalty + voiceRich * 0.85 + harmonic;
    }
  }
}

function buildNonSpeechFrameMask(
  seq: AcousticFrameSequence,
  fStart: number,
  T: number,
  speechIntervals?: Array<{ start: number; end: number }>,
): Uint8Array | null {
  if (!speechIntervals?.length) return null;
  const active = speechIntervals
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start);
  if (!active.length) return null;

  const nonSpeechGaps: Array<{ start: number; end: number }> = [];
  const edgePad = 0.025;
  if (active[0].start >= 0.14) {
    nonSpeechGaps.push({ start: 0, end: Math.max(0, active[0].start - edgePad) });
  }
  for (let i = 0; i < active.length - 1; i++) {
    const gStart = active[i].end;
    const gEnd = active[i + 1].start;
    if (gEnd - gStart >= 0.16) {
      nonSpeechGaps.push({ start: gStart + edgePad, end: gEnd - edgePad });
    }
  }
  if (seq.durationSec - active[active.length - 1].end >= 0.14) {
    nonSpeechGaps.push({ start: active[active.length - 1].end + edgePad, end: seq.durationSec });
  }
  if (!nonSpeechGaps.length) return null;

  const mask = new Uint8Array(T);
  const voiceCutoff = seq.speechMedianDb - 6.5;
  let gapCursor = 0;
  for (let t = 0; t < T; t++) {
    const fr = seq.frames[fStart + t];
    while (gapCursor < nonSpeechGaps.length && nonSpeechGaps[gapCursor].end < fr.timeSec) {
      gapCursor++;
    }
    if (gapCursor >= nonSpeechGaps.length) break;
    const gap = nonSpeechGaps[gapCursor];
    const hasFricativeSpeech = fr.zcr >= 0.14 && fr.fricDb >= seq.noiseFricDb + 4.5;
    if (fr.timeSec >= gap.start && fr.timeSec <= gap.end && fr.voiceDb < voiceCutoff && !hasFricativeSpeech) {
      mask[t] = 1;
    }
  }
  return mask;
}

export function forceAlignWordsToFrames(
  seq: AcousticFrameSequence,
  words: ForceAlignWordInput[],
  windowStartSec: number,
  windowEndSec: number,
  options?: ForceAlignOptions,
): ForceAlignResult {
  const winStart = Math.max(0, windowStartSec);
  const winEnd = Math.min(seq.durationSec, Math.max(winStart + 0.05, windowEndSec));
  if (!words.length || !seq.frames.length) {
    return {
      words: [],
      overallConfidence: 0,
      speechStartSec: winStart,
      speechEndSec: winEnd,
      uncertainWordIndices: [],
      provider: 'local-phonetic-viterbi-v1',
      reason: 'empty-input',
    };
  }

  let fStart = 0;
  while (fStart < seq.frames.length && seq.frames[fStart].timeSec < winStart - seq.hopSec * 0.5) {
    fStart++;
  }
  let fEnd = seq.frames.length - 1;
  while (fEnd > fStart && seq.frames[fEnd].timeSec > winEnd + seq.hopSec * 0.5) {
    fEnd--;
  }
  const T = fEnd - fStart + 1;
  if (T <= 0) {
    return {
      words: [],
      overallConfidence: 0,
      speechStartSec: winStart,
      speechEndSec: winEnd,
      uncertainWordIndices: words.map((_, i) => i),
      provider: 'local-phonetic-viterbi-v1',
      reason: 'empty-frame-window',
    };
  }

  let maxPeakRmsDb = -120;
  let maxVoiceSnrDb = -120;
  let activeSpeechFrames = 0;
  for (let t = 0; t < T; t++) {
    const fr = seq.frames[fStart + t];
    if (fr.rmsDb > maxPeakRmsDb) maxPeakRmsDb = fr.rmsDb;
    const snr = Math.max(fr.voiceDb - seq.noiseVoiceDb, fr.fricDb - seq.noiseFricDb);
    if (snr > maxVoiceSnrDb) maxVoiceSnrDb = snr;
    if (fr.rmsDb > seq.noiseRmsDb + 2.2 || fr.speechProb >= 0.45) {
      activeSpeechFrames++;
    }
  }
  if (maxPeakRmsDb < -60 || (activeSpeechFrames < 2 && maxVoiceSnrDb < 2.2)) {
    return {
      words: [],
      overallConfidence: 0,
      speechStartSec: winStart,
      speechEndSec: winEnd,
      uncertainWordIndices: words.map((_, i) => i),
      provider: 'local-phonetic-viterbi-v1',
      reason: 'no-acoustic-speech-in-window',
    };
  }

  const states: PhoneticStateSpec[] = [];
  const wordFirstStateIdx: number[] = [];
  const wordLastStateIdx: number[] = [];

  states.push({
    wordIndex: -1,
    kind: 'sil',
    minFrames: 0,
    softMaxFrames: T,
    maxFrames: T,
    selfStayPenalty: 0.0,
    excessPenalty: 0.0,
  });
  for (let w = 0; w < words.length; w++) {
    const wordText = words[w].canonicalArabic || words[w].text;
    const isFinalWord = words[w].isPhraseFinal ?? (w === words.length - 1);
    const hasWaqf = WAQF_MARKS_RE.test(wordText);
    const wStates = buildArabicWordPhoneticStates(
      wordText,
      w,
      { isPhraseFinal: isFinalWord },
    );
    wordFirstStateIdx.push(states.length);
    for (const st of wStates) states.push(st);
    wordLastStateIdx.push(states.length - 1);
    if (w < words.length - 1) {
      // Inter-word silence right after a waqf mark (or clause boundary) slightly prefers pause placement
      // over non-waqf breaks, while NEVER charging per-frame penalties across genuine non-speech pauses.
      const allowFreeLongPause = Boolean(hasWaqf || words[w].isPhraseFinal);
      states.push({
        wordIndex: -1,
        kind: 'sil',
        minFrames: 0,
        softMaxFrames: T,
        maxFrames: T,
        selfStayPenalty: allowFreeLongPause ? 0.001 : 0.004,
        excessPenalty: 0.0,
      });
    }
  }
  states.push({
    wordIndex: -1,
    kind: 'sil',
    minFrames: 0,
    softMaxFrames: T,
    maxFrames: T,
    selfStayPenalty: 0.0,
    excessPenalty: 0.0,
  });

  const S = states.length;
  const totalMinSpeechFrames = states
    .filter((s) => s.wordIndex >= 0)
    .reduce((acc, s) => acc + s.minFrames, 0);

  if (totalMinSpeechFrames > Math.max(1, T - 1)) {
    for (const s of states) {
      if (s.wordIndex >= 0) s.minFrames = 1;
    }
  }

  const vadSilenceMask = buildNonSpeechFrameMask(seq, fStart, T, options?.speechIntervals);
  const emissions = new Float64Array(S * T);
  for (let s = 0; s < S; s++) {
    const st = states[s];
    const isWordOnset = st.wordIndex >= 0 && s === wordFirstStateIdx[st.wordIndex];
    const wSpec = st.wordIndex >= 0 ? words[st.wordIndex] : undefined;
    for (let t = 0; t < T; t++) {
      const frame = seq.frames[fStart + t];
      let score = scoreFrameEmission(frame, seq, st.kind, isWordOnset);
      if (vadSilenceMask && vadSilenceMask[t] === 1) {
        if (st.kind === 'sil') {
          score = Math.max(score, 1.35);
        } else {
          score -= 2.6;
        }
      }
      if (wSpec && Number.isFinite(wSpec.hintStart) && Number.isFinite(wSpec.hintEnd)) {
        const hMid = ((wSpec.hintStart as number) + (wSpec.hintEnd as number)) * 0.5;
        const hHalf = Math.max(0.25, ((wSpec.hintEnd as number) - (wSpec.hintStart as number)) * 0.5 + 0.35);
        const dist = Math.abs(frame.timeSec - hMid);
        if (dist <= hHalf) score += 0.24 * (1 - dist / hHalf);
        else score -= Math.min(1.4, (dist - hHalf) * 0.35);
      }
      emissions[s * T + t] = score;
    }
  }

  const NEG_INF = -1e15;
  let prevDp = new Float64Array(S).fill(NEG_INF);
  let curDp = new Float64Array(S).fill(NEG_INF);
  let prevRun = new Int16Array(S).fill(0);
  let curRun = new Int16Array(S).fill(0);
  const backptr = new Int16Array(T * S).fill(-1);

  prevDp[0] = emissions[0 * T + 0];
  prevRun[0] = 1;
  if (S > 1) {
    prevDp[1] = emissions[1 * T + 0];
    prevRun[1] = 1;
  }

  for (let t = 1; t < T; t++) {
    curDp.fill(NEG_INF);
    curRun.fill(0);
    for (let s = 0; s < S; s++) {
      const st = states[s];
      const emit = emissions[s * T + t];
      let bestScore = NEG_INF;
      let bestPrev = -1;
      let bestNextRun = 1;

      if (prevDp[s] > NEG_INF / 2) {
        const run = prevRun[s] + 1;
        const overSoft = run - st.softMaxFrames;
        const overHard = Math.max(0, run - st.maxFrames);
        // Linear per-frame excess penalty in [softMaxFrames, maxFrames] so true sustained syllables hold cleanly,
        // plus steep overflow penalty beyond maxFrames so short non-madd words cannot swallow multi-second stretches.
        const stayPenalty = st.selfStayPenalty
          + (overSoft > 0 ? st.excessPenalty : 0)
          + (overHard > 0 ? Math.min(4.0, 0.55 + overHard * 0.08) : 0);
        const stayScore = prevDp[s] - stayPenalty;
        if (stayScore > bestScore) {
          bestScore = stayScore;
          bestPrev = s;
          bestNextRun = run;
        }
      }
      if (s >= 1 && prevDp[s - 1] > NEG_INF / 2) {
        const minOk = prevRun[s - 1] >= states[s - 1].minFrames;
        const underMinPen = minOk ? 0 : (states[s - 1].minFrames - prevRun[s - 1]) * 1.6;
        const prevWordIdx = states[s - 1].wordIndex;
        const prevIsWaqf = prevWordIdx >= 0 && (
          WAQF_MARKS_RE.test(words[prevWordIdx]?.canonicalArabic || words[prevWordIdx]?.text || '')
          || Boolean(words[prevWordIdx]?.isPhraseFinal)
        );
        const silEntryCost = s === S - 1 ? 0.25 : prevIsWaqf ? 0.04 : 0.20;
        const transScore = prevDp[s - 1] - (st.kind === 'sil' ? silEntryCost : 0.02) - underMinPen;
        if (transScore > bestScore) {
          bestScore = transScore;
          bestPrev = s - 1;
          bestNextRun = 1;
        }
      }
      if (s >= 2 && states[s - 1].kind === 'sil' && states[s - 1].minFrames === 0 && prevDp[s - 2] > NEG_INF / 2) {
        const minOk = prevRun[s - 2] >= states[s - 2].minFrames;
        const underMinPen = minOk ? 0 : (states[s - 2].minFrames - prevRun[s - 2]) * 1.6;
        const skipScore = prevDp[s - 2] - 0.03 - underMinPen;
        if (skipScore > bestScore) {
          bestScore = skipScore;
          bestPrev = s - 2;
          bestNextRun = 1;
        }
      }

      if (bestPrev >= 0) {
        curDp[s] = bestScore + emit;
        curRun[s] = bestNextRun;
        backptr[t * S + s] = bestPrev;
      }
    }
    const tmpDp = prevDp;
    prevDp = curDp;
    curDp = tmpDp;
    const tmpRun = prevRun;
    prevRun = curRun;
    curRun = tmpRun;
  }

  let endState = S - 1;
  if (S >= 2 && prevDp[S - 2] > prevDp[S - 1]) {
    endState = S - 2;
  }

  if (prevDp[endState] <= NEG_INF / 2) {
    let bestFallback = 0;
    for (let s = 0; s < S; s++) {
      if (prevDp[s] > prevDp[bestFallback]) bestFallback = s;
    }
    endState = bestFallback;
  }

  const statePath = new Int16Array(T);
  let curS = endState;
  for (let t = T - 1; t >= 0; t--) {
    statePath[t] = curS;
    if (t > 0) {
      const p = backptr[t * S + curS];
      curS = p >= 0 ? p : Math.max(0, curS - 1);
    }
  }

  // Decode per-word frame intervals from statePath
  const wordFirstT = new Array<number>(words.length).fill(-1);
  const wordLastT = new Array<number>(words.length).fill(-1);

  for (let t = 0; t < T; t++) {
    const wIdx = states[statePath[t]].wordIndex;
    if (wIdx >= 0) {
      if (wordFirstT[wIdx] === -1) wordFirstT[wIdx] = t;
      wordLastT[wIdx] = t;
    }
  }

  // Ensure every word has valid monotonic non-empty bounds inside [0..T-1]
  const alignedWords: ForceAlignedWord[] = [];
  const uncertainWordIndices: number[] = [];

  for (let w = 0; w < words.length; w++) {
    let wt0 = wordFirstT[w];
    let wt1 = wordLastT[w];
    let missingFromPath = false;
    if (wt0 < 0 || wt1 < wt0) {
      missingFromPath = true;
      const prevEndT = w > 0 ? wordLastT[w - 1] : 0;
      const nextStartT = wordFirstT.slice(w + 1).find((x) => x >= 0) ?? (T - 1);
      wt0 = clamp(Math.floor((prevEndT + nextStartT) * 0.5), 0, T - 1);
      wt1 = Math.max(wt0, Math.min(T - 1, wt0 + 2));
      wordFirstT[w] = wt0;
      wordLastT[w] = wt1;
    }

    const fA = seq.frames[fStart + wt0];
    const fB = seq.frames[fStart + wt1];
    // Frame onset/offset edges: half-hop before first active frame center, half-hop after last active frame center
    const halfHop = seq.hopSec * 0.5;
    let start = Math.max(winStart, Number((fA.timeSec - halfHop).toFixed(3)));
    let end = Math.min(winEnd, Number((fB.timeSec + halfHop).toFixed(3)));
    if (alignedWords.length > 0 && start < alignedWords[alignedWords.length - 1].end) {
      start = alignedWords[alignedWords.length - 1].end;
    }
    if (end <= start) {
      end = Math.min(winEnd, Number((start + seq.hopSec).toFixed(3)));
    }

    // Measure actual acoustic SNR & voiced ratio inside [wt0..wt1]
    let snrAcc = 0;
    let speechAcc = 0;
    let voicedCount = 0;
    const count = Math.max(1, wt1 - wt0 + 1);
    for (let t = wt0; t <= wt1; t++) {
      const fr = seq.frames[fStart + t];
      snrAcc += Math.max(fr.voiceDb - seq.noiseVoiceDb, fr.fricDb - seq.noiseFricDb);
      speechAcc += fr.speechProb;
      if (fr.voicing >= 0.42) voicedCount++;
    }
    const acousticSnrDb = Number((snrAcc / count).toFixed(2));
    const avgSpeechProb = speechAcc / count;
    const voicedRatio = Number((voicedCount / count).toFixed(2));
    const lowConfidence = missingFromPath || avgSpeechProb < 0.34 || acousticSnrDb < 2.2;
    const confidence = Number(
      clamp((missingFromPath ? 0.32 : 0.52) + avgSpeechProb * 0.38 + clamp(acousticSnrDb / 18, 0, 0.14), 0.15, 0.99).toFixed(3),
    );
    if (lowConfidence) uncertainWordIndices.push(w);

    alignedWords.push({
      wordIndex: w,
      text: words[w].text,
      start,
      end,
      confidence,
      acousticSnrDb,
      voicedRatio,
      lowConfidence,
    });
  }

  const overallConfidence = alignedWords.length
    ? Number((alignedWords.reduce((acc, w) => acc + w.confidence, 0) / alignedWords.length).toFixed(3))
    : 0;

  return {
    words: alignedWords,
    overallConfidence,
    speechStartSec: alignedWords[0]?.start ?? winStart,
    speechEndSec: alignedWords[alignedWords.length - 1]?.end ?? winEnd,
    uncertainWordIndices,
    provider: 'local-phonetic-viterbi-v1',
  };
}

export function forceAlignWordsToPcm(
  samples: Int16Array,
  sampleRate: number,
  words: ForceAlignWordInput[],
  windowStartSec: number,
  windowEndSec: number,
  noiseBaseline?: AcousticNoiseBaseline,
  options?: ForceAlignOptions,
): ForceAlignResult {
  const sr = Math.max(8000, sampleRate);
  const totalSec = samples.length / sr;
  const sSec = Math.max(0, windowStartSec);
  const eSec = Math.min(totalSec, Math.max(sSec + 0.05, windowEndSec));
  // Slice with up to 0.25s context around window for clean adaptive noise estimation & spectral flux
  const padSec = 0.25;
  const padStartSec = Math.max(0, sSec - padSec);
  const padEndSec = Math.min(totalSec, eSec + padSec);
  const sIdx = Math.floor(padStartSec * sr);
  const eIdx = Math.min(samples.length, Math.ceil(padEndSec * sr));
  const slice = samples.subarray(sIdx, eIdx);
  const seq = extractAcousticFramesFromPcm(slice, sr, noiseBaseline);
  const relativeWords = words.map((w) => ({
    ...w,
    hintStart: Number.isFinite(w.hintStart) ? (w.hintStart as number) - padStartSec : undefined,
    hintEnd: Number.isFinite(w.hintEnd) ? (w.hintEnd as number) - padStartSec : undefined,
  }));
  const relativeIntervals = options?.speechIntervals?.map((iv) => ({
    start: iv.start - padStartSec,
    end: iv.end - padStartSec,
  }));
  const res = forceAlignWordsToFrames(
    seq,
    relativeWords,
    sSec - padStartSec,
    eSec - padStartSec,
    relativeIntervals ? { speechIntervals: relativeIntervals } : undefined,
  );
  return {
    ...res,
    speechStartSec: Number((res.speechStartSec + padStartSec).toFixed(3)),
    speechEndSec: Number((res.speechEndSec + padStartSec).toFixed(3)),
    words: res.words.map((w) => ({
      ...w,
      start: Number((w.start + padStartSec).toFixed(3)),
      end: Number((w.end + padStartSec).toFixed(3)),
    })),
  };
}
