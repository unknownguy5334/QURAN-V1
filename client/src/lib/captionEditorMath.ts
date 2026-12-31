import type { AyahSegment } from '../types';

export interface CaptionIssue {
  index: number;
  type: 'invalid-range' | 'overlap' | 'past-duration';
  message: string;
}

export function formatEditorTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00.00';
  const mins = Math.floor(seconds / 60);
  const rem = seconds - mins * 60;
  const whole = Math.floor(rem);
  const hundredths = Math.round((rem - whole) * 100);
  const carriedWhole = hundredths === 100 ? whole + 1 : whole;
  const safeHundredths = hundredths === 100 ? 0 : hundredths;
  const carriedMins = carriedWhole === 60 ? mins + 1 : mins;
  const safeWhole = carriedWhole === 60 ? 0 : carriedWhole;
  return `${carriedMins}:${String(safeWhole).padStart(2, '0')}.${String(safeHundredths).padStart(2, '0')}`;
}

export function roundTime(value: number): number {
  return Number(Math.max(0, value).toFixed(3));
}

export function findActiveCaptionIndex(segments: AyahSegment[], currentTime: number): number {
  if (!Number.isFinite(currentTime)) return -1;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (currentTime >= seg.start && currentTime <= seg.end) {
      return i;
    }
  }
  return -1;
}

export function detectCaptionIssues(segments: AyahSegment[], maxDuration?: number): CaptionIssue[] {
  const issues: CaptionIssue[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (!Number.isFinite(seg.start) || !Number.isFinite(seg.end) || seg.end <= seg.start) {
      issues.push({
        index: i,
        type: 'invalid-range',
        message: `Caption #${i + 1} ends before it starts.`,
      });
    }
    if (maxDuration && Number.isFinite(maxDuration) && seg.end > maxDuration + 0.05) {
      issues.push({
        index: i,
        type: 'past-duration',
        message: `Caption #${i + 1} runs past the end of the video (${maxDuration.toFixed(2)}s).`,
      });
    }
    if (i > 0 && seg.start < segments[i - 1].end - 0.01) {
      issues.push({
        index: i,
        type: 'overlap',
        message: `Caption #${i} and #${i + 1} overlap in timing.`,
      });
    }
  }
  return issues;
}

export function fixOverlappingCaptions(segments: AyahSegment[], maxDuration?: number): AyahSegment[] {
  const sorted = segments
    .map((s) => ({ ...s }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const limit = maxDuration && Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : Infinity;
  const minDur = 0.2;

  for (let i = 0; i < sorted.length; i++) {
    const curr = sorted[i];
    curr.start = roundTime(Math.min(curr.start, limit === Infinity ? curr.start : Math.max(0, limit - minDur)));
    curr.end = roundTime(Math.min(limit, Math.max(curr.start + minDur, curr.end)));
    if (i > 0) {
      const prev = sorted[i - 1];
      if (curr.start < prev.end) {
        if (prev.end - prev.start > minDur * 2 && curr.start > prev.start + minDur) {
          prev.end = roundTime(curr.start);
        } else {
          curr.start = roundTime(prev.end);
          if (curr.end <= curr.start) {
            curr.end = roundTime(Math.min(limit, curr.start + minDur));
          }
        }
      }
    }
  }
  return sorted;
}

export function nudgeCaptionTime(
  segment: AyahSegment,
  field: 'start' | 'end',
  deltaSec: number,
  maxDuration?: number,
): AyahSegment {
  const limit = maxDuration && Number.isFinite(maxDuration) && maxDuration > 0 ? maxDuration : Infinity;
  const minDur = 0.1;
  if (field === 'start') {
    const nextStart = roundTime(Math.max(0, Math.min(segment.end - minDur, segment.start + deltaSec)));
    return { ...segment, start: nextStart };
  }
  const nextEnd = roundTime(Math.max(segment.start + minDur, Math.min(limit, segment.end + deltaSec)));
  return { ...segment, end: nextEnd };
}

function splitWordsInHalf(text: string): [string, string] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length <= 1) return [text.trim(), text.trim()];
  const mid = Math.ceil(words.length / 2);
  return [words.slice(0, mid).join(' '), words.slice(mid).join(' ')];
}

export function splitCaptionSegment(
  segments: AyahSegment[],
  index: number,
  splitAtSec?: number,
): AyahSegment[] {
  const target = segments[index];
  if (!target) return segments;
  const duration = target.end - target.start;
  if (duration < 0.25) return segments;
  const midpoint = splitAtSec && splitAtSec > target.start + 0.1 && splitAtSec < target.end - 0.1
    ? roundTime(splitAtSec)
    : roundTime(target.start + duration / 2);
  const [arA, arB] = splitWordsInHalf(target.arabic);
  const [enA, enB] = splitWordsInHalf(target.english);
  const stamp = Date.now();
  const first: AyahSegment = {
    ...target,
    id: `${target.id}-a-${stamp}`,
    end: midpoint,
    arabic: arA,
    english: enA,
    isAyahEnd: false,
  };
  const second: AyahSegment = {
    ...target,
    id: `${target.id}-b-${stamp}`,
    start: midpoint,
    arabic: arB,
    english: enB,
  };
  return [...segments.slice(0, index), first, second, ...segments.slice(index + 1)];
}

export function mergeWithNextSegment(segments: AyahSegment[], index: number): AyahSegment[] {
  if (index < 0 || index >= segments.length - 1) return segments;
  const a = segments[index];
  const b = segments[index + 1];
  const merged: AyahSegment = {
    ...a,
    end: Math.max(a.end, b.end),
    arabic: [a.arabic.trim(), b.arabic.trim()].filter(Boolean).join(' '),
    english: [a.english.trim(), b.english.trim()].filter(Boolean).join(' '),
    isAyahEnd: b.isAyahEnd ?? a.isAyahEnd,
  };
  return [...segments.slice(0, index), merged, ...segments.slice(index + 2)];
}

export function moveSegment(segments: AyahSegment[], index: number, direction: -1 | 1): AyahSegment[] {
  const target = index + direction;
  if (target < 0 || target >= segments.length) return segments;
  const copy = segments.map((s) => ({ ...s }));
  const [item] = copy.splice(index, 1);
  copy.splice(target, 0, item);
  return copy;
}

export function segmentsEqual(a: AyahSegment[], b: AyahSegment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.surah !== y.surah ||
      x.ayah !== y.ayah ||
      Math.abs(x.start - y.start) > 0.0005 ||
      Math.abs(x.end - y.end) > 0.0005 ||
      x.arabic !== y.arabic ||
      x.english !== y.english ||
      Boolean(x.isAyahEnd) !== Boolean(y.isAyahEnd)
    ) {
      return false;
    }
  }
  return true;
}
