import React, { useEffect, useMemo, useRef, useState } from 'react';
import { getQuranAyah, openYasinTemplate, rerenderProject, updateProjectCaptions } from '../lib/api';
import {
  detectCaptionIssues,
  findActiveCaptionIndex,
  fixOverlappingCaptions,
  formatEditorTime,
  mergeWithNextSegment,
  nudgeCaptionTime,
  roundTime,
  segmentsEqual,
  splitCaptionSegment,
} from '../lib/captionEditorMath';
import { formatArabicForDigitalKhatt } from '../lib/textLayout';
import { DEFAULT_RENDER_SETTINGS, type AyahSegment, type BackgroundMode, type Project, type RenderSettings } from '../types';

interface CaptionEditorProps {
  projects: Project[];
  activeProject: Project | null;
  renderSettings: RenderSettings;
  onSelectProject: (project: Project) => void;
  onProjectUpdated: (project: Project) => void;
  onProjectCreated: (project: Project) => void;
  onDownloadProjectMp4: (project: Project) => void;
  downloadingProjectId: string | null;
  downloadProgress: { loaded: number; total: number | null } | null;
}

export function CaptionEditor({
  projects,
  activeProject,
  renderSettings,
  onSelectProject,
  onProjectUpdated,
  onProjectCreated,
  onDownloadProjectMp4,
  downloadingProjectId,
  downloadProgress,
}: CaptionEditorProps) {
  const editableProjects = useMemo(
    () => projects.filter((p) => p.status === 'complete' || (p.recognizedAyahs && p.recognizedAyahs.length > 0)),
    [projects],
  );

  const selectedProject = useMemo(() => {
    if (activeProject && editableProjects.some((p) => p.id === activeProject.id)) {
      return editableProjects.find((p) => p.id === activeProject.id) || activeProject;
    }
    return editableProjects.find((p) => p.isTemplate) || editableProjects[0] || null;
  }, [activeProject, editableProjects]);

  const [draftSegments, setDraftSegments] = useState<AyahSegment[]>([]);
  const [savedSegments, setSavedSegments] = useState<AyahSegment[]>([]);
  const [bgMode, setBgMode] = useState<BackgroundMode>('black-4-3');
  const [currentTime, setCurrentTime] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [saving, setSaving] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [templateBusy, setTemplateBusy] = useState(false);
  const [restoringIndex, setRestoringIndex] = useState<number | null>(null);
  const [notice, setNotice] = useState<{ type: 'error' | 'success' | 'info'; text: string } | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const loadedProjectIdRef = useRef<string | null>(null);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);

  // Sync draft when switching projects
  useEffect(() => {
    if (!selectedProject) {
      loadedProjectIdRef.current = null;
      setDraftSegments([]);
      setSavedSegments([]);
      return;
    }
    if (loadedProjectIdRef.current !== selectedProject.id) {
      const next = (selectedProject.recognizedAyahs || []).map((s) => ({ ...s }));
      loadedProjectIdRef.current = selectedProject.id;
      setDraftSegments(next);
      setSavedSegments(next);
      setBgMode(selectedProject.backgroundMode || 'black-4-3');
      setCurrentTime(0);
      setSelectedIndex(0);
      setNotice(null);
      if (videoRef.current) {
        videoRef.current.currentTime = 0;
      }
    }
  }, [selectedProject?.id, selectedProject?.recognizedAyahs]);

  const duration = selectedProject?.duration || 0;
  const isDirty = useMemo(() => !segmentsEqual(draftSegments, savedSegments), [draftSegments, savedSegments]);
  const issues = useMemo(() => detectCaptionIssues(draftSegments, duration || undefined), [draftSegments, duration]);
  const activeIdx = useMemo(() => findActiveCaptionIndex(draftSegments, currentTime), [draftSegments, currentTime]);
  const previewCaption = activeIdx >= 0 ? draftSegments[activeIdx] : null;
  const hasOverlaps = issues.some((x) => x.type === 'overlap');
  const hasInvalidRanges = issues.some((x) => x.type === 'invalid-range');

  const seekTo = (timeSec: number, idx?: number) => {
    const safeTime = Math.max(0, duration > 0 ? Math.min(duration, timeSec) : timeSec);
    setCurrentTime(safeTime);
    if (videoRef.current) {
      videoRef.current.currentTime = safeTime;
    }
    if (typeof idx === 'number') {
      setSelectedIndex(idx);
      const el = rowRefs.current[idx];
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
    }
  };

  const playSegment = (seg: AyahSegment, idx: number) => {
    seekTo(seg.start, idx);
    void videoRef.current?.play().catch(() => {});
  };

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      void v.play().catch(() => {});
    } else {
      v.pause();
    }
  };

  const updateSegment = (index: number, patch: Partial<AyahSegment>, shiftRest = false) => {
    setDraftSegments((prev) => {
      const next = prev.map((seg, i) => (i === index ? { ...seg, ...patch } : seg));
      if (shiftRest && ('start' in patch || 'end' in patch)) {
        const oldSeg = prev[index];
        const newSeg = next[index];
        const durationDelta = (newSeg.end - newSeg.start) - (oldSeg.end - oldSeg.start);
        const startDelta = newSeg.start - oldSeg.start;
        const totalDelta = durationDelta !== 0 ? durationDelta : startDelta;
        if (Math.abs(totalDelta) > 0.001) {
          for (let i = index + 1; i < next.length; i++) {
            next[i] = {
              ...next[i],
              start: roundTime(next[i].start + totalDelta),
              end: roundTime(next[i].end + totalDelta),
            };
          }
        }
      }
      return next;
    });
  };

  const handleDragScrub = (
    e: React.PointerEvent<HTMLElement>,
    index: number,
    field: 'start' | 'end',
  ) => {
    e.preventDefault();
    const startX = e.clientX;
    const initialVal = field === 'start' ? draftSegments[index].start : draftSegments[index].end;
    const targetEl = e.currentTarget;
    targetEl.setPointerCapture(e.pointerId);

    const onPointerMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      // 1 pixel = 0.05 seconds, or 0.01 if holding Shift
      const scale = moveEvent.shiftKey ? 0.01 : 0.05;
      const delta = dx * scale;
      const seg = draftSegments[index];
      if (!seg) return;

      if (field === 'start') {
        const nextStart = roundTime(Math.max(0, Math.min(seg.end - 0.1, initialVal + delta)));
        updateSegment(index, { start: nextStart }, true);
      } else {
        const nextEnd = roundTime(Math.max(seg.start + 0.1, duration > 0 ? Math.min(duration, initialVal + delta) : initialVal + delta));
        updateSegment(index, { end: nextEnd }, true);
      }
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      targetEl.releasePointerCapture(upEvent.pointerId);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };

    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
  };

  const handleNudge = (index: number, field: 'start' | 'end', delta: number) => {
    const seg = draftSegments[index];
    if (!seg) return;
    const limit = duration && Number.isFinite(duration) && duration > 0 ? duration : Infinity;
    const minDur = 0.1;
    if (field === 'start') {
      const nextStart = roundTime(Math.max(0, Math.min(seg.end - minDur, seg.start + delta)));
      updateSegment(index, { start: nextStart }, true);
    } else {
      const nextEnd = roundTime(Math.max(seg.start + minDur, Math.min(limit, seg.end + delta)));
      updateSegment(index, { end: nextEnd }, true);
    }
  };

  const handleSetToPlayhead = (index: number, field: 'start' | 'end') => {
    const targetTime = roundTime(currentTime);
    setDraftSegments((prev) => prev.map((seg, i) => {
      if (i !== index) return seg;
      if (field === 'start') {
        const nextStart = Math.min(targetTime, Math.max(0, seg.end - 0.1));
        return { ...seg, start: roundTime(nextStart) };
      }
      const nextEnd = Math.max(targetTime, seg.start + 0.1);
      return { ...seg, end: roundTime(duration > 0 ? Math.min(duration, nextEnd) : nextEnd) };
    }));
  };

  const handleAddCaption = (afterIndex?: number) => {
    const base = typeof afterIndex === 'number' ? draftSegments[afterIndex] : null;
    const start = base
      ? roundTime(base.end)
      : roundTime(currentTime);
    const end = roundTime(duration > 0 ? Math.min(duration, Math.max(start + 0.5, start + 3)) : start + 3);
    const refSurah = base?.surah || draftSegments[draftSegments.length - 1]?.surah || 36;
    const refAyah = base?.ayah || draftSegments[draftSegments.length - 1]?.ayah || 59;
    const newSeg: AyahSegment = {
      id: `cap-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      surah: refSurah,
      ayah: refAyah,
      start: end <= start ? Math.max(0, end - 1) : start,
      end: end <= start ? end : end,
      arabic: base?.arabic || 'بِسۡمِ ٱللَّهِ ٱلرَّحۡمَٰنِ ٱلرَّحِيمِ',
      english: base?.english || 'In the Name of Allah—the Most Compassionate, Most Merciful.',
      isAyahEnd: false,
      confidence: 1,
      source: 'transcript-alignment',
    };
    const next = typeof afterIndex === 'number'
      ? [...draftSegments.slice(0, afterIndex + 1), newSeg, ...draftSegments.slice(afterIndex + 1)]
      : [...draftSegments, newSeg].sort((a, b) => a.start - b.start);
    setDraftSegments(next);
    const newIdx = next.findIndex((s) => s.id === newSeg.id);
    if (newIdx >= 0) {
      setSelectedIndex(newIdx);
    }
    setNotice({ type: 'info', text: 'Added a new caption. Edit the text and timing, then save or render.' });
  };

  const handleDuplicate = (index: number) => {
    const src = draftSegments[index];
    if (!src) return;
    const segDur = Math.max(0.5, src.end - src.start);
    const start = roundTime(src.end);
    const end = roundTime(duration > 0 ? Math.min(duration, start + segDur) : start + segDur);
    const copy: AyahSegment = {
      ...src,
      id: `dup-${Date.now()}-${index}`,
      start: end <= start ? src.start : start,
      end,
    };
    const next = [...draftSegments.slice(0, index + 1), copy, ...draftSegments.slice(index + 1)];
    setDraftSegments(next);
    setSelectedIndex(index + 1);
  };

  const handleSplit = (index: number) => {
    const seg = draftSegments[index];
    if (!seg) return;
    const splitTime = currentTime > seg.start + 0.15 && currentTime < seg.end - 0.15 ? currentTime : undefined;
    const next = splitCaptionSegment(draftSegments, index, splitTime);
    if (next.length === draftSegments.length) {
      setNotice({ type: 'info', text: 'This caption is too short to split.' });
      return;
    }
    setDraftSegments(next);
    setNotice({ type: 'info', text: `Split caption #${index + 1} into two captions.` });
  };

  const handleMerge = (index: number) => {
    if (index >= draftSegments.length - 1) return;
    setDraftSegments(mergeWithNextSegment(draftSegments, index));
    setNotice({ type: 'info', text: `Merged captions #${index + 1} and #${index + 2}.` });
  };

  const handleDelete = (index: number) => {
    if (draftSegments.length <= 1) {
      setNotice({ type: 'error', text: 'Keep at least one caption in the video.' });
      return;
    }
    setDraftSegments((prev) => prev.filter((_, i) => i !== index));
    setSelectedIndex((prev) => Math.max(0, Math.min(prev, draftSegments.length - 2)));
  };

  const handleFixOverlaps = () => {
    setDraftSegments((prev) => fixOverlappingCaptions(prev, duration || undefined));
    setNotice({ type: 'success', text: 'Overlapping timestamps have been adjusted cleanly.' });
  };

  const handleRestoreCanonical = async (index: number) => {
    const seg = draftSegments[index];
    if (!seg) return;
    setRestoringIndex(index);
    setNotice(null);
    try {
      const ayah = await getQuranAyah(seg.surah, seg.ayah);
      updateSegment(index, {
        arabic: ayah.arabic,
        english: ayah.english,
        isAyahEnd: true,
      });
      setNotice({ type: 'success', text: `Loaded full Quran wording for ${seg.surah}:${seg.ayah}.` });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not load that Ayah.' });
    } finally {
      setRestoringIndex(null);
    }
  };

  const handleSave = async () => {
    if (!selectedProject || saving || rendering) return;
    if (hasInvalidRanges) {
      setNotice({ type: 'error', text: 'Fix any caption whose end time is before its start time before saving.' });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const updated = await updateProjectCaptions(selectedProject.id, draftSegments);
      const nextSegs = (updated.recognizedAyahs || []).map((s) => ({ ...s }));
      setDraftSegments(nextSegs);
      setSavedSegments(nextSegs);
      onProjectUpdated(updated);
      setNotice({ type: 'success', text: 'Edits saved. Click "Render Updated MP4" when you want to export them into the video.' });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not save edits.' });
    } finally {
      setSaving(false);
    }
  };

  const handleRender = async () => {
    if (!selectedProject || rendering) return;
    if (hasInvalidRanges) {
      setNotice({ type: 'error', text: 'Fix any caption whose end time is before its start time before rendering.' });
      return;
    }
    setRendering(true);
    setNotice({ type: 'info', text: 'Rendering your updated video. This usually takes 15–45 seconds…' });
    try {
      const settingsToUse: RenderSettings = {
        ...DEFAULT_RENDER_SETTINGS,
        ...(selectedProject.renderSettings || renderSettings),
      };
      const updated = await rerenderProject(selectedProject.id, {
        backgroundMode: bgMode,
        renderSettings: settingsToUse,
        segments: draftSegments,
        preserveCaptions: true,
      });
      const nextSegs = (updated.recognizedAyahs || []).map((s) => ({ ...s }));
      setDraftSegments(nextSegs);
      setSavedSegments(nextSegs);
      onProjectUpdated(updated);
      setNotice({ type: 'success', text: 'Your updated video is rendered and ready to watch or download.' });
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not render the updated video.' });
    } finally {
      setRendering(false);
    }
  };

  const handleTemplateAction = async (mode: 'open' | 'copy' | 'reset') => {
    setTemplateBusy(true);
    setNotice(null);
    try {
      const project = await openYasinTemplate(mode);
      loadedProjectIdRef.current = project.id;
      const segs = (project.recognizedAyahs || []).map((s) => ({ ...s }));
      setDraftSegments(segs);
      setSavedSegments(segs);
      setBgMode(project.backgroundMode || 'black-4-3');
      setCurrentTime(0);
      setSelectedIndex(0);
      if (mode === 'copy') {
        onProjectCreated(project);
        setNotice({ type: 'success', text: 'Created a fresh editable copy of the Surah Yasin 36:59–65 template.' });
      } else {
        onProjectUpdated(project);
        onSelectProject(project);
        setNotice({
          type: 'success',
          text: mode === 'reset'
            ? 'Reset the Surah Yasin template back to its original verified captions and timing.'
            : 'Opened the Surah Yasin 36:59–65 template.',
        });
      }
    } catch (err) {
      setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not load template.' });
    } finally {
      setTemplateBusy(false);
    }
  };

  const videoSrc = selectedProject?.outputUrl || selectedProject?.sourceFileUrl || '';
  const isDownloading = Boolean(selectedProject && downloadingProjectId === selectedProject.id);

  return (
    <section className="editor-shell" aria-label="Caption and timing editor">
      <div className="editor-header">
        <div>
          <div className="section-kicker">CAPTION &amp; TIMING EDITOR</div>
          <h2>Edit text &amp; timing</h2>
          <p className="editor-subcopy">Adjust Arabic text, English translation, or exact display times on any generated video, then re-render the MP4.</p>
        </div>

        <div className="editor-project-controls">
          <div className="editor-picker-wrap">
            <label htmlFor="editor-project-select">VIDEO TO EDIT</label>
            <select
              id="editor-project-select"
              value={selectedProject?.id || ''}
              onChange={(e) => {
                const found = editableProjects.find((p) => p.id === e.target.value);
                if (found) onSelectProject(found);
              }}
              disabled={!editableProjects.length}
            >
              {editableProjects.length === 0 && <option value="">No videos yet</option>}
              {editableProjects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.sourceName}{p.recognizedAyahs?.length ? ` (${p.recognizedAyahs.length} captions)` : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="editor-template-btns">
            <button
              type="button"
              className="studio-secondary-btn"
              onClick={() => void handleTemplateAction('copy')}
              disabled={templateBusy || rendering}
            >
              {templateBusy ? 'Loading…' : 'New Yasin Copy'}
            </button>
            {selectedProject?.isTemplate && (
              <button
                type="button"
                className="editor-ghost-btn"
                onClick={() => void handleTemplateAction('reset')}
                disabled={templateBusy || rendering}
              >
                Reset template
              </button>
            )}
          </div>
        </div>
      </div>

      {notice && (
        <div className={`notice ${notice.type}`} role="status" style={{ margin: '0 0 18px' }}>
          <span>{notice.type === 'error' ? '!' : notice.type === 'success' ? '✓' : 'i'}</span>
          {notice.text}
          <button type="button" onClick={() => setNotice(null)}>×</button>
        </div>
      )}

      {!selectedProject ? (
        <div className="editor-empty">
          <h3>Ready to edit your first video</h3>
          <p>Start with the fixed Surah Yasin 36:59–65 template right away, or generate a new video in Create Video.</p>
          <button
            type="button"
            className="create-button"
            style={{ maxWidth: 320, margin: '18px auto 0' }}
            onClick={() => void handleTemplateAction('open')}
            disabled={templateBusy}
          >
            Open Yasin Template <span>→</span>
          </button>
        </div>
      ) : (
        <div className="editor-layout">
          {/* Left Sticky Stage */}
          <aside className="editor-stage">
            <div className="editor-video-card">
              {videoSrc ? (
                <video
                  ref={videoRef}
                  className="editor-video"
                  controls
                  playsInline
                  src={videoSrc}
                  onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                  onPlay={() => setIsPlaying(true)}
                  onPause={() => setIsPlaying(false)}
                  onSeeked={(e) => setCurrentTime(e.currentTarget.currentTime)}
                />
              ) : (
                <div className="editor-video-missing">No video file available</div>
              )}

              {/* Transport & Time readout */}
              <div className="editor-transport">
                <button type="button" className="studio-transport-btn" onClick={togglePlay}>
                  {isPlaying ? 'Pause' : 'Play'}
                </button>
                <span className="editor-playhead-time">
                  {formatEditorTime(currentTime)} / {formatEditorTime(duration)}
                </span>
                {isDirty && <span className="editor-dirty-label">Unsaved</span>}
              </div>

              {/* Visual Caption Timeline */}
              {duration > 0 && (
                <div className="editor-timeline-wrap">
                  <div className="editor-timeline-bar" role="group" aria-label="Caption timeline">
                    {draftSegments.map((seg, idx) => {
                      const leftPct = Math.max(0, Math.min(100, (seg.start / duration) * 100));
                      const widthPct = Math.max(0.8, Math.min(100 - leftPct, ((seg.end - seg.start) / duration) * 100));
                      const isCurrent = idx === activeIdx;
                      const isSelected = idx === selectedIndex;
                      return (
                        <button
                          key={seg.id}
                          type="button"
                          className={`editor-timeline-block ${isCurrent ? 'current' : ''} ${isSelected ? 'selected' : ''}`}
                          style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                          title={`#${idx + 1} (${seg.surah}:${seg.ayah}) ${formatEditorTime(seg.start)}–${formatEditorTime(seg.end)}`}
                          onClick={() => seekTo(seg.start, idx)}
                        />
                      );
                    })}
                    <div
                      className="editor-timeline-cursor"
                      style={{ left: `${Math.max(0, Math.min(100, (currentTime / duration) * 100))}%` }}
                    />
                  </div>
                  <div className="editor-timeline-hint">Click any block to jump to that caption</div>
                </div>
              )}

              {/* Live Preview of Edited Caption at Current Playhead */}
              <div className="editor-live-preview">
                <div className="editor-live-preview-meta">
                  <span>LIVE CAPTION AT {formatEditorTime(currentTime)}</span>
                  {previewCaption ? (
                    <span>#{activeIdx + 1} · {previewCaption.surah}:{previewCaption.ayah}{previewCaption.isAyahEnd ? ' ۞' : ''}</span>
                  ) : (
                    <span>Quiet gap</span>
                  )}
                </div>
                {previewCaption ? (
                  <>
                    <div className="editor-live-arabic" dir="rtl">
                      {formatArabicForDigitalKhatt(previewCaption.arabic)}
                    </div>
                    <div className="editor-live-english">
                      {previewCaption.english || '—'}
                    </div>
                  </>
                ) : (
                  <div className="editor-live-empty">No caption scheduled at this moment.</div>
                )}
              </div>
            </div>

            {/* Render & Export Panel */}
            <div className="editor-export-panel">
              <div className="editor-export-row">
                <label htmlFor="editor-bg-mode">Output format</label>
                <select
                  id="editor-bg-mode"
                  value={bgMode}
                  onChange={(e) => setBgMode(e.target.value as BackgroundMode)}
                >
                  <option value="black-4-3">Pure Black 4:3 (1280×960)</option>
                  <option value="black-3-2">Pure Black 3:2 (1440×960)</option>
                  <option value="black-16-9">Pure Black 16:9 (1920×1080)</option>
                  <option value="black">Pure Black 9:16 (1080×1920)</option>
                  <option value="original">Original background</option>
                </select>
              </div>
              {selectedProject.isTemplate && bgMode === 'original' && (
                <p className="editor-note">
                  This template already has captions on its black video track. Use a Pure Black format when re-rendering for clean text.
                </p>
              )}

              <div className="editor-export-actions">
                <div className="editor-export-pair">
                  <button
                    type="button"
                    className="studio-secondary-btn editor-full-btn"
                    onClick={() => void handleSave()}
                    disabled={saving || rendering || !draftSegments.length}
                  >
                    {saving ? 'Saving…' : isDirty ? 'Save Edits' : 'Saved'}
                  </button>
                  {selectedProject.outputUrl && (
                    <button
                      type="button"
                      className="download-button editor-full-btn"
                      onClick={() => onDownloadProjectMp4(selectedProject)}
                      disabled={Boolean(downloadingProjectId)}
                    >
                      {isDownloading
                        ? (downloadProgress?.total
                          ? `${Math.round((downloadProgress.loaded / downloadProgress.total) * 100)}%…`
                          : 'Loading…')
                        : <>Download MP4 <span>↓</span></>}
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className="create-button editor-render-btn"
                  onClick={() => void handleRender()}
                  disabled={rendering || saving || !draftSegments.length}
                >
                  {rendering ? <><span className="spinner" /> Rendering updated MP4…</> : <>Render Updated MP4 <span>→</span></>}
                </button>
              </div>
            </div>
          </aside>

          {/* Right Scrollable Caption Rows */}
          <div className="editor-list-column">
            <div className="editor-list-toolbar">
              <div className="editor-list-count">
                <strong>{draftSegments.length}</strong> caption{draftSegments.length === 1 ? '' : 's'}
                {selectedProject.isTemplate ? ' · Fixed Yasin template' : ''}
              </div>
              <div className="editor-list-tools">
                {hasOverlaps && (
                  <button type="button" className="editor-warn-btn" onClick={handleFixOverlaps}>
                    Fix overlaps
                  </button>
                )}
                <button type="button" className="studio-secondary-btn" onClick={() => handleAddCaption()}>
                  + Add caption at {formatEditorTime(currentTime)}
                </button>
              </div>
            </div>

            {issues.length > 0 && (
              <div className="editor-issues-banner" role="alert">
                <strong>{issues.length} timing issue{issues.length === 1 ? '' : 's'} found:</strong>{' '}
                {issues[0].message}{issues.length > 1 ? ` (+${issues.length - 1} more)` : ''}
              </div>
            )}

            <div className="editor-rows">
              {draftSegments.map((seg, idx) => {
                const isActive = idx === activeIdx;
                const isSelected = idx === selectedIndex;
                const rowDur = seg.end - seg.start;
                const rowHasIssue = issues.some((x) => x.index === idx);
                return (
                  <div
                    key={seg.id}
                    ref={(el) => { rowRefs.current[idx] = el; }}
                    className={`editor-row ${isActive ? 'is-playing' : ''} ${isSelected ? 'is-selected' : ''} ${rowHasIssue ? 'has-issue' : ''}`}
                    onClick={() => setSelectedIndex(idx)}
                  >
                    <div className="editor-row-head">
                      <div className="editor-row-meta">
                        <span className="editor-row-index">#{String(idx + 1).padStart(2, '0')}</span>
                        <label className="editor-ref-input" title="Surah number">
                          <span>S</span>
                          <input
                            type="number"
                            min={1}
                            max={114}
                            value={seg.surah}
                            onChange={(e) => updateSegment(idx, { surah: Math.max(1, Math.min(114, Number(e.target.value) || 1)) })}
                          />
                        </label>
                        <span className="editor-ref-sep">:</span>
                        <label className="editor-ref-input" title="Ayah number">
                          <span>A</span>
                          <input
                            type="number"
                            min={1}
                            max={286}
                            value={seg.ayah}
                            onChange={(e) => updateSegment(idx, { ayah: Math.max(1, Math.min(286, Number(e.target.value) || 1)) })}
                          />
                        </label>
                        <label className="editor-end-toggle" title="Show ornate Ayah end number marker">
                          <input
                            type="checkbox"
                            checked={Boolean(seg.isAyahEnd)}
                            onChange={(e) => updateSegment(idx, { isAyahEnd: e.target.checked })}
                          />
                          <span>۞ End</span>
                        </label>
                      </div>

                      <div className="editor-row-actions">
                        <button type="button" onClick={(e) => { e.stopPropagation(); playSegment(seg, idx); }} title="Jump and play from this caption">
                          Play
                        </button>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); void handleRestoreCanonical(idx); }}
                          disabled={restoringIndex === idx}
                          title="Load full Surah:Ayah wording from the Quran database"
                        >
                          {restoringIndex === idx ? '…' : 'Quran text'}
                        </button>
                        <button type="button" onClick={(e) => { e.stopPropagation(); handleSplit(idx); }} title="Split this caption in two">
                          Split
                        </button>
                        <button
                          type="button"
                          onClick={(e) => { e.stopPropagation(); handleMerge(idx); }}
                          disabled={idx >= draftSegments.length - 1}
                          title="Merge with next caption"
                        >
                          Merge
                        </button>
                        <button type="button" onClick={(e) => { e.stopPropagation(); handleDuplicate(idx); }} title="Duplicate after this caption">
                          Dup
                        </button>
                        <button
                          type="button"
                          className="danger"
                          onClick={(e) => { e.stopPropagation(); handleDelete(idx); }}
                          title="Delete caption"
                        >
                          Del
                        </button>
                      </div>
                    </div>

                    <div className="editor-timing-grid">
                      <div className="editor-time-control">
                        <label
                          className="editor-scrub-badge"
                          onPointerDown={(e) => handleDragScrub(e, idx, 'start')}
                          title="Click and drag left/right to scrub time (Hold Shift for fine tuning)"
                        >
                          Start (s) ⇷ Drag ⇸
                        </label>
                        <div className="editor-time-inputs">
                          <button type="button" onClick={() => handleNudge(idx, 'start', -0.1)} aria-label="Move start earlier by 0.1s">−0.1</button>
                          <input
                            type="number"
                            step="0.05"
                            min={0}
                            max={duration > 0 ? duration : undefined}
                            value={seg.start}
                            onChange={(e) => updateSegment(idx, { start: roundTime(Number(e.target.value) || 0) }, true)}
                          />
                          <button type="button" onClick={() => handleNudge(idx, 'start', 0.1)} aria-label="Move start later by 0.1s">+0.1</button>
                          <button type="button" className="now-btn" onClick={() => handleSetToPlayhead(idx, 'start')} title="Set start to current video time">
                            Now
                          </button>
                        </div>
                      </div>

                      <div className="editor-time-control">
                        <label
                          className="editor-scrub-badge"
                          onPointerDown={(e) => handleDragScrub(e, idx, 'end')}
                          title="Click and drag left/right to scrub time (Hold Shift for fine tuning)"
                        >
                          End (s) ⇷ Drag ⇸
                        </label>
                        <div className="editor-time-inputs">
                          <button type="button" onClick={() => handleNudge(idx, 'end', -0.1)} aria-label="Move end earlier by 0.1s">−0.1</button>
                          <input
                            type="number"
                            step="0.05"
                            min={0}
                            max={duration > 0 ? duration : undefined}
                            value={seg.end}
                            onChange={(e) => updateSegment(idx, { end: roundTime(Number(e.target.value) || 0) }, true)}
                          />
                          <button type="button" onClick={() => handleNudge(idx, 'end', 0.1)} aria-label="Move end later by 0.1s">+0.1</button>
                          <button type="button" className="now-btn" onClick={() => handleSetToPlayhead(idx, 'end')} title="Set end to current video time">
                            Now
                          </button>
                        </div>
                      </div>

                      <div className="editor-duration-cell">
                        <label>Length</label>
                        <span className={rowDur <= 0 ? 'bad' : ''}>{rowDur > 0 ? `${rowDur.toFixed(2)}s` : 'Invalid'}</span>
                      </div>
                    </div>

                    <div className="editor-text-fields">
                      <label className="editor-textarea-wrap">
                        <span>Arabic</span>
                        <textarea
                          dir="rtl"
                          rows={2}
                          className="editor-arabic-input"
                          value={seg.arabic}
                          onChange={(e) => updateSegment(idx, { arabic: e.target.value })}
                          placeholder="Arabic verse or phrase..."
                        />
                      </label>
                      <label className="editor-textarea-wrap">
                        <span>English</span>
                        <textarea
                          rows={2}
                          className="editor-english-input"
                          value={seg.english}
                          onChange={(e) => updateSegment(idx, { english: e.target.value })}
                          placeholder="English translation..."
                        />
                      </label>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
