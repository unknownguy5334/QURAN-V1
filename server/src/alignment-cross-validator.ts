import { alignUtterancesWithMfa, isMfaRuntimeAvailable, type MfaAlignedWord, type MfaUtteranceInput } from './mfa-client.js';
import { decodePcm16kMono } from './gemini.js';
import { alignMatchedAyahSegmentsToAudio, type QuranAyahSegment, type QuranIndex, type WordTimingHint } from './quran.js';

export type AlignmentCrossValidationProvider =
  | 'tajweedformer-v4+mfa-quran-hafs'
  | 'tajweedformer-v4+local-phonetic-viterbi-v1';

export interface CrossValidationWordCheck {
  surah: number;
  ayah: number;
  versePos: number;
  text: string;
  mfaStart: number;
  mfaEnd: number;
  tfStart?: number;
  tfEnd?: number;
  startDeltaMs?: number;
  endDeltaMs?: number;
  mfaLikelihood: number;
  phoneCount: number;
  flagged: boolean;
  reason?: string;
}

export interface CrossValidationReport {
  provider: AlignmentCrossValidationProvider;
  utteranceCount: number;
  alignedWordsCount: number;
  retriedUtterancesCount: number;
  flaggedWordsCount: number;
  avgLikelihoodPerFrame: number;
  maxBoundaryDeltaMs: number;
  flaggedWords: CrossValidationWordCheck[];
  fallbackReason?: string;
}

function getVerseDisplayTokens(arabic: string): string[] {
  return arabic
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter((tok) => /[\u0621-\u064A\u0671]/.test(tok));
}

function normalizeAcousticConfidence(mfaLogLik: number, tfConf?: number): number {
  // MFA phone/word log-likelihood per frame typically spans [-95, -40], where >= -65 is crisp.
  const mfaScore = Math.max(0.05, Math.min(0.99, (mfaLogLik + 98) / 48));
  if (typeof tfConf === 'number' && Number.isFinite(tfConf)) {
    return Number((mfaScore * 0.7 + tfConf * 0.3).toFixed(3));
  }
  return Number(mfaScore.toFixed(3));
}

/**
 * Aligns TajweedFormer-identified canonical Ayah segments with Quran-Lab/mfa-quran-hafs,
 * then cross-validates phoneme & word boundaries against TajweedFormer timings + VAD speech intervals,
 * automatically retrying uncertain windows before finalizing authoritative word timestamps.
 */
export async function alignAndCrossValidateWithMfa(options: {
  segments: QuranAyahSegment[];
  quranIndex: QuranIndex;
  wavPath: string;
  durationSec: number;
  speechIntervals?: Array<{ start: number; end: number }>;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
}): Promise<{ segments: QuranAyahSegment[]; report: CrossValidationReport }> {
  const { segments, quranIndex, wavPath, durationSec, speechIntervals = [], signal, onProgress } = options;
  if (!segments.length) {
    return {
      segments: [],
      report: {
        provider: 'tajweedformer-v4+mfa-quran-hafs',
        utteranceCount: 0,
        alignedWordsCount: 0,
        retriedUtterancesCount: 0,
        flaggedWordsCount: 0,
        avgLikelihoodPerFrame: 0,
        maxBoundaryDeltaMs: 0,
        flaggedWords: [],
      },
    };
  }

  const activeIvs = [...speechIntervals]
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start);

  const sorted = [...segments]
    .map((s) => ({
      ...s,
      wordTimings: s.wordTimings ? [...s.wordTimings] : undefined,
      recitedWords: s.recitedWords ? [...s.recitedWords] : undefined,
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  interface PreparedSeg {
    seg: QuranAyahSegment;
    displayTokens: string[];
    vStart: number;
    vEnd: number;
    origStart: number;
    origEnd: number;
  }

  const prepared: PreparedSeg[] = [];
  for (const seg of sorted) {
    const verse = quranIndex.byRef.get(`${seg.surah}:${seg.ayah}`);
    if (!verse) continue;
    const displayTokens = getVerseDisplayTokens(verse.arabic);
    if (!displayTokens.length) continue;
    const vStart = Math.max(0, Math.min(displayTokens.length - 1, seg.verseWordStart ?? 0));
    const vEnd = Math.max(vStart, Math.min(displayTokens.length - 1, seg.verseWordEnd ?? displayTokens.length - 1));
    prepared.push({
      seg,
      displayTokens,
      vStart,
      vEnd,
      origStart: seg.start,
      origEnd: seg.end,
    });
  }

  if (!prepared.length) {
    return {
      segments: sorted,
      report: {
        provider: 'tajweedformer-v4+mfa-quran-hafs',
        utteranceCount: 0,
        alignedWordsCount: 0,
        retriedUtterancesCount: 0,
        flaggedWordsCount: 0,
        avgLikelihoodPerFrame: 0,
        maxBoundaryDeltaMs: 0,
        flaggedWords: [],
      },
    };
  }

  // Macro-group contiguous Ayahs (gap < 0.38s) into shared MFA utterances so connected speech
  // across Ayah transitions aligns cleanly while keeping each Kalpy pass bounded in RAM and CPU time.
  interface MacroGroup {
    id: string;
    items: PreparedSeg[];
    winStart: number;
    winEnd: number;
    globalWords: Array<{ itemIdx: number; versePos: number; text: string }>;
  }

  const rawGroups: PreparedSeg[][] = [[prepared[0]]];
  for (let i = 0; i < prepared.length - 1; i++) {
    const left = prepared[i];
    const right = prepared[i + 1];
    const curGroup = rawGroups[rawGroups.length - 1];
    const curWords = curGroup.reduce((s, it) => s + (it.vEnd - it.vStart + 1), 0);
    const curSpan = Math.max(0, left.origEnd - curGroup[0].origStart);
    const gap = right.origStart - left.origEnd;

    const sameSpeechInterval = activeIvs.some(
      (iv) => left.origEnd > iv.start + 0.12 && right.origStart < iv.end - 0.12,
    );
    const shouldSplit =
      (gap >= 0.38 && !sameSpeechInterval)
      || (curWords >= 28 && gap >= -0.05)
      || (curSpan >= 22 && gap >= -0.05)
      || curWords >= 42
      || curSpan >= 30;

    if (shouldSplit) {
      rawGroups.push([right]);
    } else {
      curGroup.push(right);
    }
  }

  const vadSilences: Array<{ start: number; end: number; mid: number }> = [];
  for (let i = 0; i < activeIvs.length - 1; i++) {
    const gapStart = activeIvs[i].end;
    const gapEnd = activeIvs[i + 1].start;
    if (gapEnd - gapStart >= 0.16) {
      vadSilences.push({ start: gapStart, end: gapEnd, mid: (gapStart + gapEnd) * 0.5 });
    }
  }

  const macroGroups: MacroGroup[] = rawGroups.map((items, gIdx) => {
    const first = items[0];
    const last = items[items.length - 1];
    const prevEnd = gIdx > 0 ? rawGroups[gIdx - 1][rawGroups[gIdx - 1].length - 1].origEnd : 0;
    const nextStart = gIdx < rawGroups.length - 1 ? rawGroups[gIdx + 1][0].origStart : durationSec;

    const prevHasInterveningSpeech = gIdx > 0 && activeIvs.some(
      (iv) => iv.end - iv.start >= 0.18 && iv.start >= prevEnd - 0.08 && iv.end <= first.origStart + 0.08,
    );
    const nextHasInterveningSpeech = gIdx < rawGroups.length - 1 && activeIvs.some(
      (iv) => iv.end - iv.start >= 0.18 && iv.start >= last.origEnd - 0.08 && iv.end <= nextStart + 0.08,
    );

    const prevOverlaps = gIdx > 0 && prevEnd > first.origStart;
    const nextOverlaps = gIdx < rawGroups.length - 1 && last.origEnd > nextStart;

    let winStart = gIdx === 0
      ? Math.max(0, first.origStart - 0.85)
      : prevOverlaps
        ? Math.max(0, Math.min(first.origStart, (prevEnd + first.origStart) * 0.5) - 0.25)
        : Math.max(prevEnd, (prevEnd + first.origStart) * 0.5);
    if (!prevOverlaps && prevHasInterveningSpeech) {
      const nearestBefore = vadSilences
        .filter((s) => s.start <= first.origStart + 0.16 && s.end >= prevEnd - 0.16)
        .sort((a, b) => Math.abs(first.origStart - a.end) - Math.abs(first.origStart - b.end))[0];
      if (nearestBefore) winStart = Math.max(prevEnd, nearestBefore.mid);
    }

    let winEnd = gIdx === rawGroups.length - 1
      ? Math.min(durationSec, last.origEnd + 1.15)
      : nextOverlaps
        ? Math.min(durationSec, Math.max(last.origEnd, (last.origEnd + nextStart) * 0.5) + 0.25)
        : Math.min(nextStart, (last.origEnd + nextStart) * 0.5);
    if (!nextOverlaps && nextHasInterveningSpeech) {
      const nearestAfter = vadSilences
        .filter((s) => s.end >= last.origEnd - 0.16 && s.start <= nextStart + 0.16)
        .sort((a, b) => Math.abs(a.start - last.origEnd) - Math.abs(b.start - last.origEnd))[0];
      if (nearestAfter) winEnd = Math.min(nextStart, nearestAfter.mid);
    }

    // Ensure enclosing VAD speech intervals are never truncated mid-word
    for (const iv of activeIvs) {
      if (iv.start <= first.origStart + 0.15 && iv.end >= first.origStart - 0.10) {
        const floorBound = gIdx > 0 && !prevOverlaps ? prevEnd : 0;
        if (first.origStart - iv.start <= 1.6) {
          winStart = Math.max(floorBound, Math.min(winStart, iv.start - 0.08));
        }
      }
      if (iv.start <= last.origEnd + 0.10 && iv.end >= last.origEnd - 0.15) {
        const ceilBound = gIdx < rawGroups.length - 1 && !nextOverlaps ? nextStart : durationSec;
        if (iv.end - last.origEnd <= 2.2) {
          winEnd = Math.min(ceilBound, Math.max(winEnd, iv.end + 0.10));
        }
      }
    }

    winStart = Math.max(0, Math.min(durationSec - 0.2, winStart));
    winEnd = Math.min(durationSec, Math.max(winStart + 0.3, winEnd));

    const globalWords: MacroGroup['globalWords'] = [];
    items.forEach((it, itemIdx) => {
      for (let vp = it.vStart; vp <= it.vEnd; vp++) {
        globalWords.push({
          itemIdx,
          versePos: vp,
          text: it.displayTokens[vp],
        });
      }
    });

    return {
      id: `mfa_group_${gIdx}`,
      items,
      winStart: Number(winStart.toFixed(3)),
      winEnd: Number(winEnd.toFixed(3)),
      globalWords,
    };
  });

  const mfaInputs: MfaUtteranceInput[] = macroGroups.map((mg) => ({
    id: mg.id,
    startSec: mg.winStart,
    endSec: mg.winEnd,
    words: mg.globalWords.map((gw, idx) => ({ text: gw.text, versePos: idx })),
  }));

  async function runLocalViterbiFallback(fallbackReason: string) {
    const tfHintsBySegIdx = sorted.map((seg) => {
      const map = new Map<number, WordTimingHint>();
      for (const h of seg.wordTimings || []) {
        if (!map.has(h.versePos)) map.set(h.versePos, { ...h });
      }
      return map;
    });
    const pcmSamples = await decodePcm16kMono(wavPath).catch(() => null);
    const alignedViterbi = pcmSamples && pcmSamples.length > 0
      ? alignMatchedAyahSegmentsToAudio(
          sorted,
          quranIndex,
          pcmSamples,
          16000,
          activeIvs,
        )
      : sorted;
    let alignedWordsCount = 0;
    let maxBoundaryDeltaMs = 0;
    const flaggedWords: CrossValidationWordCheck[] = [];

    for (let sIdx = 0; sIdx < alignedViterbi.length; sIdx++) {
      const seg = alignedViterbi[sIdx];
      const verse = quranIndex.byRef.get(`${seg.surah}:${seg.ayah}`);
      const displayTokens = verse ? getVerseDisplayTokens(verse.arabic) : [];
      const tfHintByPos = tfHintsBySegIdx[sIdx] || new Map<number, WordTimingHint>();
      for (const wt of seg.wordTimings || []) {
        alignedWordsCount += 1;
        const tfHint = tfHintByPos.get(wt.versePos);
        const startDeltaMs = tfHint ? Math.round((wt.start - tfHint.start) * 1000) : undefined;
        const endDeltaMs = tfHint ? Math.round((wt.end - tfHint.end) * 1000) : undefined;
        if (startDeltaMs !== undefined) maxBoundaryDeltaMs = Math.max(maxBoundaryDeltaMs, Math.abs(startDeltaMs));
        if (endDeltaMs !== undefined) maxBoundaryDeltaMs = Math.max(maxBoundaryDeltaMs, Math.abs(endDeltaMs));
        if (wt.lowConfidence || tfHint?.lowConfidence) {
          flaggedWords.push({
            surah: seg.surah,
            ayah: seg.ayah,
            versePos: wt.versePos,
            text: displayTokens[wt.versePos] || '',
            mfaStart: wt.start,
            mfaEnd: wt.end,
            tfStart: tfHint?.start,
            tfEnd: tfHint?.end,
            startDeltaMs,
            endDeltaMs,
            mfaLikelihood: 0,
            phoneCount: 0,
            flagged: true,
            reason: tfHint?.lowConfidence
              ? 'Low TajweedFormer phonetic match'
              : 'Low local Viterbi acoustic confidence',
          });
        }
      }
      seg.alignmentProvider = 'tajweedformer-v4+local-phonetic-viterbi-v1';
    }

    for (let i = 0; i < alignedViterbi.length - 1; i++) {
      const a = alignedViterbi[i];
      const b = alignedViterbi[i + 1];
      if (a.end > b.start) {
        a.end = Math.max(a.start + 0.06, b.start);
      }
    }

    return {
      segments: alignedViterbi,
      report: {
        provider: 'tajweedformer-v4+local-phonetic-viterbi-v1' as const,
        utteranceCount: macroGroups.length,
        alignedWordsCount,
        retriedUtterancesCount: 0,
        flaggedWordsCount: flaggedWords.length,
        avgLikelihoodPerFrame: 0,
        maxBoundaryDeltaMs,
        flaggedWords,
        fallbackReason,
      },
    };
  }

  if (!isMfaRuntimeAvailable()) {
    return await runLocalViterbiFallback('MFA Quran Hafs runtime/model files are not installed; aligned with 16 kHz PCM local phonetic Viterbi.');
  }

  const mfaRes = await alignUtterancesWithMfa({
    wavPath,
    utterances: mfaInputs,
    trimSilenceTail: true,
    signal,
    onProgress: ({ index, total, utterance }) => {
      onProgress?.(
        `MFA aligned utterance ${index + 1}/${total} (${utterance.startSec.toFixed(1)}s–${utterance.endSec.toFixed(1)}s, ${utterance.words.length} words, ${utterance.beamUsed}, ${Math.round(utterance.elapsedMs)}ms).`,
      );
    },
  });

  let retriedUtterancesCount = 0;
  let alignedWordsCount = 0;
  let likSum = 0;
  let maxBoundaryDeltaMs = 0;
  const flaggedWords: CrossValidationWordCheck[] = [];

  for (let gIdx = 0; gIdx < macroGroups.length; gIdx++) {
    const mg = macroGroups[gIdx];
    let uttOut = mfaRes?.utterances.find((u: { id: string }) => u.id === mg.id);
    if (!uttOut || uttOut.words.length !== mg.globalWords.length) {
      continue;
    }

    // Cross-check edge clipping & acoustic score; retry once with widened bounds if needed
    const mfaFirst = uttOut.words[0];
    const mfaLast = uttOut.words[uttOut.words.length - 1];
    const clippedOpening = mfaFirst && (mfaFirst.start - mg.winStart <= 0.02) && mg.winStart > 0.05;
    const clippedClosing = mfaLast && (mg.winEnd - mfaLast.end <= 0.02) && mg.winEnd < durationSec - 0.05;
    const poorAcousticFit = uttOut.likelihoodPerFrame < -88;

    if (clippedOpening || clippedClosing || poorAcousticFit) {
      const prevFloor = gIdx > 0 ? macroGroups[gIdx - 1].winEnd : 0;
      const nextCeil = gIdx < macroGroups.length - 1 ? macroGroups[gIdx + 1].winStart : durationSec;
      const expandedStart = Math.max(prevFloor, mg.winStart - (clippedOpening ? 0.9 : 0.45));
      const expandedEnd = Math.min(nextCeil, mg.winEnd + (clippedClosing ? 0.9 : 0.45));
      if (expandedEnd - expandedStart > (mg.winEnd - mg.winStart) + 0.1) {
        try {
          const retry = await alignUtterancesWithMfa({
            wavPath,
            utterances: [{
              id: `${mg.id}_retry`,
              startSec: Number(expandedStart.toFixed(3)),
              endSec: Number(expandedEnd.toFixed(3)),
              words: mg.globalWords.map((gw, idx) => ({ text: gw.text, versePos: idx })),
            }],
            trimSilenceTail: true,
            signal,
          });
          const retryUtt = retry.utterances[0];
          if (retryUtt && retryUtt.words.length === mg.globalWords.length && retryUtt.likelihoodPerFrame >= uttOut.likelihoodPerFrame - 3) {
            uttOut = retryUtt;
            retriedUtterancesCount += 1;
          }
        } catch {
          // Keep original alignment if widened retry fails
        }
      }
    }

    likSum += uttOut.likelihoodPerFrame;

    // Map MFA aligned words back onto each PreparedSeg
    const wordsByItem = new Map<number, Array<{ versePos: number; mfa: MfaAlignedWord }>>();
    for (let k = 0; k < uttOut.words.length; k++) {
      const gw = mg.globalWords[k];
      const list = wordsByItem.get(gw.itemIdx) || [];
      list.push({ versePos: gw.versePos, mfa: uttOut.words[k] });
      wordsByItem.set(gw.itemIdx, list);
    }

    for (let itemIdx = 0; itemIdx < mg.items.length; itemIdx++) {
      const item = mg.items[itemIdx];
      const itemAligned = wordsByItem.get(itemIdx) || [];
      if (!itemAligned.length) continue;

      const tfHintByPos = new Map<number, WordTimingHint>();
      for (const h of item.seg.wordTimings || []) {
        if (!tfHintByPos.has(h.versePos)) tfHintByPos.set(h.versePos, h);
      }

      const finalWordTimings: WordTimingHint[] = [];
      const uncertainIndices: number[] = [];

      for (const { versePos, mfa } of itemAligned) {
        alignedWordsCount += 1;
        const tfHint = tfHintByPos.get(versePos);
        const startDeltaMs = tfHint ? Math.round((mfa.start - tfHint.start) * 1000) : undefined;
        const endDeltaMs = tfHint ? Math.round((mfa.end - tfHint.end) * 1000) : undefined;
        if (startDeltaMs !== undefined) maxBoundaryDeltaMs = Math.max(maxBoundaryDeltaMs, Math.abs(startDeltaMs));
        if (endDeltaMs !== undefined) maxBoundaryDeltaMs = Math.max(maxBoundaryDeltaMs, Math.abs(endDeltaMs));

        const conf = normalizeAcousticConfidence(mfa.confidence, tfHint?.confidence);
        const poorLik = mfa.confidence < -85;
        const largeDelta = Boolean(
          startDeltaMs !== undefined && endDeltaMs !== undefined
          && Math.abs(startDeltaMs) > 650 && Math.abs(endDeltaMs) > 650,
        );
        const flagged = Boolean(poorLik || tfHint?.lowConfidence || mfa.phones.length === 0);
        if (flagged) {
          uncertainIndices.push(versePos);
          flaggedWords.push({
            surah: item.seg.surah,
            ayah: item.seg.ayah,
            versePos,
            text: item.displayTokens[versePos],
            mfaStart: mfa.start,
            mfaEnd: mfa.end,
            tfStart: tfHint?.start,
            tfEnd: tfHint?.end,
            startDeltaMs,
            endDeltaMs,
            mfaLikelihood: mfa.confidence,
            phoneCount: mfa.phones.length,
            flagged: true,
            reason: poorLik
              ? `Low MFA log-likelihood (${mfa.confidence.toFixed(1)})`
              : tfHint?.lowConfidence
                ? 'Low TajweedFormer phonetic match'
                : largeDelta
                  ? 'Boundary shift > 650ms vs TajweedFormer'
                  : 'Missing phone alignments',
          });
        }

        finalWordTimings.push({
          versePos,
          start: Number(Math.max(0, mfa.start).toFixed(3)),
          end: Number(Math.max(mfa.start + 0.03, mfa.end).toFixed(3)),
          confidence: conf,
          lowConfidence: flagged,
        });
      }

      const avgSegConf = finalWordTimings.reduce((s, w) => s + (w.confidence ?? 0.8), 0) / finalWordTimings.length;
      item.seg.verseWordStart = item.vStart;
      item.seg.verseWordEnd = item.vEnd;
      item.seg.isAyahEnd = item.vEnd >= item.displayTokens.length - 1;
      item.seg.wordTimings = finalWordTimings;
      item.seg.start = finalWordTimings[0].start;
      item.seg.end = finalWordTimings[finalWordTimings.length - 1].end;
      item.seg.alignmentProvider = 'tajweedformer-v4+mfa-quran-hafs';
      item.seg.alignmentConfidence = Number(avgSegConf.toFixed(3));
      item.seg.confidence = Math.max(item.seg.confidence, Number(avgSegConf.toFixed(3)));
      item.seg.uncertainWordIndices = uncertainIndices.length ? uncertainIndices : undefined;
    }
  }

  // Clamp any non-monotonic micro-overlap cleanly
  for (let i = 0; i < prepared.length - 1; i++) {
    const a = prepared[i].seg;
    const b = prepared[i + 1].seg;
    if (a.end > b.start) {
      a.end = Math.max(a.start + 0.06, b.start);
    }
  }

  const outSegments = prepared.map((p) => p.seg);
  return {
    segments: outSegments,
    report: {
      provider: 'tajweedformer-v4+mfa-quran-hafs',
      utteranceCount: macroGroups.length,
      alignedWordsCount,
      retriedUtterancesCount,
      flaggedWordsCount: flaggedWords.length,
      avgLikelihoodPerFrame: macroGroups.length ? Number((likSum / macroGroups.length).toFixed(3)) : 0,
      maxBoundaryDeltaMs,
      flaggedWords,
    },
  };
}
