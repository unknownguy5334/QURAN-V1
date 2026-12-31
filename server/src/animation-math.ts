export type AnimationType =
  | 'smooth-motion'
  | 'fade-rise'
  | 'scale-in'
  | 'blur-reveal'
  | 'arabic-first'
  | 'fade'
  | 'fade-drop'
  | 'slide-tight'
  | 'slide-horizontal'
  | 'instant';

export type ExitAnimationType = 'mirror' | 'fade-only' | 'instant';

export interface TimingSegmentInput {
  id: string;
  surah: number;
  ayah: number;
  start: number;
  end: number;
  arabic: string;
  english: string;
  confidence?: number;
  source?: string;
  isAyahEnd?: boolean;
}

export interface AnimatedTimingWindow<T extends TimingSegmentInput = TimingSegmentInput> {
  index: number;
  segment: T;
  start: number;
  end: number;
  inStart: number;
  inEnd: number;
  outStart: number;
  outEnd: number;
  transitionInType: 'silence' | 'switch';
  transitionOutType: 'silence' | 'switch';
}

export interface OverlayFrameTransform {
  opacity: number;
  translateX: number;
  translateY: number;
  scale: number;
  blurPx: number;
  phase: 'before' | 'entering' | 'visible' | 'exiting' | 'after';
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

export function smoothstep01(u: number): number {
  const x = clamp(u, 0, 1);
  return x * x * (3 - 2 * x);
}

export function cosineEaseInOut01(u: number): number {
  const x = clamp(u, 0, 1);
  return 0.5 * (1 - Math.cos(Math.PI * x));
}

export function computeEffectiveMotionDistance(
  animationType: AnimationType,
  motionDistancePx: number,
): number {
  const clean = clamp(Math.round(motionDistancePx), 0, 64);
  if (animationType === 'instant' || animationType === 'fade') return 0;
  if (animationType === 'smooth-motion') {
    if (clean <= 0) return 0;
    return Math.min(18, Math.max(6, Math.round(clean * 0.42)));
  }
  if (animationType === 'slide-tight') {
    return Math.min(16, Math.round(clean * 0.5));
  }
  return clean;
}

export function computeSmoothMotionDistance(motionDistancePx: number): number {
  return computeEffectiveMotionDistance('smooth-motion', motionDistancePx);
}

export function normalizeRenderSegments<T extends TimingSegmentInput>(
  segments: T[],
  duration: number,
): T[] {
  const sorted = [...segments]
    .map((seg) => {
      const start = Math.max(0, Math.min(duration, Number(seg.start)));
      const end = Math.max(start, Math.min(duration, Number(seg.end)));
      return { ...seg, start, end };
    })
    .filter((seg) => Number.isFinite(seg.start) && Number.isFinite(seg.end) && seg.end - seg.start >= 0.12)
    .sort((a, b) => a.start - b.start || a.end - b.end);

  for (let i = 0; i < sorted.length - 1; i++) {
    const cur = sorted[i];
    const next = sorted[i + 1];
    if (cur.end > next.start) {
      cur.end = Math.max(cur.start + 0.12, next.start);
    } else if (cur.end < next.start) {
      // Always hold the current verse/phrase on screen until the next one begins
      // so there is never a blank black frame between verses or during pauses.
      cur.end = next.start;
    }
  }
  if (sorted.length > 0 && Number.isFinite(duration)) {
    const last = sorted[sorted.length - 1];
    if (last.end < duration) {
      last.end = duration;
    }
  }
  return sorted;
}

export function buildAnimatedOverlayTimings<T extends TimingSegmentInput>(
  segments: T[],
  duration: number,
  transitionSeconds = 0.5,
  animationType: AnimationType = 'fade-rise',
  exitAnimation: ExitAnimationType = 'mirror',
): AnimatedTimingWindow<T>[] {
  const normalized = normalizeRenderSegments(segments, duration);
  const count = normalized.length;
  if (!count) return [];

  if (animationType === 'instant') {
    return normalized.map((segment, index) => ({
      index,
      segment,
      start: Number(segment.start.toFixed(3)),
      end: Number(segment.end.toFixed(3)),
      inStart: Number(segment.start.toFixed(3)),
      inEnd: Number(segment.start.toFixed(3)),
      outStart: Number(segment.end.toFixed(3)),
      outEnd: Number(segment.end.toFixed(3)),
      transitionInType: index > 0 && Math.abs(segment.start - normalized[index - 1].end) <= 0.025 ? 'switch' : 'silence',
      transitionOutType: index < count - 1 && Math.abs(normalized[index + 1].start - segment.end) <= 0.025 ? 'switch' : 'silence',
    }));
  }

  const safeTransition = clamp(transitionSeconds, 0.15, 1.10);

  const timings: AnimatedTimingWindow<T>[] = normalized.map((segment, index) => ({
    index,
    segment,
    start: segment.start,
    end: segment.end,
    inStart: segment.start,
    inEnd: segment.start,
    outStart: segment.end,
    outEnd: segment.end,
    transitionInType: 'silence',
    transitionOutType: 'silence',
  }));

  const isBenchmarkDipFade =
    animationType === 'fade' && exitAnimation === 'fade-only' && safeTransition >= 0.35;
  const allowCrossfade = exitAnimation !== 'instant' && !isBenchmarkDipFade;

  for (let i = 0; i < count; i++) {
    const cur = timings[i];
    const curDur = Math.max(0.12, cur.end - cur.start);
    const prev = i > 0 ? timings[i - 1] : undefined;
    const next = i < count - 1 ? timings[i + 1] : undefined;

    const seamlessIn = Boolean(prev && Math.abs(cur.start - prev.end) <= 0.025);
    const seamlessOut = Boolean(next && Math.abs(next.start - cur.end) <= 0.025);
    cur.transitionInType = seamlessIn ? 'switch' : 'silence';
    cur.transitionOutType = seamlessOut ? 'switch' : 'silence';

    if (isBenchmarkDipFade) {
      // Exact timing measured frame-by-frame from BENCHMARK_CORRECT_VIDEO (1280x960 @ 30fps):
      // - Stationary text (0px shift, 0 scale, 0 blur)
      // - Linear ramp slope = 0.15/frame @ 30fps => 0.222s fade-out + 0.222s fade-in (~0.45s total)
      // - Zero overlap, 1 pure-black midpoint frame at the switch boundary (never multi-frame pauses)
      // - Final verse linearly fades out over the last 0.222s to 0 on the final frame
      const baseDip = Math.min(0.222, safeTransition * 0.50);
      const prevDur = prev ? Math.max(0.12, prev.end - prev.start) : curDur;
      const nextDur = next ? Math.max(0.12, next.end - next.start) : curDur;

      const inDip = Math.min(baseDip, prevDur * 0.28, curDur * 0.28);
      cur.inStart = cur.start;
      cur.inEnd = Math.min(cur.end, cur.inStart + inDip);

      const outDip = Math.min(baseDip, curDur * 0.28, nextDur * 0.28);
      cur.outEnd = cur.end;
      cur.outStart = Math.max(cur.inEnd, cur.outEnd - outDip);
      continue;
    }

    // 1. Caption MUST NEVER appear before its first word starts (inStart >= start).
    // 2. Entry from initial silence uses a crisp ramp (<= 80ms) for immediate legibility.
    // 3. On continuous switches (Smooth Motion, etc.), crossfade smoothly over [switchTime, switchTime + xfadeDur]
    //    so the new verse begins at its exact acoustic onset while the old verse gently fades/glides out.
    cur.inStart = cur.start;
    if (i === 0 || !seamlessIn) {
      const crispInDur = Math.min(0.08, safeTransition * 0.25, curDur * 0.20);
      cur.inEnd = Math.min(cur.end, cur.inStart + crispInDur);
    } else if (prev && allowCrossfade) {
      const prevDur = Math.max(0.12, prev.end - prev.start);
      const xfadeDur = Math.min(0.32, safeTransition * 0.90, prevDur * 0.35, curDur * 0.35);
      cur.inEnd = xfadeDur >= 0.04 ? Math.min(cur.end, cur.inStart + xfadeDur) : cur.inStart;
    } else {
      const crispInDur = Math.min(0.08, safeTransition * 0.25, curDur * 0.20);
      cur.inEnd = Math.min(cur.end, cur.inStart + crispInDur);
    }

    // 4. Caption remains 100% opaque right up to the next verse's start (or video end).
    cur.outStart = cur.end;
    if (exitAnimation === 'instant') {
      cur.outEnd = cur.end;
    } else if (seamlessOut && next) {
      const nextDur = Math.max(0.12, next.end - next.start);
      const xfadeDur = Math.min(0.32, safeTransition * 0.90, curDur * 0.35, nextDur * 0.35);
      cur.outEnd = xfadeDur >= 0.04 ? Math.min(duration, next.start + xfadeDur) : cur.end;
    } else {
      const nextCeil = next ? next.start : duration;
      const availablePause = Math.max(0, nextCeil - cur.end);
      const postFade = availablePause >= 0.05
        ? Math.min(0.22, safeTransition * 0.45, availablePause)
        : 0;
      cur.outEnd = Math.min(duration, cur.end + postFade);
    }
  }

  // Final rounding and strict monotonicity across every adjacent pair:
  // - Never allow a verse's exit to overlap a third verse (cur.outEnd <= next.inEnd <= next.outStart).
  // - In benchmark dip-fade or instant-exit mode, keep strictly non-overlapping (cur.outEnd <= next.inStart).
  const finalized = timings.map((item) => {
    const start = Number(Math.max(0, Math.min(duration, item.start)).toFixed(3));
    const end = Number(Math.max(start, Math.min(duration, item.end)).toFixed(3));
    const inStart = Number(Math.max(start, item.inStart).toFixed(3));
    const inEnd = Number(Math.max(inStart, Math.min(end, item.inEnd)).toFixed(3));
    const rawOutStart = isBenchmarkDipFade ? item.outStart : Math.max(end, item.outStart);
    const outStart = Number(Math.max(inEnd, rawOutStart).toFixed(3));
    const outEnd = Number(Math.min(duration, Math.max(outStart, item.outEnd)).toFixed(3));
    return { ...item, start, end, inStart, inEnd, outStart, outEnd };
  });

  for (let i = 0; i < finalized.length - 1; i++) {
    const cur = finalized[i];
    const next = finalized[i + 1];
    if (!allowCrossfade) {
      if (cur.outEnd > next.inStart) {
        cur.outEnd = Number(Math.max(cur.inStart, next.inStart).toFixed(3));
        if (cur.outStart > cur.outEnd) {
          cur.outStart = cur.outEnd;
        }
        if (cur.end > cur.outStart) {
          cur.end = cur.outStart;
        }
        if (cur.inEnd > cur.outStart) {
          cur.inEnd = cur.outStart;
        }
      }
      if (cur.transitionOutType === 'switch' && next.transitionInType === 'switch') {
        cur.outEnd = next.inStart;
        cur.outStart = Math.min(cur.outStart, cur.outEnd);
      }
    } else if (cur.transitionOutType === 'switch' && next.transitionInType === 'switch') {
      // Lock symmetric crossfade to [next.inStart, next.inEnd] with zero gap and no triple overlap.
      const maxOverlapEnd = Math.min(duration, next.inEnd, next.outStart);
      cur.outStart = next.inStart;
      cur.outEnd = Number(Math.max(cur.outStart, maxOverlapEnd).toFixed(3));
      next.inEnd = cur.outEnd;
    } else if (cur.outEnd > next.inStart) {
      cur.outEnd = Number(Math.max(cur.inStart, next.inStart).toFixed(3));
      if (cur.outStart > cur.outEnd) cur.outStart = cur.outEnd;
    }
  }

  return finalized;
}

export function evaluateOverlayAnimationFrame(args: {
  timeSec: number;
  timing: Pick<AnimatedTimingWindow, 'inStart' | 'inEnd' | 'outStart' | 'outEnd'>;
  animationType: AnimationType;
  exitAnimation: ExitAnimationType;
  motionPx: number;
  textOpacity?: number;
}): OverlayFrameTransform {
  const { timeSec, timing, animationType, exitAnimation, motionPx } = args;
  const maxOpacity = clamp(args.textOpacity ?? 1.0, 0.1, 1.0);

  if (timeSec < timing.inStart) {
    return { opacity: 0, translateX: 0, translateY: 0, scale: 1, blurPx: 0, phase: 'before' };
  }
  if (timeSec >= timing.outEnd) {
    return { opacity: 0, translateX: 0, translateY: 0, scale: 1, blurPx: 0, phase: 'after' };
  }
  if (animationType === 'instant') {
    return { opacity: maxOpacity, translateX: 0, translateY: 0, scale: 1, blurPx: 0, phase: 'visible' };
  }

  const fadeInDur = Math.max(0.001, timing.inEnd - timing.inStart);
  const fadeOutDur = Math.max(0.001, timing.outEnd - timing.outStart);

  if (timeSec < timing.inEnd) {
    const u = clamp((timeSec - timing.inStart) / fadeInDur, 0, 1);
    if (animationType === 'smooth-motion') {
      return {
        opacity: maxOpacity * smoothstep01(u),
        translateX: 0,
        translateY: motionPx * 0.5 * (1 + Math.cos(Math.PI * u)),
        scale: 1,
        blurPx: 0,
        phase: 'entering',
      };
    }

    const easeOutQuad = 1 - Math.pow(1 - u, 2);
    const invEase = Math.pow(1 - u, 2);
    let translateX = 0;
    let translateY = 0;
    let scale = 1;
    let blurPx = 0;

    if (animationType === 'scale-in') {
      scale = 0.91 + 0.09 * easeOutQuad;
    } else if (animationType === 'blur-reveal') {
      translateY = 4 * (1 - easeOutQuad);
      blurPx = Math.max(0, 6 * (1 - u));
    } else if (animationType === 'fade-rise' || animationType === 'slide-tight' || animationType === 'arabic-first') {
      const d = animationType === 'arabic-first' ? motionPx * 0.65 : motionPx;
      translateY = d * invEase;
    } else if (animationType === 'fade-drop') {
      translateY = -motionPx * invEase;
    } else if (animationType === 'slide-horizontal') {
      translateX = motionPx * invEase;
    }

    return {
      opacity: maxOpacity * u,
      translateX,
      translateY,
      scale,
      blurPx,
      phase: 'entering',
    };
  }

  if (timeSec <= timing.outStart || exitAnimation === 'instant' || timing.outEnd <= timing.outStart) {
    return { opacity: maxOpacity, translateX: 0, translateY: 0, scale: 1, blurPx: 0, phase: 'visible' };
  }

  const uOut = clamp((timeSec - timing.outStart) / fadeOutDur, 0, 1);
  const useExitMotion = exitAnimation === 'mirror';

  if (animationType === 'smooth-motion') {
    return {
      opacity: maxOpacity * (1 - smoothstep01(uOut)),
      translateX: 0,
      translateY: useExitMotion ? -motionPx * 0.5 * (1 - Math.cos(Math.PI * uOut)) : 0,
      scale: 1,
      blurPx: 0,
      phase: 'exiting',
    };
  }

  const easeInQuad = Math.pow(uOut, 2);
  let translateX = 0;
  let translateY = 0;
  let scale = 1;
  if (useExitMotion) {
    if (animationType === 'scale-in') {
      scale = 1 - 0.07 * easeInQuad;
    } else if (animationType === 'fade-rise' || animationType === 'slide-tight' || animationType === 'arabic-first') {
      const d = animationType === 'arabic-first' ? motionPx * 0.65 : motionPx;
      translateY = -d * easeInQuad;
    } else if (animationType === 'fade-drop') {
      translateY = motionPx * easeInQuad;
    } else if (animationType === 'slide-horizontal') {
      translateX = -motionPx * easeInQuad;
    }
  }

  return {
    opacity: maxOpacity * (1 - uOut),
    translateX,
    translateY,
    scale,
    blurPx: 0,
    phase: 'exiting',
  };
}
