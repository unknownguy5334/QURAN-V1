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
    const gap = next.start - cur.end;
    if (cur.end > next.start) {
      cur.end = Math.max(cur.start + 0.12, next.start);
    } else if (gap > 0 && gap <= 0.05) {
      // Snap only sub-2-frame continuity jitter; never bridge genuine breathing pauses (> 50ms).
      cur.end = next.start;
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

  for (let i = 0; i < count; i++) {
    const cur = timings[i];
    const curDur = Math.max(0.12, cur.end - cur.start);
    const prev = i > 0 ? timings[i - 1] : undefined;
    const next = i < count - 1 ? timings[i + 1] : undefined;

    const seamlessIn = Boolean(prev && Math.abs(cur.start - prev.end) <= 0.025);
    const seamlessOut = Boolean(next && Math.abs(next.start - cur.end) <= 0.025);
    cur.transitionInType = seamlessIn ? 'switch' : 'silence';
    cur.transitionOutType = seamlessOut ? 'switch' : 'silence';

    const isBenchmarkDipFade = animationType === 'fade' && exitAnimation === 'fade-only' && safeTransition >= 0.35;

    // 1. Caption MUST NEVER appear before its first word starts (inStart >= start).
    // 2. Continuous switches snap instantaneously at switch boundary (inEnd === inStart) EXCEPT
    //    when using the benchmark dip-to-black fade style (~0.23s fade-out + ~0.23s fade-in).
    // 3. Entry from silence uses an ultra-crisp ramp (<= 80ms), or ~0.23s for benchmark fade.
    cur.inStart = cur.start;
    if (seamlessIn && !isBenchmarkDipFade) {
      cur.inEnd = cur.inStart;
    } else if (isBenchmarkDipFade) {
      const dipInDur = Math.min(0.23, safeTransition * 0.50, curDur * 0.24);
      cur.inEnd = Math.min(cur.end, cur.inStart + dipInDur);
    } else {
      const crispInDur = Math.min(0.08, safeTransition * 0.25, curDur * 0.20);
      cur.inEnd = Math.min(cur.end, cur.inStart + crispInDur);
    }

    // 4. Caption MUST remain 100% opaque until its final word completes (outStart >= end),
    //    except benchmark dip-to-black which fades out the last ~0.23s before a back-to-back cut.
    // 5. Continuous switches hold full opacity right up to next.start with zero overlap double-draw.
    // 6. Pause exits fade out AFTER end strictly within available pause space before next.start.
    if (isBenchmarkDipFade) {
      const nextCeil = next ? next.start : duration;
      const availablePause = Math.max(0, nextCeil - cur.end);
      const dipDur = Math.min(0.23, safeTransition * 0.50, curDur * 0.24);
      if (availablePause >= dipDur) {
        cur.outStart = cur.end;
        cur.outEnd = Math.min(duration, cur.end + dipDur);
      } else {
        // Reserve full ~0.23s dip right before the next phrase starts (no overlap)
        cur.outEnd = Math.min(duration, nextCeil);
        cur.outStart = Math.max(cur.inEnd, cur.outEnd - dipDur);
      }
      cur.transitionOutType = seamlessOut ? 'switch' : 'silence';
    } else {
      cur.outStart = cur.end;
      if (exitAnimation === 'instant' || seamlessOut) {
        cur.outEnd = cur.end;
      } else {
        const nextCeil = next ? next.start : duration;
        const availablePause = Math.max(0, nextCeil - cur.end);
        const postFade = availablePause >= 0.05
          ? Math.min(0.22, safeTransition * 0.45, availablePause)
          : 0;
        cur.outEnd = Math.min(duration, cur.end + postFade);
      }
    }
  }

  // Final rounding and strict monotonic non-overlap enforcement across every adjacent pair.
  const preserveDipFadeOut = animationType === 'fade' && exitAnimation === 'fade-only' && safeTransition >= 0.35;
  const finalized = timings.map((item) => {
    const start = Number(Math.max(0, Math.min(duration, item.start)).toFixed(3));
    const end = Number(Math.max(start, Math.min(duration, item.end)).toFixed(3));
    const inStart = Number(Math.max(start, item.inStart).toFixed(3));
    const inEnd = Number(Math.max(inStart, Math.min(end, item.inEnd)).toFixed(3));
    const rawOutStart = preserveDipFadeOut ? item.outStart : Math.max(end, item.outStart);
    const outStart = Number(Math.max(inEnd, rawOutStart).toFixed(3));
    const outEnd = Number(Math.min(duration, Math.max(outStart, item.outEnd)).toFixed(3));
    return { ...item, start, end, inStart, inEnd, outStart, outEnd };
  });

  for (let i = 0; i < finalized.length - 1; i++) {
    const cur = finalized[i];
    const next = finalized[i + 1];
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
