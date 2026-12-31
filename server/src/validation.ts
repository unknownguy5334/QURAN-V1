import fs from 'node:fs/promises';
import { run } from './utils.js';
import type { QuranAyahSegment, QuranIndex } from './quran.js';
import { getDisplayArabicWords, validateStoredProjectSegments } from './quran-phrases.js';
import { computeSegmentTextLayout, estimateArabicWidthPx, getTikTokSafeFrame } from './text-layout.js';
import { sanitizeRenderSettings, type RenderSettings } from './quran-render.js';

export interface LayoutReportEntry {
  surah: number;
  ayah: number;
  start: number;
  end: number;
  frameFile?: string;
  arabicFontSize?: number;
  englishFontSize?: number;
  arabicLines?: number;
  englishLines?: number;
  singleLineArabic?: boolean;
  fitsScreen?: boolean;
  withinTikTokSafeZone?: boolean;
  centerOffsetPx?: number;
  pixelBounds?: { minX: number; maxX: number; minY: number; maxY: number } | null;
  safeFrame?: { left: number; right: number; top: number; bottom: number };
}

export interface ProjectValidationReport {
  passed: boolean;
  checkedAt: string;
  segmentCount: number;
  singleLineArabicCount: number;
  singleLineArabicRate: number;
  tikTokSafeAllFrames: boolean;
  videoDurationSec?: number;
  audioDurationSec?: number;
  avSyncDeltaSec?: number;
  videoWidth?: number;
  videoHeight?: number;
  syncOffsetStats?: {
    samples: number;
    minMs: number;
    medianMs: number;
    p95Ms: number;
    maxMs: number;
  };
  quoteAudit?: {
    canonicalCrossVerseRefs: string[];
    syntheticUnpairedRefs: string[];
    brokenHalfBracketRefs: string[];
  };
  issues: string[];
  warnings: string[];
}

export async function probeExportedMp4Streams(outputVideoPath: string): Promise<{
  videoDurationSec: number;
  audioDurationSec: number;
  avSyncDeltaSec: number;
  videoWidth: number;
  videoHeight: number;
  videoFrames?: number;
}> {
  const { stdout } = await run(
    'ffprobe',
    [
      '-v', 'error',
      '-show_entries', 'stream=codec_type,width,height,duration,nb_frames,start_time:format=duration',
      '-of', 'json',
      outputVideoPath,
    ],
    { timeoutMs: 25_000 },
  );
  const parsed = JSON.parse(stdout) as {
    streams?: Array<{ codec_type?: string; width?: number; height?: number; duration?: string; nb_frames?: string; start_time?: string }>;
    format?: { duration?: string };
  };
  const v = parsed.streams?.find((s) => s.codec_type === 'video');
  const a = parsed.streams?.find((s) => s.codec_type === 'audio');
  if (!v) throw new Error('Exported MP4 is missing its video stream.');
  if (!a) throw new Error('Exported MP4 is missing its audio stream.');

  const fmtDur = Number(parsed.format?.duration || 0);
  const vDur = Number(v.duration || fmtDur || 0);
  const aDur = Number(a.duration || fmtDur || 0);
  if (!Number.isFinite(vDur) || vDur <= 0 || !Number.isFinite(aDur) || aDur <= 0) {
    throw new Error('Exported MP4 reported invalid video or audio duration.');
  }
  const avSyncDeltaSec = Number(Math.abs(vDur - aDur).toFixed(3));
  const videoWidth = Number(v.width || 0);
  const videoHeight = Number(v.height || 0);
  const videoFrames = Number(v.nb_frames || 0) || undefined;
  return {
    videoDurationSec: Number(vDur.toFixed(3)),
    audioDurationSec: Number(aDur.toFixed(3)),
    avSyncDeltaSec,
    videoWidth,
    videoHeight,
    videoFrames,
  };
}

export async function validateRenderedProject(args: {
  segments: QuranAyahSegment[];
  index: QuranIndex;
  duration: number;
  renderSettings?: Partial<RenderSettings>;
  renderWidth?: number;
  renderHeight?: number;
  layoutReportPath?: string;
  layoutReport?: LayoutReportEntry[];
  speechIntervals?: Array<{ start: number; end: number }>;
  outputVideoPath?: string;
}): Promise<ProjectValidationReport> {
  const issues: string[] = [];
  const warnings: string[] = [];
  const width = args.renderWidth ?? 1080;
  const height = args.renderHeight ?? 1920;
  const settings = sanitizeRenderSettings(args.renderSettings);
  const safeFrame = getTikTokSafeFrame(width, height);
  const segments = [...args.segments].sort((a, b) => a.start - b.start);

  if (!segments.length) {
    issues.push('No Quran subtitle segments were generated.');
  }

  // 1. Canonical Arabic + strict ordered contiguous English (no cross-Ayah leakage / duplicates)
  const integrity = validateStoredProjectSegments(segments, args.index);
  if (!integrity.ok) {
    issues.push(`Text integrity violation: ${integrity.reason || 'invalid verse text boundaries or English carryover'}`);
  }
  for (const seg of segments) {
    const verse = args.index.byRef.get(`${seg.surah}:${seg.ayah}`);
    if (!verse) {
      issues.push(`Unknown Quran verse reference ${seg.surah}:${seg.ayah}.`);
      continue;
    }
    const segAr = getDisplayArabicWords(seg.arabic).join(' ').trim();
    const fullAr = getDisplayArabicWords(verse.arabic).join(' ').trim();
    if (!segAr || !fullAr.includes(segAr)) {
      issues.push(`Non-canonical or reordered Arabic segment on ${seg.surah}:${seg.ayah} at ${seg.start.toFixed(2)}s.`);
    }
  }

  // 1b. Delimiter / quote pairing audit:
  // Canonical Mustafa Khattab translations span quotes across consecutive ayahs (e.g. 36:59 opens “ and 36:64 closes ”).
  // Distinguish verified canonical cross-verse quotes (warning/info) from synthetic/corrupted unpaired quotes or broken ˹...˺ brackets (hard fail).
  const canonicalCrossVerseRefs: string[] = [];
  const syntheticUnpairedRefs: string[] = [];
  const brokenHalfBracketRefs: string[] = [];
  for (const seg of segments) {
    const ref = `${seg.surah}:${seg.ayah}`;
    const en = String(seg.english || '');
    const verse = args.index.byRef.get(ref);
    const fullEn = String(verse?.english || '');

    const openHalf = (en.match(/˹/g) || []).length;
    const closeHalf = (en.match(/˺/g) || []).length;
    if (openHalf !== closeHalf) {
      brokenHalfBracketRefs.push(ref);
      issues.push(`Unbalanced half-brackets ˹...˺ on ${ref} at ${seg.start.toFixed(2)}s ("${en}").`);
    }

    const openQuotes = (en.match(/“/g) || []).length;
    const closeQuotes = (en.match(/”/g) || []).length;
    if (openQuotes !== closeQuotes) {
      const fullOpen = (fullEn.match(/“/g) || []).length;
      const fullClose = (fullEn.match(/”/g) || []).length;
      const isCanonical = fullEn.length > 0 && fullEn.includes(en.trim()) && fullOpen !== fullClose;
      if (isCanonical) {
        if (!canonicalCrossVerseRefs.includes(ref)) {
          canonicalCrossVerseRefs.push(ref);
        }
      } else if (!fullEn || !fullEn.includes(en.trim())) {
        syntheticUnpairedRefs.push(ref);
        issues.push(`Synthetic/unpaired quote delimiter introduced on ${ref} at ${seg.start.toFixed(2)}s ("${en}").`);
      }
    }
  }
  if (canonicalCrossVerseRefs.length > 0) {
    warnings.push(
      `Canonical cross-verse quotation marks preserved verbatim from source translation on: ${canonicalCrossVerseRefs.join(', ')}.`,
    );
  }

  // 2. Arabic single-line rate & overcrowding checks
  let report: LayoutReportEntry[] = args.layoutReport || [];
  if (!report.length && args.layoutReportPath) {
    const raw = await fs.readFile(args.layoutReportPath, 'utf8').catch(() => '');
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) report = parsed as LayoutReportEntry[];
      } catch {}
    }
  }

  let singleLineCount = 0;
  const checkTarget = report.length === segments.length ? report : null;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const layout = computeSegmentTextLayout({ width, height, settings, segment: seg });
    const arLinesCount = checkTarget?.[i]?.arabicLines ?? layout.arLines.length;
    const enLinesCount = checkTarget?.[i]?.englishLines ?? layout.enLines.length;
    const fitsScreen = checkTarget?.[i]?.fitsScreen ?? layout.fitsScreen;

    if (arLinesCount === 1) {
      singleLineCount++;
    } else {
      // Detect unnecessary wrapping where clean single-line text already fits safe width at comfortable floor
      const isPortrait = height >= width;
      const resScale = Math.min(width, height) / 720;
      const baseArSize = Math.max(
        18,
        Math.round((isPortrait ? width * 0.040 : Math.min(width * 0.055, height * 0.072)) * settings.arabicSizeScale),
      );
      const comfortFloor = Math.min(
        baseArSize,
        Math.max(Math.round(24 * resScale), Math.round(baseArSize * 0.73)),
      );
      const fullArabicText = layout.arLines.join(' ').trim();
      // The renderer can keep near-fitting Arabic on one line with up to 12% centered X-fit.
      if (estimateArabicWidthPx(fullArabicText, comfortFloor) * 0.88 <= layout.maxArabicWidth) {
        issues.push(`Avoidable Arabic line wrap on ${seg.surah}:${seg.ayah} at ${seg.start.toFixed(2)}s ("${fullArabicText}").`);
      }
    }

    if (arLinesCount > 2) {
      issues.push(`Overcrowded Arabic caption (${arLinesCount} lines) on ${seg.surah}:${seg.ayah} at ${seg.start.toFixed(2)}s.`);
    }
    if (enLinesCount > 4) {
      issues.push(`Overcrowded English caption (${enLinesCount} lines) on ${seg.surah}:${seg.ayah} at ${seg.start.toFixed(2)}s.`);
    }
    if (!fitsScreen) {
      issues.push(`Caption overflows TikTok safe vertical height on ${seg.surah}:${seg.ayah} at ${seg.start.toFixed(2)}s.`);
    }

    const rep = checkTarget?.[i];
    if (rep) {
      if (rep.withinTikTokSafeZone === false) {
        const pb = rep.pixelBounds;
        const boundsMsg = pb
          ? ` [pixels x=${pb.minX}..${pb.maxX}, y=${pb.minY}..${pb.maxY}; safe x=${safeFrame.left}..${safeFrame.right}, y=${safeFrame.top}..${safeFrame.bottom}]`
          : '';
        issues.push(`Caption pixel bounds entered TikTok UI zone on ${seg.surah}:${seg.ayah} at ${seg.start.toFixed(2)}s${boundsMsg}.`);
      }
      if (
        rep.pixelBounds &&
        settings.verseRefPosition !== 'top-corner' &&
        settings.verseRefPosition !== 'bottom-corner'
      ) {
        const pbCenter = (rep.pixelBounds.minX + rep.pixelBounds.maxX) / 2;
        const maxCenterOffset = Math.round(width * 0.06);
        if (Math.abs(pbCenter - safeFrame.centerX) > maxCenterOffset) {
          issues.push(
            `Caption off-center on ${seg.surah}:${seg.ayah} at ${seg.start.toFixed(2)}s (center ${pbCenter.toFixed(1)}px vs target ${safeFrame.centerX}px).`,
          );
        }
      }
    }
  }

  const singleLineArabicRate = segments.length > 0 ? Number((singleLineCount / segments.length).toFixed(4)) : 1;
  if (segments.length >= 6 && singleLineArabicRate < 0.88) {
    issues.push(
      `Arabic single-line rate too low: ${(singleLineArabicRate * 100).toFixed(1)}% (${singleLineCount}/${segments.length}); expected near-100% single-line captions.`,
    );
  } else if (singleLineArabicRate < 0.99 && segments.length >= 4) {
    warnings.push(
      `Arabic single-line rate is ${(singleLineArabicRate * 100).toFixed(1)}% (${singleLineCount}/${segments.length}).`,
    );
  }

  // 3. Monotonicity & timing boundary checks
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end - seg.start < 0.10) {
      issues.push(`Invalid duration on segment ${seg.surah}:${seg.ayah} (${seg.start.toFixed(3)}s–${seg.end.toFixed(3)}s).`);
    }
    if (seg.end > args.duration + 0.12) {
      issues.push(`Segment ${seg.surah}:${seg.ayah} exceeds media duration (${seg.end.toFixed(2)}s > ${args.duration.toFixed(2)}s).`);
    }
    if (i > 0 && seg.start < segments[i - 1].end - 0.02) {
      issues.push(
        `Subtitle overlap between ${segments[i - 1].surah}:${segments[i - 1].ayah} (ends ${segments[i - 1].end.toFixed(3)}s) and ${seg.surah}:${seg.ayah} (starts ${seg.start.toFixed(3)}s).`,
      );
    }
  }

  // 4. Acoustic speech-interval coverage & mid-video rush check
  const intervals = (args.speechIntervals || [])
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start)
    .sort((a, b) => a.start - b.start);

  if (intervals.length && segments.length) {
    for (const seg of segments) {
      const hasSpeechOverlap = intervals.some((iv) => Math.min(seg.end, iv.end) - Math.max(seg.start, iv.start) >= 0.05);
      if (!hasSpeechOverlap) {
        const nearestDist = intervals.reduce(
          (best, iv) => Math.min(best, seg.end < iv.start ? iv.start - seg.end : seg.start - iv.end),
          Infinity,
        );
        if (nearestDist > 0.90) {
          issues.push(
            `Sync drift detected: segment ${seg.surah}:${seg.ayah} (${seg.start.toFixed(2)}s–${seg.end.toFixed(2)}s) sits ${nearestDist.toFixed(2)}s outside active recitation speech.`,
          );
        }
      }
    }

    const spanStart = segments[0].start;
    const spanEnd = segments[segments.length - 1].end;
    for (const iv of intervals) {
      if (iv.end - iv.start < 1.50) continue;
      if (iv.start < spanStart - 0.25 || iv.end > spanEnd + 0.25) continue;
      const covered = segments.some((seg) => Math.min(seg.end, iv.end) - Math.max(seg.start, iv.start) >= 0.15);
      if (!covered) {
        issues.push(
          `Mid-video sync gap: active speech block ${iv.start.toFixed(2)}s–${iv.end.toFixed(2)}s has no matching caption.`,
        );
      }
    }
  }

  // 5. Exported MP4 A/V duration & dimension verification
  let mp4Info: { videoDurationSec: number; audioDurationSec: number; avSyncDeltaSec: number; videoWidth: number; videoHeight: number } | undefined;
  if (args.outputVideoPath) {
    mp4Info = await probeExportedMp4Streams(args.outputVideoPath);
    if (mp4Info.videoWidth !== width || mp4Info.videoHeight !== height) {
      issues.push(
        `Exported MP4 dimensions mismatch (expected ${width}x${height}, got ${mp4Info.videoWidth}x${mp4Info.videoHeight}).`,
      );
    }
    if (mp4Info.avSyncDeltaSec > 0.20) {
      issues.push(
        `Exported MP4 A/V duration drift (${mp4Info.avSyncDeltaSec.toFixed(3)}s: video=${mp4Info.videoDurationSec}s, audio=${mp4Info.audioDurationSec}s).`,
      );
    }
    if (Math.abs(mp4Info.videoDurationSec - args.duration) > 0.45) {
      issues.push(
        `Exported MP4 duration mismatch against source (expected ${args.duration.toFixed(2)}s, got ${mp4Info.videoDurationSec.toFixed(2)}s).`,
      );
    }
  }

  // 6. Offset distribution summary (segment start vs first wordTiming start when available)
  const offsetDeltasMs: number[] = [];
  for (const seg of segments) {
    const wt = seg.wordTimings;
    if (wt && wt.length > 0 && Number.isFinite(wt[0].start)) {
      offsetDeltasMs.push(Math.round(Math.abs(seg.start - wt[0].start) * 1000));
    }
  }
  offsetDeltasMs.sort((a, b) => a - b);
  const syncOffsetStats = offsetDeltasMs.length > 0
    ? {
        samples: offsetDeltasMs.length,
        minMs: offsetDeltasMs[0],
        medianMs: offsetDeltasMs[Math.floor((offsetDeltasMs.length - 1) * 0.5)],
        p95Ms: offsetDeltasMs[Math.min(offsetDeltasMs.length - 1, Math.floor(offsetDeltasMs.length * 0.95))],
        maxMs: offsetDeltasMs[offsetDeltasMs.length - 1],
      }
    : undefined;

  const tikTokSafeAllFrames = report.length > 0
    ? report.every((r) => r.withinTikTokSafeZone !== false && r.fitsScreen !== false)
    : !issues.some((i) => i.includes('TikTok'));

  return {
    passed: issues.length === 0,
    checkedAt: new Date().toISOString(),
    segmentCount: segments.length,
    singleLineArabicCount: singleLineCount,
    singleLineArabicRate,
    tikTokSafeAllFrames,
    videoDurationSec: mp4Info?.videoDurationSec,
    audioDurationSec: mp4Info?.audioDurationSec,
    avSyncDeltaSec: mp4Info?.avSyncDeltaSec,
    videoWidth: mp4Info?.videoWidth,
    videoHeight: mp4Info?.videoHeight,
    syncOffsetStats,
    quoteAudit: {
      canonicalCrossVerseRefs,
      syntheticUnpairedRefs,
      brokenHalfBracketRefs,
    },
    issues,
    warnings,
  };
}
