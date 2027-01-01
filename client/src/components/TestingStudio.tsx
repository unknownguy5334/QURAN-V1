import React, { useEffect, useMemo, useRef, useState } from 'react';
import { prepareStudioSource, renderTestClip, rerenderProject } from '../lib/api';
import {
  buildAnimatedOverlayTimings,
  buildOverlayCssShadow,
  buildScrimGradientCss,
  computeCameraMotionTransform,
  computeColorMatrix3x3,
  computeEffectiveMotionDistance,
  evaluateOverlayAnimationFrame,
  isMatrixIdentity,
  matrix3x3ToSvgString,
  resolveEnglishColor,
  type OverlayFrameTransform,
} from '../lib/fxMath';
import { computeSegmentTextLayout, formatArabicForDigitalKhatt } from '../lib/textLayout';
import { StudioInspector } from './StudioInspector';
import {
  isBlackBackgroundMode,
  type AyahSegment,
  type BackgroundMode,
  type Project,
  type RenderSettings,
} from '../types';

interface TestingStudioProps {
  projects: Project[];
  activeProject: Project | null;
  settings: RenderSettings;
  onChangeSettings: (next: RenderSettings) => void;
  backgroundMode: BackgroundMode;
  onChangeBackgroundMode: (mode: BackgroundMode) => void;
  onProjectUpdated: (project: Project) => void;
  onProjectCreated: (project: Project) => void;
  onDownloadProjectMp4: (project: Project) => void;
  downloadingProjectId?: string | null;
  downloadProgress?: { loaded: number; total: number | null } | null;
  readyDownload?: {
    projectId: string;
    outputUrl: string;
    blobUrl: string;
    filename: string;
    sizeBytes: number;
  } | null;
}

const SAMPLE_PREVIEW_SEGMENT: AyahSegment = {
  id: 'preview-sample',
  surah: 19,
  ayah: 7,
  start: 43.5,
  end: 49.7,
  arabic: 'يَٰزَكَرِيَّا إِنَّا نُبَشِّرُكَ بِغُلَٰمٍ ٱسۡمُهُۥ يَحۡيَىٰ',
  english: '˹He was told,˺ “O Zachariah! Indeed, We give you the good news of ˹the birth of˺ a son, whose name will be John—',
  confidence: 1,
  source: 'transcript-alignment',
  isAyahEnd: false,
};

function formatClock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function TestingStudio({
  projects,
  activeProject,
  settings,
  onChangeSettings,
  backgroundMode,
  onChangeBackgroundMode,
  onProjectUpdated,
  onProjectCreated,
  onDownloadProjectMp4,
  downloadingProjectId,
  downloadProgress,
  readyDownload,
}: TestingStudioProps) {
  const studioProjects = useMemo(
    () => projects.filter((p) => Boolean(p.sourceFileUrl)),
    [projects],
  );

  const [selectedId, setSelectedId] = useState<string>('');
  const [sourceUrlInput, setSourceUrlInput] = useState('');
  const [sourceBusy, setSourceBusy] = useState(false);
  const [studioNotice, setStudioNotice] = useState<{ type: 'error' | 'success' | 'info'; text: string } | null>(null);

  const [previewMode, setPreviewMode] = useState<'live' | 'rendered-clip'>('live');
  const [testClipUrl, setTestClipUrl] = useState<string | null>(null);
  const [testClipMeta, setTestClipMeta] = useState<{ clipStart: number; clipDuration: number } | null>(null);
  const [renderingTest, setRenderingTest] = useState(false);
  const [rerenderingFull, setRerenderingFull] = useState(false);

  const [currentTime, setCurrentTime] = useState(0);
  const [playbackTime, setPlaybackTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [showTikTokOverlay, setShowTikTokOverlay] = useState(true);
  const [stageWidth, setStageWidth] = useState(340);
  const [animNonce, setAnimNonce] = useState(0);
  const [demoState, setDemoState] = useState<{
    elapsedSec: number;
    fadeOutSec: number;
    gapSec: number;
    fadeInSec: number;
  } | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const uploadRef = useRef<HTMLInputElement>(null);
  const demoRafRef = useRef<number | null>(null);

  useEffect(() => {
    if (selectedId && studioProjects.some((p) => p.id === selectedId)) return;
    if (activeProject?.sourceFileUrl) {
      setSelectedId(activeProject.id);
      return;
    }
    if (studioProjects.length > 0) {
      setSelectedId(studioProjects[0].id);
    }
  }, [activeProject, selectedId, studioProjects]);

  const currentProject = useMemo(
    () =>
      studioProjects.find((p) => p.id === selectedId) ||
      (activeProject?.sourceFileUrl ? activeProject : null) ||
      studioProjects[0] ||
      null,
    [studioProjects, selectedId, activeProject],
  );

  useEffect(() => {
    if (currentProject?.sourceUrl && !sourceUrlInput) {
      setSourceUrlInput(currentProject.sourceUrl);
    }
  }, [currentProject?.id, currentProject?.sourceUrl]);

  useEffect(() => {
    setTestClipUrl(currentProject?.testClipUrl || null);
    setTestClipMeta(null);
    setPreviewMode('live');
    setDemoState(null);
    const firstStart = currentProject?.recognizedAyahs?.[0]?.start ?? 0;
    setCurrentTime(firstStart);
    setPlaybackTime(firstStart);
    if (videoRef.current && currentProject?.sourceFileUrl) {
      videoRef.current.currentTime = firstStart;
    }
  }, [currentProject?.id]);

  useEffect(() => {
    if (!isPlaying) return;
    setDemoState(null);
    let rafId = 0;
    const tick = () => {
      if (videoRef.current) {
        setPlaybackTime(videoRef.current.currentTime);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [isPlaying]);

  useEffect(() => () => {
    if (demoRafRef.current !== null) cancelAnimationFrame(demoRafRef.current);
  }, []);

  useEffect(() => {
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 40) setStageWidth(rect.width);
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const segments = useMemo<AyahSegment[]>(() => {
    if (currentProject?.recognizedAyahs?.length) return currentProject.recognizedAyahs;
    return [SAMPLE_PREVIEW_SEGMENT];
  }, [currentProject]);

  const activeSegment = useMemo<AyahSegment>(() => {
    const direct =
      segments.find((s) => currentTime >= s.start && currentTime < s.end) ||
      segments.find((s) => currentTime >= s.start - 0.01 && currentTime <= s.end + 0.01);
    if (direct) return direct;
    let closest = segments[0];
    let bestDist = Infinity;
    for (const seg of segments) {
      const dist = Math.min(Math.abs(currentTime - seg.start), Math.abs(currentTime - seg.end));
      if (dist < bestDist) {
        bestDist = dist;
        closest = seg;
      }
    }
    return closest || SAMPLE_PREVIEW_SEGMENT;
  }, [segments, currentTime]);

  const videoDuration = currentProject?.duration || 58;
  const { renderTargetW, renderTargetH } = useMemo(() => {
    if (backgroundMode === 'black-4-3') {
      return { renderTargetW: 1280, renderTargetH: 960 };
    }
    if (backgroundMode === 'black-3-2') {
      return { renderTargetW: 1440, renderTargetH: 960 };
    }
    if (backgroundMode === 'black-16-9') {
      return { renderTargetW: 1920, renderTargetH: 1080 };
    }
    if (backgroundMode === 'black') {
      return { renderTargetW: 1080, renderTargetH: 1920 };
    }
    const rawW = currentProject?.sourceWidth && currentProject.sourceWidth >= 160 ? currentProject.sourceWidth : 1080;
    const rawH = currentProject?.sourceHeight && currentProject.sourceHeight >= 160 ? currentProject.sourceHeight : 1920;
    const maxDim = Math.max(rawW, rawH);
    const scale = maxDim > 1920 ? 1920 / maxDim : 1;
    return {
      renderTargetW: Math.max(160, Math.round((rawW * scale) / 2) * 2),
      renderTargetH: Math.max(160, Math.round((rawH * scale) / 2) * 2),
    };
  }, [backgroundMode, currentProject?.sourceWidth, currentProject?.sourceHeight]);
  const aspectRatioStyle = `${renderTargetW} / ${renderTargetH}`;
  const isLandscapeStage = renderTargetW > renderTargetH;
  const resolutionScale = Math.min(renderTargetW, renderTargetH) / 720;
  const previewScaleFromRender = stageWidth / Math.max(1, renderTargetW);

  // Compute layout at the exact target video resolution and scale cleanly to preview stageWidth
  // so line breaks, font proportions, and TikTok safe margins match FFmpeg 1:1.
  const textLayout = useMemo(
    () =>
      computeSegmentTextLayout({
        width: renderTargetW,
        height: renderTargetH,
        settings: isBlackBackgroundMode(backgroundMode) ? { ...settings, lockFontSize: true } : settings,
        segment: activeSegment,
      }),
    [renderTargetW, renderTargetH, backgroundMode, settings, activeSegment],
  );
  const safeFrame = textLayout.safeFrame;
  const safeLeftPct = (safeFrame.left / renderTargetW) * 100;
  const safeTopPct = (safeFrame.top / renderTargetH) * 100;
  const safeWidthPct = (safeFrame.maxContentWidth / renderTargetW) * 100;
  const safeHeightPct = (safeFrame.maxContentHeight / renderTargetH) * 100;
  const safeCenterXPct = (textLayout.centerX / renderTargetW) * 100;
  const safeBottomPct = 100 - (safeFrame.bottom / renderTargetH) * 100;
  const previewArPx = textLayout.arSize * previewScaleFromRender;
  const previewEnPx = textLayout.enSize * previewScaleFromRender;
  const previewGapPx = textLayout.gap * previewScaleFromRender;
  const previewEnglishMaxWPx = Math.round(textLayout.maxEnglishWidth * previewScaleFromRender);
  const previewEnLetterSpacing = Number((settings.englishLetterSpacing * resolutionScale).toFixed(2));

  const s = settings.textShadowStrength;
  const strokeScale = settings.textStrokeWidthScale;
  const overlayTextShadow = buildOverlayCssShadow(settings, backgroundMode);
  const useStroke = backgroundMode === 'original' && strokeScale > 0.02 && (s > 0.02 || strokeScale > 0.02);
  const overlayStroke = useStroke
    ? `${Math.max(0.15, 0.45 * Math.max(0.2, s) * strokeScale).toFixed(2)}px rgba(0,0,0,${Math.min(0.92, 0.68 * Math.max(0.4, s)).toFixed(2)})`
    : undefined;
  const englishColor = resolveEnglishColor(settings);
  const previewArInkStroke = `${(1.20 * resolutionScale * previewScaleFromRender).toFixed(2)}px ${settings.textColor}`;
  const previewEnInkStroke = `${((settings.englishFontStyle === 'regular' ? 0.35 : 0.75) * resolutionScale * previewScaleFromRender).toFixed(2)}px ${englishColor}`;

  // Compute exact SVG video filter chain matching backend RGB pipeline
  const colorMatrix = computeColorMatrix3x3(settings);
  const hasMatrix = !isMatrixIdentity(colorMatrix);
  const colorMatrixStr = matrix3x3ToSvgString(colorMatrix);
  const hasExp = Math.abs(settings.videoExposure - 1) > 0.005;
  const hasContrastOrFade = Math.abs(settings.videoContrast - 1) > 0.005 || settings.videoFade > 0.005;
  const hasSharpen = settings.videoSharpen > 0.01;
  const hasSoftFocus = settings.softFocus > 0.01;
  const hasDreamGlow = settings.dreamGlow > 0.01;
  const hasChromatic = settings.chromaticAberration > 0.01;
  const hasAnyVideoFilter = hasMatrix || hasExp || hasContrastOrFade || hasSharpen || hasSoftFocus || hasDreamGlow || hasChromatic;

  const toneSlope = settings.videoContrast * (1 - settings.videoFade);
  const toneIntercept = (0.5 - 0.5 * settings.videoContrast) * (1 - settings.videoFade) + settings.videoFade * (42 / 255);
  const sharpAmount = settings.videoSharpen * 0.6;
  const sharpKernel = `0 ${(-sharpAmount).toFixed(3)} 0 ${(-sharpAmount).toFixed(3)} ${(1 + 4 * sharpAmount).toFixed(3)} ${(-sharpAmount).toFixed(3)} 0 ${(-sharpAmount).toFixed(3)} 0`;
  const softSigma = Math.max(0.2, settings.softFocus * 2.2 * resolutionScale);
  const dreamSigma = Math.max(1.5, (4 + settings.dreamGlow * 14) * resolutionScale);
  const dreamOpacity = settings.dreamGlow * 0.55;
  const caShiftX = Math.max(0.8, Math.round(settings.chromaticAberration * 6) * resolutionScale);
  const caShiftY = caShiftX * 0.4;

  // Determine ordered pipeline input labels cleanly
  const stepNames = {
    afterMatrix: hasMatrix ? 'stepMatrix' : 'SourceGraphic',
    afterExp: hasExp ? 'stepExp' : (hasMatrix ? 'stepMatrix' : 'SourceGraphic'),
    afterTone: hasContrastOrFade ? 'stepTone' : (hasExp ? 'stepExp' : (hasMatrix ? 'stepMatrix' : 'SourceGraphic')),
  };
  const afterSharpIn = stepNames.afterTone;
  const afterSharpOut = hasSharpen ? 'stepSharp' : afterSharpIn;
  const afterSoftOut = hasSoftFocus ? 'stepSoft' : afterSharpOut;
  const afterDreamOut = hasDreamGlow ? 'stepDream' : afterSoftOut;

  const scrimGradient = buildScrimGradientCss(settings.scrimMode, settings.scrimStrength, settings.verticalPositionPct);
  const videoTransform = computeCameraMotionTransform(
    settings,
    videoDuration > 0 ? Math.min(1, Math.max(0, currentTime / videoDuration)) : 0,
  );

  const effectiveMotionPx = computeEffectiveMotionDistance(settings.animationType, settings.motionDistancePx);
  const previewMotionPx = Math.max(0, effectiveMotionPx * resolutionScale);

  const previewTimings = useMemo(
    () =>
      buildAnimatedOverlayTimings(
        segments,
        videoDuration,
        settings.transitionSeconds,
        settings.animationType,
        settings.exitAnimation,
      ),
    [segments, videoDuration, settings.transitionSeconds, settings.animationType, settings.exitAnimation],
  );

  function triggerEnterExitDemo() {
    setPreviewMode('live');
    if (demoRafRef.current !== null) {
      cancelAnimationFrame(demoRafRef.current);
      demoRafRef.current = null;
    }
    if (videoRef.current && !videoRef.current.paused) {
      videoRef.current.pause();
      setIsPlaying(false);
    }
    if (settings.animationType === 'instant') {
      setAnimNonce((n) => n + 1);
      return;
    }
    const fadeInSec = Math.max(0.15, settings.transitionSeconds);
    const fadeOutSec = settings.exitAnimation === 'instant' ? 0.04 : fadeInSec;
    const gapSec = 0.14;
    const totalSec = fadeOutSec + gapSec + fadeInSec;
    const startMs = performance.now();

    const step = (now: number) => {
      const elapsedSec = (now - startMs) / 1000;
      if (elapsedSec >= totalSec) {
        setDemoState(null);
        demoRafRef.current = null;
        return;
      }
      setDemoState({ elapsedSec, fadeOutSec, gapSec, fadeInSec });
      demoRafRef.current = requestAnimationFrame(step);
    };
    setDemoState({ elapsedSec: 0, fadeOutSec, gapSec, fadeInSec });
    demoRafRef.current = requestAnimationFrame(step);
  }

  const backdropStyle: React.CSSProperties | undefined =
    settings.textBackdrop === 'none'
      ? undefined
      : {
          background: `rgba(8, 12, 10, ${settings.textBackdropOpacity.toFixed(2)})`,
          border: settings.textBackdrop === 'glass-card' ? '1px solid rgba(255,255,255,0.22)' : undefined,
          padding: `${Math.round(18 * resolutionScale)}px ${Math.round(28 * resolutionScale)}px`,
          borderRadius: settings.textBackdrop === 'soft-pill' ? '999px' : `${Math.round(18 * resolutionScale)}px`,
        };

  function jumpToTime(sec: number) {
    const clamped = Math.max(0, Math.min(videoDuration, sec));
    setPreviewMode('live');
    setDemoState(null);
    setCurrentTime(clamped);
    setPlaybackTime(clamped);
    if (videoRef.current) {
      videoRef.current.currentTime = clamped;
    }
  }

  function togglePlay() {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) {
      void vid.play().catch(() => {});
      setIsPlaying(true);
    } else {
      vid.pause();
      setIsPlaying(false);
    }
  }

  async function handlePrepareSource(file: File | null) {
    if (!file && !sourceUrlInput.trim()) {
      setStudioNotice({ type: 'error', text: 'Paste a TikTok or video link first, or pick a file.' });
      return;
    }
    setSourceBusy(true);
    setStudioNotice(null);
    try {
      const result = await prepareStudioSource(file, file ? '' : sourceUrlInput.trim(), backgroundMode, settings);
      onProjectCreated(result.project);
      setSelectedId(result.project.id);
      setStudioNotice({
        type: 'success',
        text: result.reused
          ? 'Loaded existing background video and synced verses immediately.'
          : 'Background video queued for TajweedFormer V4 forced alignment.',
      });
    } catch (err) {
      setStudioNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not load source video into Studio.',
      });
    } finally {
      setSourceBusy(false);
      if (uploadRef.current) uploadRef.current.value = '';
    }
  }

  async function handleRenderTestClip() {
    if (!currentProject || renderingTest) return;
    setRenderingTest(true);
    setStudioNotice(null);
    try {
      const clipStart = Math.max(0, Number(currentTime.toFixed(2)));
      const res = await renderTestClip(currentProject.id, {
        backgroundMode,
        renderSettings: settings,
        clipStart,
        clipDuration: 8,
      });
      setTestClipUrl(res.previewUrl);
      setTestClipMeta({ clipStart: res.clipStart, clipDuration: res.clipDuration });
      setPreviewMode('rendered-clip');
      setStudioNotice({
        type: 'success',
        text: `Rendered 8s test clip from ${formatClock(res.clipStart)} with your current settings.`,
      });
    } catch (err) {
      setStudioNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not render 8s test clip.',
      });
    } finally {
      setRenderingTest(false);
    }
  }

  async function handleRerenderFull() {
    if (!currentProject || rerenderingFull) return;
    setRerenderingFull(true);
    setStudioNotice(null);
    try {
      const updated = await rerenderProject(currentProject.id, {
        backgroundMode,
        renderSettings: settings,
      });
      onProjectUpdated(updated);
      setStudioNotice({
        type: 'success',
        text: 'Full MP4 re-rendered with your updated color, FX, font, and animation settings.',
      });
    } catch (err) {
      setStudioNotice({
        type: 'error',
        text: err instanceof Error ? err.message : 'Could not re-render full video.',
      });
    } finally {
      setRerenderingFull(false);
    }
  }

  const verseRefBadge = `${activeSegment.surah}:${activeSegment.ayah}`;
  const isCornerRef = settings.verseRefPosition === 'top-corner' || settings.verseRefPosition === 'bottom-corner';
  const cornerRefOffsetPct = (settings.letterboxPct > 0 ? settings.letterboxPct : 0) + 4;

  return (
    <section className="studio-shell" aria-label="Testing and Style Studio">
      <svg width="0" height="0" aria-hidden="true" style={{ position: 'absolute', pointerEvents: 'none' }}>
        <defs>
          <filter id="studio-video-filter" x="-5%" y="-5%" width="110%" height="110%" colorInterpolationFilters="sRGB">
            {hasMatrix && (
              <feColorMatrix in="SourceGraphic" type="matrix" values={colorMatrixStr} result="stepMatrix" />
            )}
            {hasExp && (
              <feComponentTransfer in={stepNames.afterMatrix} result="stepExp">
                <feFuncR type="linear" slope={settings.videoExposure} intercept={0} />
                <feFuncG type="linear" slope={settings.videoExposure} intercept={0} />
                <feFuncB type="linear" slope={settings.videoExposure} intercept={0} />
              </feComponentTransfer>
            )}
            {hasContrastOrFade && (
              <feComponentTransfer in={stepNames.afterExp} result="stepTone">
                <feFuncR type="linear" slope={toneSlope} intercept={toneIntercept} />
                <feFuncG type="linear" slope={toneSlope} intercept={toneIntercept} />
                <feFuncB type="linear" slope={toneSlope} intercept={toneIntercept} />
              </feComponentTransfer>
            )}
            {hasSharpen && (
              <feConvolveMatrix
                in={afterSharpIn}
                order={3}
                kernelMatrix={sharpKernel}
                preserveAlpha={true}
                result="stepSharp"
              />
            )}
            {hasSoftFocus && (
              <feGaussianBlur
                in={afterSharpOut}
                stdDeviation={softSigma}
                edgeMode="duplicate"
                result="stepSoft"
              />
            )}
            {hasDreamGlow && (
              <>
                <feGaussianBlur
                  in={afterSoftOut}
                  stdDeviation={dreamSigma}
                  edgeMode="duplicate"
                  result="dreamBlur"
                />
                <feComponentTransfer in="dreamBlur" result="dreamScaled">
                  <feFuncR type="linear" slope={dreamOpacity} intercept={0} />
                  <feFuncG type="linear" slope={dreamOpacity} intercept={0} />
                  <feFuncB type="linear" slope={dreamOpacity} intercept={0} />
                </feComponentTransfer>
                <feBlend in={afterSoftOut} in2="dreamScaled" mode="screen" result="stepDream" />
              </>
            )}
            {hasChromatic && (
              <>
                <feColorMatrix in={afterDreamOut} type="matrix" values="1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0" result="caR" />
                <feOffset in="caR" dx={caShiftX} dy={caShiftY} result="caRShift" />
                <feColorMatrix in={afterDreamOut} type="matrix" values="0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0" result="caG" />
                <feColorMatrix in={afterDreamOut} type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0" result="caB" />
                <feOffset in="caB" dx={-caShiftX} dy={-caShiftY} result="caBShift" />
                <feComposite in="caRShift" in2="caG" operator="arithmetic" k1={0} k2={1} k3={1} k4={0} result="caRG" />
                <feComposite in="caRG" in2="caBShift" operator="arithmetic" k1={0} k2={1} k3={1} k4={0} result="stepCA" />
              </>
            )}
          </filter>

          <filter id="studio-grain-noise">
            <feTurbulence type="fractalNoise" baseFrequency="0.82" numOctaves="2" stitchTiles="stitch" />
            <feColorMatrix type="saturate" values="0" />
          </filter>
        </defs>
      </svg>

      <div className="studio-source-bar">
        <div className="studio-source-head">
          <div>
            <div className="section-kicker">TESTING &amp; STYLE STUDIO</div>
            <h2>Reel grading, FX, typography &amp; motion</h2>
          </div>
          {studioProjects.length > 0 && (
            <div className="studio-project-picker">
              <label htmlFor="studio-project-select">LOADED CLIP</label>
              <select
                id="studio-project-select"
                value={currentProject?.id || ''}
                onChange={(e) => setSelectedId(e.target.value)}
              >
                {studioProjects.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.sourceName} · {formatClock(item.duration || 0)} · {item.backgroundMode === 'black-4-3' ? 'Black 4:3' : item.backgroundMode === 'black-3-2' ? 'Black 3:2' : item.backgroundMode === 'black-16-9' ? 'Black 16:9' : item.backgroundMode === 'black' ? 'Black 9:16' : 'Original'}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div className="studio-url-row">
          <input
            type="url"
            aria-label="TikTok or video link for Studio"
            value={sourceUrlInput}
            onChange={(e) => setSourceUrlInput(e.target.value)}
            placeholder="Paste a TikTok or video link (loads existing clips instantly)..."
            disabled={sourceBusy}
          />
          <button
            type="button"
            className="studio-secondary-btn"
            onClick={() => void handlePrepareSource(null)}
            disabled={sourceBusy || !sourceUrlInput.trim()}
          >
            {sourceBusy ? 'Loading…' : 'Load link'}
          </button>
          <button
            type="button"
            className="studio-secondary-btn"
            onClick={() => uploadRef.current?.click()}
            disabled={sourceBusy}
          >
            Upload clip
          </button>
          <input
            ref={uploadRef}
            type="file"
            aria-label="Upload video file into Studio"
            accept="video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handlePrepareSource(f);
            }}
          />
        </div>
      </div>

      {studioNotice && (
        <div className={`notice ${studioNotice.type}`} role="status">
          <span>{studioNotice.type === 'error' ? '!' : studioNotice.type === 'success' ? '✓' : 'i'}</span>
          {studioNotice.text}
          <button type="button" onClick={() => setStudioNotice(null)}>×</button>
        </div>
      )}

      <div className="studio-workspace">
        <div className="studio-stage-column">
          <div className="studio-stage-toolbar">
            <div className="studio-segmented" role="tablist" aria-label="Preview mode">
              <button
                type="button"
                role="tab"
                aria-selected={previewMode === 'live'}
                className={previewMode === 'live' ? 'active' : ''}
                onClick={() => setPreviewMode('live')}
              >
                Live CSS Preview
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={previewMode === 'rendered-clip'}
                className={previewMode === 'rendered-clip' ? 'active' : ''}
                onClick={() => { if (testClipUrl) setPreviewMode('rendered-clip'); }}
                disabled={!testClipUrl}
              >
                Rendered 8s MP4
              </button>
            </div>
            <div className="studio-toolbar-right">
              {previewMode === 'live' && (
                <>
                  <button
                    type="button"
                    className="studio-replay-btn"
                    onClick={() => {
                      setDemoState(null);
                      setAnimNonce((n) => n + 1);
                    }}
                  >
                    Replay
                  </button>
                  <button
                    type="button"
                    className="studio-replay-btn"
                    onClick={triggerEnterExitDemo}
                  >
                    Test Enter &amp; Exit
                  </button>
                </>
              )}
              <button
                type="button"
                className={`studio-replay-btn ${showTikTokOverlay ? 'active' : ''}`}
                aria-pressed={showTikTokOverlay}
                onClick={() => setShowTikTokOverlay((v) => !v)}
              >
                TikTok Safe UI
              </button>
              <span className="studio-stage-dims">
                {backgroundMode === 'black-4-3'
                  ? '1280 × 960 · Black 4:3'
                  : backgroundMode === 'black-3-2'
                    ? '1440 × 960 · Black 3:2'
                    : backgroundMode === 'black-16-9'
                      ? '1920 × 1080 · Black 16:9'
                      : backgroundMode === 'black'
                        ? '1080 × 1920 · Black 9:16'
                        : `${renderTargetW} × ${renderTargetH} · BT.709`}
              </span>
            </div>
          </div>

          {(() => {
            const tikTokHud = showTikTokOverlay ? (
              <div className="tiktok-ui-hud" aria-hidden="true" data-testid="tiktok-ui-hud">
                <div
                  className="tiktok-safe-guide"
                  style={{
                    left: `${safeLeftPct.toFixed(2)}%`,
                    top: `${safeTopPct.toFixed(2)}%`,
                    width: `${safeWidthPct.toFixed(2)}%`,
                    height: `${safeHeightPct.toFixed(2)}%`,
                  }}
                />
                <div className="tiktok-top-chrome">
                  <span>Following</span>
                  <span className="active">For You</span>
                </div>
                <div className="tiktok-right-rail">
                  <div className="tiktok-avatar">
                    <span>QD</span>
                    <i>+</i>
                  </div>
                  <div className="tiktok-action">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z" /></svg>
                  </div>
                  <div className="tiktok-action">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" /></svg>
                  </div>
                  <div className="tiktok-action">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M17 3H7c-1.1 0-2 .9-2 2v16l7-3 7 3V5c0-1.1-.9-2-2-2z" /></svg>
                  </div>
                  <div className="tiktok-action">
                    <svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11c.54.5 1.25.81 2.04.81 1.66 0 3-1.34 3-3s-1.34-3-3-3-3 1.34-3 3c0 .24.04.47.09.7L8.04 9.81C7.5 9.31 6.79 9 6 9c-1.66 0-3 1.34-3 3s1.34 3 3 3c.79 0 1.5-.31 2.04-.81l7.12 4.16c-.05.21-.08.43-.08.65 0 1.61 1.31 2.92 2.92 2.92s2.92-1.31 2.92-2.92c0-1.61-1.31-2.92-2.92-2.92z" /></svg>
                  </div>
                  <div className="tiktok-disc">QD</div>
                </div>
                <div className="tiktok-bottom-chrome">
                  <strong>{settings.watermarkText.trim() || '@quranicdeen'}</strong>
                  <small>♫ Original sound - Quranic Recitation</small>
                </div>
              </div>
            ) : null;

            return previewMode === 'rendered-clip' && testClipUrl ? (
            <div className="studio-canvas-frame">
              <div className="studio-video-box" style={{ aspectRatio: aspectRatioStyle, maxWidth: isLandscapeStage ? 520 : undefined }}>
                <video
                  key={testClipUrl}
                  src={testClipUrl}
                  controls
                  autoPlay
                  playsInline
                  data-testid="studio-rendered-video"
                  className="studio-rendered-video"
                />
                {tikTokHud}
              </div>
              {testClipMeta && (
                <div className="studio-rendered-caption">
                  Exact FFmpeg clip · {formatClock(testClipMeta.clipStart)}–{formatClock(testClipMeta.clipStart + testClipMeta.clipDuration)}
                </div>
              )}
            </div>
          ) : (
            <div className="studio-canvas-frame">
              <div
                ref={stageRef}
                className="studio-video-box"
                data-testid="studio-live-stage"
                style={{ aspectRatio: aspectRatioStyle, maxWidth: isLandscapeStage ? 520 : undefined }}
              >
                {backgroundMode === 'original' && currentProject?.sourceFileUrl ? (
                  <video
                    ref={videoRef}
                    src={currentProject.sourceFileUrl}
                    muted={isMuted}
                    playsInline
                    preload="metadata"
                    className="studio-source-video"
                    style={{
                      filter: hasAnyVideoFilter ? 'url(#studio-video-filter)' : undefined,
                      transform: videoTransform !== 'none' ? videoTransform : undefined,
                    }}
                    onLoadedMetadata={() => {
                      if (videoRef.current && currentTime > 0) {
                        videoRef.current.currentTime = currentTime;
                      }
                    }}
                    onTimeUpdate={() => {
                      if (videoRef.current) setCurrentTime(videoRef.current.currentTime);
                    }}
                    onPlay={() => setIsPlaying(true)}
                    onPause={() => setIsPlaying(false)}
                    onClick={togglePlay}
                  />
                ) : (
                  <div className="studio-black-backdrop" />
                )}

                {backgroundMode === 'original' && (
                  <div
                    className="studio-dim-layer"
                    data-testid="studio-dim-layer"
                    style={{ background: `rgba(0, 0, 0, ${settings.videoDimOpacity})` }}
                  />
                )}

                {backgroundMode === 'original' && settings.filmGrain > 0.01 && (
                  <div
                    className="studio-grain-layer"
                    data-testid="studio-grain-layer"
                    style={{ opacity: Math.min(0.65, settings.filmGrain * 0.55) }}
                  >
                    <svg width="100%" height="100%" aria-hidden="true">
                      <rect width="100%" height="100%" filter="url(#studio-grain-noise)" />
                    </svg>
                  </div>
                )}

                {backgroundMode === 'original' && settings.vhsScanlines > 0.01 && (
                  <div
                    className="studio-scanlines-layer"
                    data-testid="studio-scanlines-layer"
                    style={{
                      backgroundImage: `repeating-linear-gradient(to bottom, rgba(0,0,0,${Math.min(0.45, settings.vhsScanlines * 0.34).toFixed(3)}) 0px, rgba(0,0,0,${Math.min(0.45, settings.vhsScanlines * 0.34).toFixed(3)}) 1.5px, transparent 1.5px, transparent 3.5px)`,
                    }}
                  />
                )}

                {backgroundMode === 'original' && scrimGradient && (
                  <div
                    className="studio-scrim-layer"
                    data-testid="studio-scrim-layer"
                    style={{ background: scrimGradient }}
                  />
                )}

                {backgroundMode === 'original' && settings.vignetteStrength > 0.01 && (
                  <div
                    className="studio-vignette-layer"
                    data-testid="studio-vignette-layer"
                    style={{
                      background: `radial-gradient(ellipse at center, transparent ${Math.max(18, 56 - settings.vignetteStrength * 34).toFixed(0)}%, rgba(0,0,0,${(settings.vignetteStrength * 0.88).toFixed(2)}) 100%)`,
                    }}
                  />
                )}

                {backgroundMode === 'original' && settings.letterboxPct > 0 && (
                  <>
                    <div
                      className="studio-letterbox-bar top"
                      data-testid="studio-letterbox-top"
                      style={{ height: `${settings.letterboxPct}%` }}
                    />
                    <div
                      className="studio-letterbox-bar bottom"
                      data-testid="studio-letterbox-bottom"
                      style={{ height: `${settings.letterboxPct}%` }}
                    />
                  </>
                )}

                {isCornerRef && (
                  <div
                    className={`studio-corner-ref ${settings.verseRefPosition === 'top-corner' ? 'top' : 'bottom'}`}
                    style={{
                      left: `${safeLeftPct.toFixed(2)}%`,
                      [settings.verseRefPosition === 'top-corner' ? 'top' : 'bottom']: `${Math.max(
                        settings.verseRefPosition === 'top-corner' ? safeTopPct + 1 : safeBottomPct + 1,
                        cornerRefOffsetPct,
                      )}%`,
                    }}
                  >
                    {verseRefBadge}
                  </div>
                )}

                {settings.watermarkText.trim() && (
                  <div
                    className="studio-watermark"
                    data-testid="studio-watermark"
                    style={{
                      left: `${safeCenterXPct.toFixed(2)}%`,
                      bottom: `${Math.max(safeBottomPct + 1, (settings.letterboxPct > 0 ? settings.letterboxPct : 0) + 3.6)}%`,
                      opacity: settings.watermarkOpacity,
                    }}
                  >
                    {settings.watermarkText.trim()}
                  </div>
                )}

                {tikTokHud}

                {(() => {
                  const renderLiveOverlay = (
                    seg: AyahSegment,
                    layerKey: string,
                    frameOverride?: OverlayFrameTransform,
                    isCssStatic = false,
                  ) => {
                    const segLayout = seg.id === activeSegment.id
                      ? textLayout
                      : computeSegmentTextLayout({
                          width: renderTargetW,
                          height: renderTargetH,
                          settings: isBlackBackgroundMode(backgroundMode) ? { ...settings, lockFontSize: true } : settings,
                          segment: seg,
                        });
                    const arPx = segLayout.arSize * previewScaleFromRender;
                    const enPx = segLayout.enSize * previewScaleFromRender;
                    const gapPx = segLayout.gap * previewScaleFromRender;
                    const segCenterLeftPct = (segLayout.centerX / renderTargetW) * 100;
                    const segMaxWidthPct = (segLayout.safeFrame.maxContentWidth / renderTargetW) * 100;
                    const segTopPct = ((segLayout.stackTop + segLayout.totalStackHeight / 2) / renderTargetH) * 100;
                    const segRefBadge = `${seg.surah}:${seg.ayah}`;

                    const groupStyle: React.CSSProperties = frameOverride
                      ? {
                          left: `${segCenterLeftPct.toFixed(2)}%`,
                          width: `${segMaxWidthPct.toFixed(2)}%`,
                          top: `${segTopPct.toFixed(2)}%`,
                          opacity: frameOverride.opacity,
                          transform: `translate(-50%, -50%) translate3d(${frameOverride.translateX.toFixed(2)}px, ${frameOverride.translateY.toFixed(2)}px, 0) scale(${frameOverride.scale.toFixed(4)})`,
                          filter: frameOverride.blurPx > 0.05 ? `blur(${frameOverride.blurPx.toFixed(2)}px)` : undefined,
                          animationName: 'none',
                        }
                      : {
                          left: `${segCenterLeftPct.toFixed(2)}%`,
                          width: `${segMaxWidthPct.toFixed(2)}%`,
                          top: `${segTopPct.toFixed(2)}%`,
                          animationDuration:
                            settings.animationType === 'instant' || settings.animationType === 'arabic-first'
                              ? '0s'
                              : `${settings.transitionSeconds}s`,
                          ['--motion-px' as string]: `${previewMotionPx.toFixed(1)}px`,
                        };

                    const useStaggerCss = isCssStatic && settings.animationType === 'arabic-first';

                    return (
                      <div
                        key={layerKey}
                        className={`studio-overlay-group ${isCssStatic ? `anim-${settings.animationType}` : ''}`}
                        data-testid="studio-overlay-group"
                        data-anim-phase={frameOverride?.phase || 'css'}
                        style={groupStyle}
                      >
                        <div
                          className={`studio-overlay-content ${
                            settings.textBackdrop === 'soft-pill'
                              ? 'backdrop-soft-pill'
                              : settings.textBackdrop === 'glass-card'
                                ? 'backdrop-glass-card'
                                : ''
                          }`}
                          style={{
                            gap: `${gapPx.toFixed(1)}px`,
                            opacity: settings.textOpacity,
                            ...backdropStyle,
                          }}
                        >
                          {settings.verseRefPosition === 'above-arabic' && (
                            <div className="studio-inline-ref">{segRefBadge}</div>
                          )}
                          <div
                            className={`studio-overlay-arabic ${useStaggerCss ? 'anim-stagger-ar' : ''}`}
                            data-testid="studio-overlay-arabic"
                            dir="rtl"
                            lang="ar"
                            style={{
                              fontSize: `${arPx.toFixed(1)}px`,
                              color: settings.textColor,
                              textShadow: overlayTextShadow,
                              WebkitTextStroke: overlayStroke ?? previewArInkStroke,
                              animationDuration: useStaggerCss ? `${settings.transitionSeconds}s` : undefined,
                            }}
                          >
                            {segLayout.arLines.map((line, i) => (
                              <span key={i} className="studio-text-line" style={{ transform: `scaleX(${segLayout.arLineScaleX[i] ?? 1})`, transformOrigin: "center center" }}>{formatArabicForDigitalKhatt(line)}</span>
                            ))}
                          </div>
                          {settings.showEnglish && (
                            <div
                              className={`studio-overlay-english ${settings.englishFontStyle === 'regular' ? 'font-regular' : 'font-italic'} ${useStaggerCss ? 'anim-stagger-en' : ''}`}
                              data-testid="studio-overlay-english"
                              style={{
                                fontSize: `${enPx.toFixed(1)}px`,
                                maxWidth: `${previewEnglishMaxWPx}px`,
                                letterSpacing: previewEnLetterSpacing !== 0 ? `${previewEnLetterSpacing}px` : undefined,
                                color: englishColor,
                                textShadow: overlayTextShadow,
                                WebkitTextStroke: overlayStroke ?? previewEnInkStroke,
                                animationDuration: useStaggerCss ? `${settings.transitionSeconds}s` : undefined,
                                animationDelay: useStaggerCss ? `${Math.min(0.18, Math.max(0.06, settings.transitionSeconds * 0.28)).toFixed(2)}s` : undefined,
                              }}
                            >
                              {segLayout.enLines.map((line, i) => (
                                <span key={i} className="studio-text-line">{line}</span>
                              ))}
                            </div>
                          )}
                          {settings.verseRefPosition === 'below-english' && (
                            <div className="studio-inline-ref">{segRefBadge}</div>
                          )}
                        </div>
                      </div>
                    );
                  };

                  if (demoState) {
                    const { elapsedSec, fadeOutSec, gapSec, fadeInSec } = demoState;
                    let frame: OverlayFrameTransform;
                    if (elapsedSec < fadeOutSec) {
                      frame = evaluateOverlayAnimationFrame({
                        timeSec: elapsedSec,
                        timing: { inStart: -1, inEnd: -0.5, outStart: 0, outEnd: fadeOutSec },
                        animationType: settings.animationType,
                        exitAnimation: settings.exitAnimation,
                        motionPx: previewMotionPx,
                      });
                    } else if (elapsedSec < fadeOutSec + gapSec) {
                      frame = { opacity: 0, translateX: 0, translateY: 0, scale: 1, blurPx: 0, phase: 'after' };
                    } else {
                      const enterStart = fadeOutSec + gapSec;
                      frame = evaluateOverlayAnimationFrame({
                        timeSec: elapsedSec,
                        timing: { inStart: enterStart, inEnd: enterStart + fadeInSec, outStart: enterStart + fadeInSec + 1, outEnd: enterStart + fadeInSec + 2 },
                        animationType: settings.animationType,
                        exitAnimation: settings.exitAnimation,
                        motionPx: previewMotionPx,
                      });
                    }
                    return renderLiveOverlay(activeSegment, `demo-${activeSegment.id}`, frame, false);
                  }

                  if (isPlaying) {
                    const activeWindows = previewTimings.filter(
                      (t) => playbackTime >= t.inStart && playbackTime <= t.outEnd,
                    );
                    return activeWindows.map((t) => {
                      const frame = evaluateOverlayAnimationFrame({
                        timeSec: playbackTime,
                        timing: t,
                        animationType: settings.animationType,
                        exitAnimation: settings.exitAnimation,
                        motionPx: previewMotionPx,
                      });
                      return renderLiveOverlay(t.segment, `play-${t.segment.id}-${t.index}`, frame, false);
                    });
                  }

                  return renderLiveOverlay(
                    activeSegment,
                    `${activeSegment.id}-${settings.animationType}-${animNonce}`,
                    undefined,
                    true,
                  );
                })()}
              </div>

              <div className="studio-scrubber-bar">
                <button
                  type="button"
                  className="studio-transport-btn"
                  onClick={togglePlay}
                  disabled={!currentProject?.sourceFileUrl || isBlackBackgroundMode(backgroundMode)}
                  aria-label={isPlaying ? 'Pause preview video' : 'Play preview video'}
                >
                  {isPlaying ? 'Pause' : 'Play'}
                </button>
                <input
                  type="range"
                  aria-label="Scrub video timeline"
                  min={0}
                  max={Math.max(1, Number(videoDuration.toFixed(1)))}
                  step={0.1}
                  value={Math.min(videoDuration, currentTime)}
                  onChange={(e) => jumpToTime(Number(e.target.value))}
                />
                <span className="studio-time-readout">{formatClock(currentTime)} / {formatClock(videoDuration)}</span>
                <button
                  type="button"
                  className="studio-transport-btn"
                  onClick={() => setIsMuted((m) => !m)}
                  aria-label={isMuted ? 'Unmute audio' : 'Mute audio'}
                >
                  {isMuted ? 'Unmute' : 'Muted'}
                </button>
              </div>
            </div>
          );
          })()}

          {segments.length > 0 && (
            <div className="studio-phrase-strip">
              <div className="studio-strip-label">JUMP TO PHRASE (TEST BRIGHT &amp; DARK FRAMES)</div>
              <div className="studio-phrase-buttons">
                {segments.map((seg) => {
                  const isActive = seg.id === activeSegment.id;
                  return (
                    <button
                      key={seg.id}
                      type="button"
                      className={`studio-phrase-btn ${isActive ? 'active' : ''}`}
                      onClick={() => jumpToTime(seg.start + 0.1)}
                    >
                      <b>{formatClock(seg.start)}</b>
                      <span>{seg.surah}:{seg.ayah}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        <div className="studio-controls-column">
          <StudioInspector
            settings={settings}
            backgroundMode={backgroundMode}
            onChangeSettings={onChangeSettings}
            onChangeBackgroundMode={onChangeBackgroundMode}
            onReplayAnimation={() => {
              setDemoState(null);
              setAnimNonce((n) => n + 1);
            }}
            onTestEnterExit={triggerEnterExitDemo}
          />

          <div className="studio-actions">
            <button
              type="button"
              className="studio-test-btn"
              disabled={!currentProject || renderingTest || rerenderingFull}
              onClick={() => void handleRenderTestClip()}
            >
              {renderingTest ? <><span className="spinner small" /> Rendering 8s test…</> : 'Render 8s Test MP4'}
            </button>
            <button
              type="button"
              className="create-button"
              disabled={!currentProject || rerenderingFull || renderingTest || !currentProject?.recognizedAyahs?.length}
              onClick={() => void handleRerenderFull()}
            >
              {rerenderingFull ? <><span className="spinner" /> Rendering full video…</> : <>Apply &amp; Render Full MP4 <span>→</span></>}
            </button>
            {currentProject?.status === 'complete' && currentProject.outputUrl && (() => {
              const isDownloadingThis = downloadingProjectId === currentProject.id;
              const isReadyThis = Boolean(
                readyDownload &&
                readyDownload.projectId === currentProject.id &&
                readyDownload.outputUrl === currentProject.outputUrl,
              );
              const pct = downloadProgress?.total
                ? Math.min(100, Math.round((downloadProgress.loaded / downloadProgress.total) * 100))
                : null;
              const loadedMb = downloadProgress ? (downloadProgress.loaded / 1024 / 1024).toFixed(1) : '0.0';
              const totalMb = downloadProgress?.total ? (downloadProgress.total / 1024 / 1024).toFixed(1) : null;

              if (isReadyThis && readyDownload) {
                return (
                  <a
                    className="download-button studio-download-btn"
                    href={readyDownload.blobUrl}
                    download={readyDownload.filename}
                  >
                    Save Ready MP4 ({(readyDownload.sizeBytes / 1024 / 1024).toFixed(1)} MB) <span>↓</span>
                  </a>
                );
              }
              return (
                <button
                  type="button"
                  className="download-button studio-download-btn"
                  disabled={Boolean(downloadingProjectId)}
                  onClick={() => onDownloadProjectMp4(currentProject)}
                >
                  {isDownloadingThis ? (
                    <>
                      <span className="spinner small" />{' '}
                      {pct !== null
                        ? `Downloading ${pct}% (${loadedMb} / ${totalMb} MB)…`
                        : 'Preparing MP4 download…'}
                    </>
                  ) : (
                    <>Download Latest Full MP4 <span>↓</span></>
                  )}
                </button>
              );
            })()}
            <p className="studio-save-hint">
              Your adjustments automatically carry over as defaults whenever you create a new video.
            </p>
          </div>
        </div>
      </div>
    </section>
  );
}
