import React, { Component, useEffect, useMemo, useRef, useState } from 'react';
import { cancelProject, createProject, deleteProject, fetchProjectMp4Blob, getHealth, getProject, listProjects, openYasinTemplate, reportProjectRecognitionFailed, retryProjectRecognition, submitProjectRecognition } from './lib/api';
import { LiveRecitationPanel } from './components/LiveRecitationPanel';
import { TestingStudio } from './components/TestingStudio';
import { CaptionEditor } from './components/CaptionEditor';
import { DailyBatchPanel } from './components/DailyBatchPanel';
import { recognizeAudioUrlWithTajweedFormer } from './lib/tajweedRecognition';
import { formatTajweedDiagnosticMessage, isEmbeddedInParentFrame, isQuranLabConfigured, prefetchQuranLabModel } from './lib/quranlab';
import { ANIMATION_OPTIONS, BENCHMARK_4_3_SETTINGS, BENCHMARK_9_16_SETTINGS, DEFAULT_RENDER_SETTINGS, STYLE_PRESETS, type BackgroundMode, type Project, type RenderSettings } from './types';
import { settingsEqual } from './lib/fxMath';
import { formatArabicForDigitalKhatt } from './lib/textLayout';

const SETTINGS_STORAGE_KEY = 'quran_render_settings_v5';

function loadSavedRenderSettings(): RenderSettings {
  try {
    const raw = window.localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_RENDER_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<RenderSettings>;
    return { ...DEFAULT_RENDER_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_RENDER_SETTINGS };
  }
}

function formatDuration(seconds?: number) {
  if (!seconds || !Number.isFinite(seconds)) return '—';
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
}
function formatDate(value?: string) {
  if (!value) return '—';
  try { return new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }); } catch { return value; }
}
function formatBytes(bytes?: number) { return bytes ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : ''; }

class AppErrorBoundary extends Component<{ children: React.ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="app-shell">
          <main className="main-wrap" style={{ paddingTop: 80 }}>
            <section className="creator-card">
              <div className="section-kicker">APPLICATION NOTICE</div>
              <h2>Something went wrong</h2>
              <p className="error-copy" style={{ marginBottom: 20 }}>{this.state.error.message || 'An unexpected display error occurred.'}</p>
              <button type="button" className="create-button" onClick={() => { this.setState({ error: null }); window.location.reload(); }}>
                Reload application <span>↻</span>
              </button>
            </section>
          </main>
        </div>
      );
    }
    return this.props.children;
  }
}

function QuranCreatorApp() {
  const [hasQuranLabSampleParam] = useState<boolean>(() => {
    try {
      return new URLSearchParams(window.location.search).has('quranlab-sample');
    } catch {
      return false;
    }
  });
  const [workspaceView, setWorkspaceView] = useState<'creator' | 'editor' | 'recite' | 'studio' | 'batch'>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('tab') === 'batch') return 'batch';
      if (params.has('quranlab-sample') || params.get('tab') === 'recite') return 'recite';
      if (params.get('tab') === 'editor') return 'editor';
      return params.get('studio') === '1' || params.get('tab') === 'studio' ? 'studio' : 'creator';
    } catch {
      return 'creator';
    }
  });
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [backgroundMode, setBackgroundMode] = useState<BackgroundMode>('original');
  const [renderSettings, setRenderSettings] = useState<RenderSettings>(() => loadSavedRenderSettings());
  const [activeProject, setActiveProject] = useState<Project | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{type:'error'|'success'|'info';text:string}|null>(null);
  const [health, setHealth] = useState<{ ok: boolean; mfaReady?: boolean; geminiConfigured: boolean; quranAyahs: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<{ loaded: number; total: number | null } | null>(null);
  const [recognitionProgress, setRecognitionProgress] = useState<{
    projectId: string;
    percent: number;
    heardText: string;
    phase?: 'audio' | 'downloading' | 'analyzing';
    downloadPercent?: number;
  } | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [readyDownload, setReadyDownload] = useState<{
    projectId: string;
    outputUrl: string;
    blobUrl: string;
    filename: string;
    sizeBytes: number;
  } | null>(null);
  const readyBlobUrlRef = useRef<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const recognizingIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    readyBlobUrlRef.current = readyDownload?.blobUrl || null;
  }, [readyDownload]);

  useEffect(() => () => {
    if (readyBlobUrlRef.current) URL.revokeObjectURL(readyBlobUrlRef.current);
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(renderSettings));
    } catch {}
  }, [renderSettings]);

  useEffect(() => {
    Promise.all([listProjects(), getHealth()]).then(([items, status]) => {
      const safeItems = Array.isArray(items) ? items : [];
      setProjects(safeItems); setHealth(status);
      const latest = safeItems.find((item) => ['processing', 'queued', 'awaiting_recognition'].includes(item.status))
        || safeItems.find((item) => item.status === 'complete');
      if (latest) setActiveProject(latest);
    }).catch((error) => setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Could not load the application.' }));
  }, []);

  // Pre-download the on-device TajweedFormer model when running directly in its own browser tab
  // so video recognition does not stall on first use.
  useEffect(() => {
    if (!isQuranLabConfigured() || isEmbeddedInParentFrame()) return;
    void prefetchQuranLabModel().catch(() => {
      // Non-fatal here; recognition flow surfaces actionable errors when the user processes a video.
    });
  }, []);

  useEffect(() => {
    if (!activeProject || !['queued', 'processing', 'awaiting_recognition'].includes(activeProject.status)) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let consecutivePollErrors = 0;
    const projectId = activeProject.id;
    const poll = async () => {
      let nextStatus: string = activeProject.status;
      try {
        const updated = await getProject(projectId);
        if (stopped) return;
        consecutivePollErrors = 0;
        nextStatus = updated.status;
        setActiveProject(updated);
        setProjects((items) => [updated, ...items.filter((x) => x.id !== updated.id)]);
        if (updated.status === 'complete') setNotice({ type: 'success', text: 'Your Quran video is ready.' });
        if (updated.status === 'error') setNotice({ type: 'error', text: updated.error || 'Video processing failed.' });
      } catch (error) {
        consecutivePollErrors += 1;
        if (!stopped && consecutivePollErrors >= 3) {
          setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Could not refresh processing status.' });
        }
      }
      if (!stopped && ['queued', 'processing', 'awaiting_recognition'].includes(nextStatus)) {
        const nextDelay = consecutivePollErrors > 0 ? Math.min(6000, 2200 * (consecutivePollErrors + 1)) : 2000;
        timer = setTimeout(poll, nextDelay);
      }
    };
    timer = setTimeout(poll, 1400);
    return () => { stopped = true; clearTimeout(timer); };
  }, [activeProject?.id, activeProject?.status]);

  useEffect(() => {
    if (!activeProject || activeProject.status !== 'awaiting_recognition' || !activeProject.recitationWavUrl) return;
    const projectId = activeProject.id;
    const wavUrl = activeProject.recitationWavUrl;
    if (recognizingIdsRef.current.has(projectId)) return;
    recognizingIdsRef.current.add(projectId);
    let cancelled = false;

    const runRecognition = async () => {
      try {
        setRecognitionProgress({ projectId, percent: 5, heardText: '', phase: 'audio' });
        const payload = await recognizeAudioUrlWithTajweedFormer({
          audioUrl: wavUrl,
          onProgress: ({ percent, heardText, phase, downloadPercent }) => {
            if (!cancelled) {
              setRecognitionProgress({ projectId, percent, heardText, phase, downloadPercent });
            }
          },
        });
        if (cancelled) return;
        const updated = await submitProjectRecognition(projectId, payload);
        if (cancelled) return;
        setActiveProject(updated);
        setProjects((items) => [updated, ...items.filter((x) => x.id !== updated.id)]);
      } catch (error) {
        if (cancelled) return;
        const diag = formatTajweedDiagnosticMessage(error);
        const failedProject = await reportProjectRecognitionFailed(projectId, diag.message);
        if (!cancelled) {
          if (failedProject) {
            setActiveProject(failedProject);
            setProjects((items) => [failedProject, ...items.filter((x) => x.id !== failedProject.id)]);
          }
          setNotice({
            type: 'error',
            text: diag.message,
          });
        }
      } finally {
        recognizingIdsRef.current.delete(projectId);
        if (!cancelled) {
          setRecognitionProgress((curr) => (curr?.projectId === projectId ? null : curr));
        }
      }
    };

    void runRecognition();
    return () => {
      cancelled = true;
    };
  }, [activeProject?.id, activeProject?.status, activeProject?.recitationWavUrl]);

  const activeStatus = activeProject?.status || 'queued';
  const isProcessing = activeStatus === 'processing' || activeStatus === 'queued' || activeStatus === 'awaiting_recognition';
  const canStart = !busy && !(Boolean(activeProject) && isProcessing) && (Boolean(file) || Boolean(url.trim()));
  const completedCount = useMemo(() => projects.filter((p) => p.status === 'complete').length, [projects]);

  async function startCreation(event?: React.FormEvent) {
    event?.preventDefault();
    if (!file && !url.trim()) { setNotice({ type: 'error', text: 'Paste a video link or choose a video file first.' }); return; }
    if (activeProject && (activeProject.status === 'error' || activeProject.status === 'cancelled')) {
      setActiveProject(null);
    }
    setBusy(true); setNotice(null);
    try {
      const created = await createProject(file, file ? '' : url, backgroundMode, renderSettings);
      setActiveProject(created); setProjects((items) => [created, ...items.filter((x) => x.id !== created.id)]);
      setUrl(''); setFile(null); if (fileInput.current) fileInput.current.value = ''; setShowDetails(false);
    } catch (error) { setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Could not start video creation.' }); }
    finally { setBusy(false); }
  }
  async function stopJob() {
    if (!activeProject) return;
    try {
      const updated = await cancelProject(activeProject.id); setActiveProject(updated);
      setProjects((items) => [updated, ...items.filter((x) => x.id !== updated.id)]);
      setNotice({ type: 'info', text: 'Processing was cancelled.' });
    } catch (error) { setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Could not cancel processing.' }); }
  }
  async function removeProject(project: Project) {
    try {
      await deleteProject(project.id); setProjects((items) => items.filter((item) => item.id !== project.id));
      if (activeProject?.id === project.id) setActiveProject(null);
    } catch (error) { setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Could not delete this project.' }); }
  }
  async function retryAnalysis(project: Project) {
    if (retryingId) return;
    setRetryingId(project.id);
    setNotice(null);
    try {
      recognizingIdsRef.current.delete(project.id);
      const updated = await retryProjectRecognition(project.id);
      setActiveProject(updated);
      setProjects((items) => [updated, ...items.filter((x) => x.id !== updated.id)]);
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Could not retry recitation analysis.' });
    } finally {
      setRetryingId(null);
    }
  }
  function selectFile(nextFile?: File) {
    if (!nextFile) return;
    if (!/^video\//.test(nextFile.type) && !/\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(nextFile.name)) {
      setNotice({ type: 'error', text: 'Choose a supported video file (MP4, MOV, M4V, WebM, MKV or AVI).' }); return;
    }
    setFile(nextFile); setUrl(''); setNotice(null);
  }
  function triggerBlobSave(blobUrl: string, filename: string) {
    const link = document.createElement('a');
    link.href = blobUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }
  async function downloadMp4(target: Project | null = activeProject) {
    if (!target?.outputUrl || downloadingId) return;
    if (readyDownload && readyDownload.projectId === target.id && readyDownload.outputUrl === target.outputUrl) {
      triggerBlobSave(readyDownload.blobUrl, readyDownload.filename);
      return;
    }
    if (readyDownload?.blobUrl) {
      URL.revokeObjectURL(readyDownload.blobUrl);
      setReadyDownload(null);
    }
    setDownloadingId(target.id);
    setDownloadProgress({ loaded: 0, total: null });
    setNotice(null);
    try {
      const { blob, filename } = await fetchProjectMp4Blob(target, (loaded, total) => {
        setDownloadProgress({ loaded, total });
      });
      const blobUrl = URL.createObjectURL(blob);
      setReadyDownload({
        projectId: target.id,
        outputUrl: target.outputUrl,
        blobUrl,
        filename,
        sizeBytes: blob.size,
      });
      triggerBlobSave(blobUrl, filename);
      setNotice({
        type: 'success',
        text: `${filename} (${(blob.size / 1024 / 1024).toFixed(1)} MB) downloaded. If your browser blocked auto-save, click "Save Ready MP4".`,
      });
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Could not download the MP4 file.' });
    } finally {
      setDownloadingId(null);
      setDownloadProgress(null);
    }
  }
  async function launchYasinTemplateEditor() {
    setBusy(true);
    setNotice(null);
    try {
      const tpl = await openYasinTemplate('open');
      setActiveProject(tpl);
      setProjects((items) => [tpl, ...items.filter((x) => x.id !== tpl.id)]);
      setWorkspaceView('editor');
    } catch (error) {
      setNotice({ type: 'error', text: error instanceof Error ? error.message : 'Could not open the Yasin template.' });
    } finally {
      setBusy(false);
    }
  }

  const activeLogs = Array.isArray(activeProject?.logs) ? activeProject.logs : [];
  const activeRecog = recognitionProgress && activeProject?.id === recognitionProgress.projectId ? recognitionProgress : null;
  const activeStageLabel = activeStatus === 'awaiting_recognition' && activeRecog
    ? activeRecog.phase === 'downloading'
      ? activeRecog.downloadPercent && activeRecog.downloadPercent > 0
        ? `Downloading on-device TajweedFormer V4 model… ${activeRecog.downloadPercent}%`
        : 'Preparing on-device TajweedFormer V4 model…'
      : activeRecog.phase === 'audio'
        ? 'Loading extracted recitation audio…'
        : `TajweedFormer V4 analyzing recitation… ${activeRecog.percent}%`
    : (activeProject?.stage || 'Processing');
  const activeProgress = activeStatus === 'awaiting_recognition' && activeRecog
    ? Math.max(activeProject?.progress || 28, Math.min(44, Math.round(28 + activeRecog.percent * 0.16)))
    : (Number.isFinite(activeProject?.progress) ? activeProject!.progress : 0);
  const embeddedPreview = isEmbeddedInParentFrame();
  const canRetryRecognition = activeStatus === 'error' && Boolean(activeProject?.recitationWavUrl);
  const errorSuggestsStandalone = Boolean(
    embeddedPreview && activeProject?.error && /frame|not on this device|frame-ancestors|standalone/i.test(activeProject.error),
  );

  return <div className="app-shell">
    <header className="topbar">
      <a className="brand" href="#top" aria-label="Quran Video Creator home"><span className="brand-mark">۞</span><span><strong>QURAN</strong><small>VIDEO CREATOR</small></span></a>
      <div className="topbar-right"><span className="header-chip"><span className="live-dot"/> AI-POWERED VERSE RECOGNITION</span><a className="top-link" href="#workflow">How it works <span>↗</span></a></div>
    </header>

    <main id="top" className="main-wrap">
      <section className="hero-section">
        <div className="eyebrow"><span className="eyebrow-line"/> QURAN RECITATION · VIDEO PRODUCTION</div>
        <h1>Let the verses<br/><em>find their place.</em></h1>
        <p className="hero-copy">Turn a Quran recitation into a beautifully composed video. The Arabic Ayahs and their exact supplied English translation appear in sync with the recitation.</p>
        <div className="hero-features"><span><b>01</b> Detect the Ayah</span><span><b>02</b> Match the Quran text</span><span><b>03</b> Render your video</span></div>
      </section>

      <div className="workspace-switcher workspace-switcher-5" role="tablist" aria-label="Workspace mode">
        <button
          type="button"
          role="tab"
          aria-selected={workspaceView === 'creator'}
          className={`workspace-tab ${workspaceView === 'creator' ? 'active' : ''}`}
          onClick={() => setWorkspaceView('creator')}
        >
          Create Video
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={workspaceView === 'editor'}
          className={`workspace-tab ${workspaceView === 'editor' ? 'active' : ''}`}
          onClick={() => setWorkspaceView('editor')}
        >
          Edit Video
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={workspaceView === 'recite'}
          className={`workspace-tab ${workspaceView === 'recite' ? 'active' : ''}`}
          onClick={() => setWorkspaceView('recite')}
        >
          Live Recitation
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={workspaceView === 'studio'}
          className={`workspace-tab ${workspaceView === 'studio' ? 'active' : ''}`}
          onClick={() => setWorkspaceView('studio')}
        >
          Style Studio
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={workspaceView === 'batch'}
          className={`workspace-tab ${workspaceView === 'batch' ? 'active' : ''}`}
          onClick={() => setWorkspaceView('batch')}
        >
          Daily Batch
        </button>
      </div>

      {workspaceView === 'studio' && notice && <div className={`notice ${notice.type}`} role="status" style={{ maxWidth: 980, margin: '0 auto 14px' }}><span>{notice.type === 'error' ? '!' : notice.type === 'success' ? '✓' : 'i'}</span>{notice.text}<button type="button" onClick={() => setNotice(null)}>×</button></div>}

      {workspaceView === 'editor' ? (
        <CaptionEditor
          projects={projects}
          activeProject={activeProject}
          renderSettings={renderSettings}
          onSelectProject={(project) => setActiveProject(project)}
          onProjectUpdated={(updated) => {
            setActiveProject(updated);
            setProjects((items) => [updated, ...items.filter((x) => x.id !== updated.id)]);
          }}
          onProjectCreated={(created) => {
            setActiveProject(created);
            setProjects((items) => [created, ...items.filter((x) => x.id !== created.id)]);
          }}
          onDownloadProjectMp4={(project) => void downloadMp4(project)}
          downloadingProjectId={downloadingId}
          downloadProgress={downloadProgress}
        />
      ) : workspaceView === 'recite' ? (
        <LiveRecitationPanel autoRunSample={hasQuranLabSampleParam} />
      ) : workspaceView === 'batch' ? (
        <DailyBatchPanel
          onOpenProjectInEditor={(projectId) => {
            void getProject(projectId)
              .then((proj) => {
                setActiveProject(proj);
                setProjects((items) => [proj, ...items.filter((x) => x.id !== proj.id)]);
                setWorkspaceView('editor');
              })
              .catch((err) => setNotice({ type: 'error', text: err instanceof Error ? err.message : 'Could not open project.' }));
          }}
          onRefreshProjects={() => {
            void listProjects()
              .then((items) => {
                if (Array.isArray(items)) setProjects(items);
              })
              .catch(() => {});
          }}
        />
      ) : workspaceView === 'studio' ? (
        <TestingStudio
          projects={projects}
          activeProject={activeProject}
          settings={renderSettings}
          onChangeSettings={setRenderSettings}
          backgroundMode={backgroundMode}
          onChangeBackgroundMode={setBackgroundMode}
          onProjectUpdated={(updated) => {
            setActiveProject(updated);
            setProjects((items) => [updated, ...items.filter((x) => x.id !== updated.id)]);
          }}
          onProjectCreated={(created) => {
            setActiveProject(created);
            setProjects((items) => [created, ...items.filter((x) => x.id !== created.id)]);
          }}
          onDownloadProjectMp4={(project) => void downloadMp4(project)}
          downloadingProjectId={downloadingId}
          downloadProgress={downloadProgress}
          readyDownload={readyDownload}
        />
      ) : (
        <section className="creator-card" aria-label="Create a Quran video">
          <div className="card-heading"><div><div className="section-kicker">NEW PROJECT</div><h2>Create your video</h2></div><div className="database-status"><span className="status-dot"/>{health?.quranAyahs ? `${health.quranAyahs.toLocaleString()} Ayahs loaded` : 'Quran database'}{health ? (health.mfaReady ? ' · MFA Hafs Ready' : ' · Local Phonetic Aligner') : ''}</div></div>
          <div className="template-quick-banner">
            <div>
              <strong>Ready-to-edit template: Surah Yasin 36:59–65</strong>
              <small>Fixed video with all 20 synced Arabic &amp; English captions. Open it to edit any text or timing and re-render.</small>
            </div>
            <button type="button" className="studio-link-btn" onClick={() => void launchYasinTemplateEditor()} disabled={busy}>
              Edit Yasin Template →
            </button>
          </div>
          <form onSubmit={startCreation}>
            <div className="field-label-row"><label htmlFor="video-url">VIDEO LINK</label><span>OR UPLOAD A FILE</span></div>
            <div className="url-input-wrap"><span className="url-icon">↗</span><input id="video-url" type="url" value={url} onChange={(e) => { setUrl(e.target.value); if (e.target.value) { setFile(null); if (fileInput.current) fileInput.current.value = ''; } }} placeholder="Paste a TikTok, Instagram, YouTube or video link..." disabled={Boolean(file) || busy || (Boolean(activeProject) && isProcessing)}/><button type="button" className="upload-trigger" onClick={() => fileInput.current?.click()} disabled={busy || (Boolean(activeProject) && isProcessing)}>Upload video <span>＋</span></button><input ref={fileInput} type="file" accept="video/*,.mp4,.mov,.m4v,.webm,.mkv,.avi" hidden onChange={(e) => selectFile(e.target.files?.[0])}/></div>
            {file && <div className="selected-file"><span className="file-icon">▣</span><span>{file.name}</span><small>{formatBytes(file.size)}</small><button type="button" onClick={() => { setFile(null); if (fileInput.current) fileInput.current.value = ''; }}>×</button></div>}
            <div className={`drop-zone ${dragging ? 'dragging' : ''} ${file ? 'has-file' : ''}`} onDragOver={(e) => {e.preventDefault(); setDragging(true);}} onDragLeave={() => setDragging(false)} onDrop={(e) => {e.preventDefault(); setDragging(false); selectFile(e.dataTransfer.files?.[0]);}}><span className="drop-icon">⇧</span><span>Drag and drop a video here <small>MP4, MOV, WebM and more</small></span></div>

            <div className="choice-heading"><div><label>CHOOSE YOUR BACKGROUND</label><p>All options keep the original Quran recitation audio.</p></div><span className="step-number">01 / 02</span></div>
            <div className="background-options" role="radiogroup" aria-label="Video background">
              <button type="button" role="radio" aria-checked={backgroundMode === 'original'} className={`background-option ${backgroundMode === 'original' ? 'selected' : ''}`} onClick={() => { setBackgroundMode('original'); setRenderSettings((prev) => ({ ...prev, animationType: 'fade', exitAnimation: 'fade-only', transitionSeconds: 0.46, motionDistancePx: 0 })); }}><span className="option-preview original-preview"><span className="mini-scene"><i></i><i></i><i></i></span><span className="mini-arabic">ٱلْحَمْدُ لِلَّٰهِ</span><span className="mini-english">All praise is for Allah</span></span><span className="option-copy"><strong>Original background</strong><small>Keep the source video aspect ratio and dimensions with calibrated contrast.</small><span className="option-meta">Original aspect ratio <b>↗</b></span></span><span className="radio-indicator"/></button>
              <button type="button" role="radio" aria-checked={backgroundMode === 'black'} className={`background-option ${backgroundMode === 'black' ? 'selected' : ''}`} onClick={() => { setBackgroundMode('black'); setRenderSettings({ ...BENCHMARK_9_16_SETTINGS }); }}><span className="option-preview black-preview"><span className="mini-arabic">ٱلْحَمْدُ لِلَّٰهِ</span><span className="mini-english">All praise is for Allah</span></span><span className="option-copy"><strong>Pure black 9:16</strong><small>Exact benchmark look scaled for 9:16 TikTok safe bounds (54px / 30px).</small><span className="option-meta">1080 × 1920 · 9:16 <b>↗</b></span></span><span className="radio-indicator"/></button>
              <button type="button" role="radio" aria-checked={backgroundMode === 'black-4-3'} className={`background-option ${backgroundMode === 'black-4-3' ? 'selected' : ''}`} onClick={() => { setBackgroundMode('black-4-3'); setRenderSettings({ ...BENCHMARK_4_3_SETTINGS }); }}><span className="option-preview black-4-3-preview"><span className="mini-arabic">ٱلْحَمْدُ لِلَّٰهِ ١</span><span className="mini-english">All praise is for Allah</span></span><span className="option-copy"><strong>Pure black 4:3</strong><small>Exact benchmark canvas with DigitalKhatt2 Arabic, crisp italic English, and 0.22s fades.</small><span className="option-meta">1280 × 960 · 4:3 <b>↗</b></span></span><span className="radio-indicator"/></button>
            </div>

            <div className="creator-studio-banner">
              <div className="creator-studio-summary">
                <strong>
                  Active Look: {STYLE_PRESETS.find((p) => settingsEqual(p.settings, renderSettings))?.label || 'Custom Mix'} · Arabic {Math.round(renderSettings.arabicSizeScale * 100)}% · English {Math.round(renderSettings.englishSizeScale * 100)}% · {ANIMATION_OPTIONS.find((a) => a.id === renderSettings.animationType)?.label || renderSettings.animationType}
                </strong>
                <small>Exact Quran wording from your supplied Arabic &amp; Mustafa Khattab 2018 files.</small>
              </div>
              <button type="button" className="studio-link-btn" onClick={() => setWorkspaceView('studio')}>
                Open Style Studio →
              </button>
            </div>

            {notice && <div className={`notice ${notice.type}`} role="status"><span>{notice.type === 'error' ? '!' : notice.type === 'success' ? '✓' : 'i'}</span>{notice.text}<button type="button" onClick={() => setNotice(null)}>×</button></div>}
            <button type="submit" className="create-button" disabled={!canStart}>{busy ? <><span className="spinner"/> Starting project…</> : (Boolean(activeProject) && isProcessing) ? 'Processing in progress' : <>Create Quran video <span>→</span></>}</button>
            <div className="privacy-line"><span>♧</span> Recognition runs on-device with TajweedFormer V4, aligned with {health?.mfaReady ? 'MFA Quran Hafs' : 'local phonetic Viterbi'} and rendered on your server.</div>
          </form>
        </section>
      )}

      {activeProject && workspaceView !== 'editor' && workspaceView !== 'batch' && <section className="result-section" aria-live="polite">
        <div className="result-heading"><div><div className="section-kicker">PROJECT STATUS</div><h2>{activeStatus === 'complete' ? 'Your video is ready' : activeStatus === 'error' ? 'Processing needs attention' : activeStatus === 'cancelled' ? 'Project cancelled' : 'Creating your Quran video'}</h2></div><span className={`status-pill ${activeStatus}`}>{activeStatus === 'complete' ? 'COMPLETE' : String(activeStatus).toUpperCase()}</span></div>
        <div className="progress-card"><div className="progress-meta"><span>{activeStageLabel}</span><strong>{activeProgress}%</strong></div><div className="progress-track"><span style={{ width: `${activeProgress}%` }}/></div>{isProcessing && <div className="progress-foot"><span className="spinner small"/> Your recitation is being recognized and force-aligned automatically. <button type="button" onClick={stopJob}>Cancel</button></div>}{activeProject.error && <p className="error-copy">{activeProject.error}</p>}{(canRetryRecognition || errorSuggestsStandalone) && <div className="progress-foot" style={{ justifyContent: 'flex-start', gap: 12, marginTop: 12, flexWrap: 'wrap' }}>{errorSuggestsStandalone && <a className="studio-secondary-btn" href={typeof window !== 'undefined' ? window.location.href : '#'} target="_blank" rel="noopener noreferrer">Open in standalone tab ↗</a>}{canRetryRecognition && activeProject && <button type="button" className="studio-secondary-btn" onClick={() => void retryAnalysis(activeProject)} disabled={retryingId === activeProject.id}>{retryingId === activeProject.id ? 'Retrying…' : 'Retry analysis ↻'}</button>}</div>}</div>
        {activeStatus === 'complete' && activeProject.outputUrl && <div className="video-result-card">
          <div className="video-result-top"><div><strong>{activeProject.isTemplate ? activeProject.sourceName : 'Quran-Video.mp4'}</strong><small>{activeProject.outputWidth} × {activeProject.outputHeight} · {formatDuration(activeProject.duration)} · {activeProject.backgroundMode === 'original' ? 'Original background' : activeProject.backgroundMode === 'black-4-3' ? 'Black 4:3' : activeProject.backgroundMode === 'black-3-2' ? 'Black 3:2' : activeProject.backgroundMode === 'black-16-9' ? 'Black 16:9' : 'Black 9:16'}</small></div><div className="video-result-actions"><button type="button" className="studio-secondary-btn" onClick={() => setWorkspaceView('editor')}>Edit text &amp; timing</button><button type="button" className="studio-secondary-btn" onClick={() => setWorkspaceView('studio')}>Tune in Studio</button>{readyDownload && readyDownload.projectId === activeProject.id && readyDownload.outputUrl === activeProject.outputUrl ? <a className="download-button" href={readyDownload.blobUrl} download={readyDownload.filename}>Save Ready MP4 ({(readyDownload.sizeBytes / 1024 / 1024).toFixed(1)} MB) <span>↓</span></a> : <button type="button" className="download-button" onClick={() => void downloadMp4(activeProject)} disabled={Boolean(downloadingId)}>{downloadingId === activeProject.id ? (downloadProgress?.total ? `Downloading ${Math.round((downloadProgress.loaded / downloadProgress.total) * 100)}%…` : 'Downloading…') : <>Download MP4 <span>↓</span></>}</button>}</div></div>
          <video className="video-preview" controls playsInline src={activeProject.outputUrl}/>
          <div className="verse-summary"><div><b>{new Set((activeProject.recognizedAyahs || []).map((x) => `${x.surah}:${x.ayah}`)).size}</b><span>Ayahs detected</span></div><div><b>{activeProject.recognizedAyahs?.length || 0}</b><span>Synced phrases</span></div><div><b>{new Set(activeProject.recognizedAyahs?.map((x) => x.surah) || []).size}</b><span>Surahs identified</span></div><button type="button" className="text-button" onClick={() => setShowDetails((v) => !v)}>{showDetails ? 'Hide' : 'View'} synced phrases <span>{showDetails ? '−' : '+'}</span></button></div>
          {showDetails && <div className="verse-list">{(activeProject.recognizedAyahs || []).map((item, i) => <div className="verse-row" key={item.id}><span className="verse-index">{String(i + 1).padStart(2, '0')}</span><span className="verse-ref">{item.surah}:{item.ayah}{item.isAyahEnd !== false ? ' ۞' : ''}</span><span className="verse-phrase-copy"><span className="verse-arabic" dir="rtl">{formatArabicForDigitalKhatt(item.arabic)}</span><span className="verse-english">{item.english}</span></span><span className="verse-timing">{formatDuration(item.start)}</span></div>)}</div>}
        </div>}
        <div className="log-toggle"><details><summary>Processing log</summary><div className="log-entries">{activeLogs.map((line, i) => <p key={i}>{line}</p>)}</div></details></div>
      </section>}

      <section className="workflow-section" id="workflow"><div className="section-kicker">THE PROCESS</div><h2>From recitation to verse-perfect video.</h2><div className="workflow-grid"><article><span className="workflow-no">01</span><div className="workflow-icon">↗</div><h3>Send a video</h3><p>Paste a social-media link or upload the recitation video you want to use.</p></article><article><span className="workflow-no">02</span><div className="workflow-icon">۞</div><h3>Recognize &amp; force-align</h3><p>TajweedFormer V4 transcribes the recited Arabic phones, matches the canonical Quran, and MFA Quran Hafs aligns every word and phoneme.</p></article><article><span className="workflow-no">03</span><div className="workflow-icon">▤</div><h3>Render and download</h3><p>Short single-line Arabic phrases, ornate Ayah numbers at verse ends, and exact Mustafa Khattab English appear in sync.</p></article></div></section>

      {projects.length > 0 && <section className="history-section"><div className="history-heading"><div><div className="section-kicker">YOUR WORKSPACE</div><h2>Recent projects</h2></div><span>{completedCount} completed</span></div><div className="history-list">{projects.slice(0, 5).map((project) => <button key={project.id} className={`history-item ${activeProject?.id === project.id ? 'active' : ''}`} onClick={() => {setActiveProject(project); setShowDetails(false);}}><span className="history-icon">{project.status === 'complete' ? '✓' : project.status === 'error' ? '!' : '◌'}</span><span className="history-copy"><strong>{project.sourceName}</strong><small>{formatDate(project.createdAt)} · {project.backgroundMode === 'original' ? 'Original' : project.backgroundMode === 'black-4-3' ? 'Black 4:3' : project.backgroundMode === 'black-3-2' ? 'Black 3:2' : project.backgroundMode === 'black-16-9' ? 'Black 16:9' : 'Black 9:16'}</small></span><span className={`history-status ${project.status || 'queued'}`}>{project.status || 'queued'}</span>{['error','cancelled','complete'].includes(project.status) && <span className="history-delete" onClick={(e) => {e.stopPropagation(); void removeProject(project);}}>×</span>}</button>)}</div></section>}
    </main>

    <footer className="footer"><div className="footer-brand"><span>۞</span> QURAN VIDEO CREATOR</div><p>Arabic and English wording is sourced from the Quran files supplied with this project.</p><div className="footer-right">Built for clarity. Made with care.</div></footer>
  </div>;
}

export default function App() {
  return (
    <AppErrorBoundary>
      <QuranCreatorApp />
    </AppErrorBoundary>
  );
}
