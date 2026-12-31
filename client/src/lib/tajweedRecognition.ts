import { getQuranLabModel } from './quranlab';

export interface ClientTajweedToken {
  id: number;
  name: string;
  firstMs: number;
  peakMs: number;
  lastMs: number;
  confidence: number | null;
}

export interface ClientTajweedWord {
  index: number;
  text: string;
  firstMs: number;
  lastMs: number;
  confidence: number | null;
  tokens: ClientTajweedToken[];
}

export interface ClientTajweedRecognitionPayload {
  text: string;
  durationSec: number;
  modelVersion: string;
  context: string;
  words: ClientTajweedWord[];
}

const TARGET_SAMPLE_RATE = 16000;
const MAX_TAKE_SAMPLES = 18 * 60 * TARGET_SAMPLE_RATE; // Keep comfortably under SDK 20-minute take limit

/**
 * Parses a standard 16 kHz mono PCM16 WAV directly into normalized Float32 samples
 * without AudioContext resampling drift or browser autoplay restrictions.
 */
function tryDecodePcm16MonoWav(buffer: ArrayBuffer): { samples: Float32Array; sampleRate: number } | null {
  if (buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const riff = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  const wave = String.fromCharCode(view.getUint8(8), view.getUint8(9), view.getUint8(10), view.getUint8(11));
  if (riff !== 'RIFF' || wave !== 'WAVE') return null;

  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.byteLength) {
    const chunkId = String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3),
    );
    const chunkSize = view.getUint32(offset + 4, true);
    const payloadOffset = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && payloadOffset + 16 <= buffer.byteLength) {
      audioFormat = view.getUint16(payloadOffset, true);
      channels = view.getUint16(payloadOffset + 2, true);
      sampleRate = view.getUint32(payloadOffset + 4, true);
      bitsPerSample = view.getUint16(payloadOffset + 14, true);
    } else if (chunkId === 'data') {
      dataOffset = payloadOffset;
      dataSize = Math.min(chunkSize, buffer.byteLength - payloadOffset);
      break;
    }
    offset = payloadOffset + chunkSize + (chunkSize % 2);
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || channels < 1 || sampleRate !== TARGET_SAMPLE_RATE || dataOffset < 0) {
    return null;
  }

  const frameCount = Math.floor(dataSize / (2 * channels));
  const samples = new Float32Array(frameCount);
  if (channels === 1) {
    for (let i = 0; i < frameCount; i++) {
      samples[i] = view.getInt16(dataOffset + i * 2, true) / 32768;
    }
  } else {
    for (let i = 0; i < frameCount; i++) {
      let sum = 0;
      for (let ch = 0; ch < channels; ch++) {
        sum += view.getInt16(dataOffset + (i * channels + ch) * 2, true) / 32768;
      }
      samples[i] = sum / channels;
    }
  }
  return { samples, sampleRate };
}

async function decodeWavTo16kMono(buffer: ArrayBuffer): Promise<Float32Array> {
  const fast = tryDecodePcm16MonoWav(buffer);
  if (fast) return fast.samples;

  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) {
    throw new Error('Audio decoding requires PCM16 16kHz WAV or Web Audio API support.');
  }
  const ctx = new AudioCtx({ sampleRate: TARGET_SAMPLE_RATE });
  try {
    const decoded = await ctx.decodeAudioData(buffer.slice(0));
    const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * TARGET_SAMPLE_RATE), TARGET_SAMPLE_RATE);
    const src = offline.createBufferSource();
    src.buffer = decoded;
    src.connect(offline.destination);
    src.start(0);
    const rendered = await offline.startRendering();
    return rendered.getChannelData(0).slice();
  } finally {
    await ctx.close().catch(() => {});
  }
}

export async function recognizeAudioUrlWithTajweedFormer(options: {
  audioUrl: string;
  onProgress?: (info: { percent: number; heardText: string; phase?: 'audio' | 'downloading' | 'analyzing'; downloadPercent?: number }) => void;
}): Promise<ClientTajweedRecognitionPayload> {
  const { audioUrl, onProgress } = options;

  onProgress?.({ percent: 5, heardText: '', phase: 'audio' });
  const response = await fetch(audioUrl, { credentials: 'include', cache: 'no-store' });
  if (!response.ok) {
    throw new Error(`Could not fetch recitation audio (${response.status}).`);
  }
  const buffer = await response.arrayBuffer();
  const samples = await decodeWavTo16kMono(buffer);
  const durationSec = Number((samples.length / TARGET_SAMPLE_RATE).toFixed(3));
  if (samples.length < 1600) {
    throw new Error('Extracted recitation audio is too short to recognize.');
  }

  onProgress?.({ percent: 10, heardText: '', phase: 'downloading', downloadPercent: 0 });
  const model = await getQuranLabModel({
    withReference: false,
    onDownloadProgress: ({ bytesDone, bytesTotal }) => {
      if (bytesTotal > 0) {
        const dlPct = Math.min(100, Math.round((bytesDone / bytesTotal) * 100));
        onProgress?.({
          percent: Math.min(16, Math.round(10 + dlPct * 0.06)),
          heardText: '',
          phase: 'downloading',
          downloadPercent: dlPct,
        });
      }
    },
  });
  onProgress?.({ percent: 16, heardText: '', phase: 'analyzing' });

  const totalMs = Math.max(100, Math.round(durationSec * 1000));
  const allWords: ClientTajweedWord[] = [];
  const textParts: string[] = [];

  const runWindow = async (slice: Float32Array, offsetMs: number, windowWeight: number, basePercent: number) => {
    const session = await model.listen({
      from: slice,
      sampleRate: TARGET_SAMPLE_RATE,
      pace: 'fast',
      heads: ['log_probs', 'conf'],
    });
    let latestDecodedText = '';
    for await (const chunk of session.chunks) {
      latestDecodedText = chunk.decoded.text || latestDecodedText;
      const windowPct = Math.min(1, Math.max(0, (chunk.endMs || 0) / Math.max(1, (slice.length / TARGET_SAMPLE_RATE) * 1000)));
      const overallPct = Math.min(96, Math.round(basePercent + windowPct * windowWeight));
      onProgress?.({ percent: overallPct, heardText: latestDecodedText });
    }
    const heads = await session.finish();
    const finalDecoded = heads.decoded();
    if (finalDecoded.text) textParts.push(finalDecoded.text);
    for (const w of finalDecoded.words) {
      const wText = (w.text || '').trim();
      if (!wText) continue;
      const idx = allWords.length;
      allWords.push({
        index: idx,
        text: wText,
        firstMs: Math.max(0, Math.round(w.firstMs + offsetMs)),
        lastMs: Math.max(0, Math.round(w.lastMs + offsetMs)),
        confidence: typeof w.confidence === 'number' && Number.isFinite(w.confidence) ? Number(w.confidence.toFixed(4)) : null,
        tokens: (w.tokens || [])
          .filter((t) => Boolean(t.name && t.name.length > 0))
          .map((t) => ({
            id: t.id,
            name: t.name,
            firstMs: Math.max(0, Math.round(t.firstMs + offsetMs)),
            peakMs: Math.max(0, Math.round(t.peakMs + offsetMs)),
            lastMs: Math.max(0, Math.round(t.lastMs + offsetMs)),
            confidence: typeof t.confidence === 'number' && Number.isFinite(t.confidence) ? Number(t.confidence.toFixed(4)) : null,
          })),
      });
    }
  };

  if (samples.length <= MAX_TAKE_SAMPLES) {
    await runWindow(samples, 0, 80, 16);
  } else {
    const stepSamples = 16 * 60 * TARGET_SAMPLE_RATE;
    const overlapSamples = 15 * TARGET_SAMPLE_RATE;
    const windows: Array<{ start: number; end: number }> = [];
    for (let start = 0; start < samples.length; start += stepSamples) {
      const end = Math.min(samples.length, start + stepSamples + overlapSamples);
      windows.push({ start, end });
      if (end >= samples.length) break;
    }
    const perWinWeight = 80 / Math.max(1, windows.length);
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i];
      const offsetMs = (w.start / TARGET_SAMPLE_RATE) * 1000;
      const beforeWordsCount = allWords.length;
      await runWindow(samples.subarray(w.start, w.end), offsetMs, perWinWeight, 16 + i * perWinWeight);
      if (i > 0 && beforeWordsCount > 0) {
        // Deduplicate words falling inside the 15s overlap seam using midpoint cutoff
        const seamCutoffMs = offsetMs + 7500;
        const headKept = allWords.slice(0, beforeWordsCount).filter((x) => x.firstMs < seamCutoffMs);
        const tailKept = allWords.slice(beforeWordsCount).filter((x) => x.firstMs >= seamCutoffMs);
        allWords.length = 0;
        allWords.push(...headKept, ...tailKept);
        allWords.forEach((x, idx) => { x.index = idx; });
      }
    }
  }

  const finalText = allWords.length
    ? allWords.map((w) => w.text).join(' ').trim()
    : textParts.join(' ').trim();

  onProgress?.({ percent: 100, heardText: finalText });
  void totalMs;

  return {
    text: finalText,
    durationSec,
    modelVersion: model.version,
    context: model.defaultContext,
    words: allWords,
  };
}
