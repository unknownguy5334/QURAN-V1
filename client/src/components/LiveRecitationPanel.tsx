import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getQuranAyah,
  listQuranSurahs,
  type QuranAyahText,
  type QuranSurahMeta,
} from '../lib/api';
import { formatArabicForDigitalKhatt } from '../lib/textLayout';
import {
  AUTOMATIC_FEEDBACK_NOTICE,
  FEEDBACK_HEADS,
  evaluateAyahTakeFeedback,
  formatTajweedError,
  getQuranLabClient,
  getQuranLabModel,
  isQuranLabConfigured,
  prefetchQuranLabModel,
  runSampleClipTake,
  verifyLiveEngineVectors,
  type TakeFeedbackReport,
} from '../lib/quranlab';
import type { EnginePreset } from '../lib/tajweedEngine';
import type {
  TajweedClient,
  TajweedDecoded,
  TajweedDiagnosis,
  TajweedModel,
  TajweedSession,
} from '@quran-lab/tajweedformer';

declare global {
  interface Window {
    __QURANLAB_SAMPLE_RESULT__?: {
      clipName: string;
      clipKind: string;
      heardText: string;
      backend: string;
      diagnosis: TajweedDiagnosis;
      vectorCheck?: { skipped?: boolean; reason?: string; checkedCases?: number; passed?: boolean; error?: string };
    };
    __QURANLAB_VECTORS__?: any;
  }
}

interface LiveRecitationPanelProps {
  autoRunSample?: boolean;
}

export function LiveRecitationPanel({ autoRunSample = false }: LiveRecitationPanelProps) {
  const isDev = Boolean(import.meta.env.DEV);
  const showSampleButton = isDev || autoRunSample;

  const [sdkState, setSdkState] = useState<'idle' | 'prefetching' | 'opening' | 'ready' | 'error'>('idle');
  const [downloadProgress, setDownloadProgress] = useState<{ bytesDone: number; bytesTotal: number } | null>(null);
  const [sdkError, setSdkError] = useState<{ title: string; message: string; fix?: string } | null>(null);
  const [client, setClient] = useState<TajweedClient | null>(null);
  const [model, setModel] = useState<TajweedModel | null>(null);
  const [diagnosis, setDiagnosis] = useState<TajweedDiagnosis | null>(null);

  const [surahs, setSurahs] = useState<QuranSurahMeta[]>([]);
  const [selectedSurah, setSelectedSurah] = useState<number>(1);
  const [selectedAyah, setSelectedAyah] = useState<number>(1);
  const [freeMode, setFreeMode] = useState<boolean>(false);
  const [ayahText, setAyahText] = useState<QuranAyahText | null>(null);
  const [preset, setPreset] = useState<EnginePreset>('strict');
  const [optInQalqalah, setOptInQalqalah] = useState<boolean>(false);

  const [listening, setListening] = useState<boolean>(false);
  const [decoded, setDecoded] = useState<TajweedDecoded | null>(null);
  const [takeFeedback, setTakeFeedback] = useState<TakeFeedbackReport | null>(null);
  const [sampleOutput, setSampleOutput] = useState<{
    clipName: string;
    heardText: string;
    backend: string;
    vectorStatus?: string;
  } | null>(null);

  const activeSessionRef = useRef<TajweedSession | null>(null);
  const sharingSettingsRef = useRef<HTMLElement & { client?: TajweedClient }>(null);
  const autoSampleRanRef = useRef(false);

  // Load Surah metadata from project's local Quran database
  useEffect(() => {
    listQuranSurahs()
      .then((list) => {
        if (Array.isArray(list) && list.length > 0) setSurahs(list);
      })
      .catch(() => {});
  }, []);

  // Load selected Ayah canonical Arabic & English
  useEffect(() => {
    if (freeMode) {
      setAyahText(null);
      return;
    }
    let cancelled = false;
    getQuranAyah(selectedSurah, selectedAyah)
      .then((verse) => {
        if (!cancelled) setAyahText(verse);
      })
      .catch(() => {
        if (!cancelled) setAyahText(null);
      });
    return () => {
      cancelled = true;
    };
  }, [freeMode, selectedSurah, selectedAyah]);

  // Early SDK initialize + prefetch so model is ready before first recitation
  useEffect(() => {
    if (!isQuranLabConfigured()) {
      setSdkState('error');
      setSdkError({
        title: 'Quran Lab key missing',
        message: 'VITE_QURANLAB_KEY is not configured in the environment.',
        fix: 'Set VITE_QURANLAB_KEY in .env.local or your container environment variables and restart.',
      });
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        setSdkState('prefetching');
        const c = await getQuranLabClient();
        if (cancelled) return;
        setClient(c);

        await prefetchQuranLabModel((p) => {
          if (!cancelled) setDownloadProgress(p);
        });
        if (cancelled) return;

        setSdkState('opening');
        const m = await getQuranLabModel();
        if (cancelled) return;
        setModel(m);
        setSdkState('ready');

        const diag = await c.diagnose();
        if (!cancelled) setDiagnosis(diag);
      } catch (err) {
        if (cancelled) return;
        setSdkState('error');
        setSdkError(formatTajweedError(err));
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  // Bind client property on <quranlab-sharing-settings> if available
  useEffect(() => {
    if (sharingSettingsRef.current && client) {
      sharingSettingsRef.current.client = client;
    }
  }, [client, sdkState]);

  // Visibility handler: finish any open take cleanly when hidden
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden' && activeSessionRef.current) {
        const s = activeSessionRef.current;
        activeSessionRef.current = null;
        setListening(false);
        void s.finish().catch(() => s.cancel().catch(() => {}));
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, []);

  const currentSurahMeta = useMemo(
    () => surahs.find((s) => s.surah === selectedSurah) || null,
    [surahs, selectedSurah],
  );

  const finishActiveSession = useCallback(async () => {
    const s = activeSessionRef.current;
    if (!s) return;
    activeSessionRef.current = null;
    try {
      await s.finish();
    } catch {
      // session may already be finishing
    }
    setListening(false);
  }, []);

  const handleStartMicrophone = useCallback(async () => {
    if (!client || !model || listening) return;
    setSdkError(null);
    setTakeFeedback(null);
    setDecoded(null);
    setListening(true);

    try {
      const session = await model.listen({
        endOnSilenceMs: 1500,
        heads: [...FEEDBACK_HEADS],
      });
      activeSessionRef.current = session;

      for await (const chunk of session.chunks) {
        setDecoded(chunk.decoded);
      }

      const heads = await session.finish();
      activeSessionRef.current = null;
      setListening(false);
      setDecoded((prev) => (prev?.isFinal ? prev : heads.decoded()));

      if (!freeMode && ayahText) {
        const words = ayahText.arabic.split(/\s+/).filter(Boolean);
        const report = await evaluateAyahTakeFeedback({
          client,
          model,
          session,
          heads,
          surah: selectedSurah,
          ayah: selectedAyah,
          arabicWords: words,
          preset,
          optIn: optInQalqalah ? ['qalqalah'] : [],
        });
        setTakeFeedback(report);
      }

      const updatedDiag = await client.diagnose();
      setDiagnosis(updatedDiag);
    } catch (err) {
      activeSessionRef.current = null;
      setListening(false);
      setSdkError(formatTajweedError(err));
    }
  }, [ayahText, client, freeMode, listening, model, optInQalqalah, preset, selectedAyah, selectedSurah]);

  const handleRunSampleClip = useCallback(async () => {
    if (!client || !model || listening) return;
    setSdkError(null);
    setTakeFeedback(null);
    setDecoded(null);
    setListening(true);

    try {
      const result = await runSampleClipTake({
        client,
        model,
        clipIndex: 0,
        pace: 'fast',
        onDecoded: (d) => setDecoded(d),
      });

      setListening(false);
      setSampleOutput({
        clipName: result.clip.name,
        heardText: result.heardText,
        backend: result.backendText,
      });
      setDiagnosis(result.diagnosis);

      // Parse ayah from sample clip name if formatted like Reciter_SSSVVV (e.g. Husary_001001)
      const match = result.clip.name.match(/_(\d{3})(\d{3})$/);
      let report: TakeFeedbackReport | null = null;
      if (match) {
        const sNum = Number(match[1]);
        const aNum = Number(match[2]);
        setFreeMode(false);
        setSelectedSurah(sNum);
        setSelectedAyah(aNum);
        const verse = await getQuranAyah(sNum, aNum).catch(() => null);
        if (verse) setAyahText(verse);
        // Re-run calibrated feedback using a fresh session-like pass only when model.calibration + reference are available
        if (model.calibration && model.reference) {
          // Wait: sample clip already returned heads; evaluate directly via evaluateAyahTakeFeedback
          // Note: reportRecited accepts one report per take
          const dummySession = {
            reportRecited: () => {},
          } as unknown as TajweedSession;
          report = await evaluateAyahTakeFeedback({
            client,
            model,
            session: dummySession,
            heads: result.heads,
            surah: sNum,
            ayah: aNum,
            arabicWords: verse ? verse.arabic.split(/\s+/).filter(Boolean) : [],
            preset,
            optIn: optInQalqalah ? ['qalqalah'] : [],
          });
          setTakeFeedback(report);
        }
      }

      const vectorCheck = await verifyLiveEngineVectors({ model });
      const vectorSummary = vectorCheck.skipped
        ? vectorCheck.reason || 'Live vector check skipped'
        : vectorCheck.passed
          ? `Live vectors passed (${vectorCheck.checkedCases} cases across ${vectorCheck.checkedClips} clip runs)`
          : `Live vectors failed (${vectorCheck.failures.length}): ${vectorCheck.failures.slice(0, 3).join('; ')}`;

      setSampleOutput({
        clipName: result.clip.name,
        heardText: result.heardText,
        backend: result.backendText,
        vectorStatus: vectorSummary,
      });

      const payload = {
        clipName: result.clip.name,
        clipKind: result.clip.kind,
        heardText: result.heardText,
        backend: result.backendText,
        diagnosis: result.diagnosis,
        vectorCheck: {
          skipped: vectorCheck.skipped,
          reason: vectorCheck.reason,
          checkedCases: vectorCheck.checkedCases,
          passed: vectorCheck.passed,
          error: vectorCheck.failures.join('; ') || undefined,
        },
      };
      window.__QURANLAB_SAMPLE_RESULT__ = payload;
      console.log('[QuranLab] Sample clip result:', JSON.stringify(payload, null, 2));
    } catch (err) {
      setListening(false);
      setSdkError(formatTajweedError(err));
    }
  }, [client, listening, model, optInQalqalah, preset]);

  // Auto-run sample clip when ?quranlab-sample is opened
  useEffect(() => {
    if (!autoRunSample || autoSampleRanRef.current || sdkState !== 'ready' || !client || !model) {
      return;
    }
    autoSampleRanRef.current = true;
    void handleRunSampleClip();
  }, [autoRunSample, client, handleRunSampleClip, model, sdkState]);

  const settledTokens = decoded ? decoded.tokens.slice(0, decoded.settled) : [];
  const pendingTokens = decoded ? decoded.tokens.slice(decoded.settled) : [];

  const statusText =
    sdkState === 'prefetching'
      ? downloadProgress && downloadProgress.bytesTotal > 0
        ? `Downloading on-device model (${Math.round((downloadProgress.bytesDone / downloadProgress.bytesTotal) * 100)}%)…`
        : 'Preparing on-device model…'
      : sdkState === 'opening'
        ? 'Opening TajweedFormer engine…'
        : sdkState === 'ready'
          ? `On-device ready (${model?.version || '4.0.0'})`
          : sdkState === 'error'
            ? 'SDK setup needs attention'
            : 'Initializing…';

  return (
    <section className="creator-card recite-card" aria-label="Live Quran Recitation">
      <div className="card-heading">
        <div>
          <div className="section-kicker">ON-DEVICE TAJWEEDFORMER SDK</div>
          <h2>Live recitation</h2>
        </div>
        <div className="database-status">
          <span className="status-dot" />
          {statusText}
        </div>
      </div>

      <p className="recite-lead">
        Audio stays in your browser. TajweedFormer hears your recitation on-device and displays what it heard in real time; calibrated feedback runs only after a take finishes.
      </p>

      {sdkError && (
        <div className="notice error" role="alert">
          <span>!</span>
          <div>
            <strong>{sdkError.title}:</strong> {sdkError.message}
            {sdkError.fix ? <div style={{ marginTop: 4, opacity: 0.9 }}>{sdkError.fix}</div> : null}
          </div>
          <button type="button" onClick={() => setSdkError(null)}>×</button>
        </div>
      )}

      <div className="recite-controls-grid">
        <div className="recite-field">
          <label htmlFor="recite-surah">SURAH</label>
          <select
            id="recite-surah"
            value={freeMode ? 'free' : String(selectedSurah)}
            disabled={listening}
            onChange={(e) => {
              if (e.target.value === 'free') {
                setFreeMode(true);
              } else {
                setFreeMode(false);
                setSelectedSurah(Number(e.target.value));
                setSelectedAyah(1);
              }
              setTakeFeedback(null);
            }}
          >
            <option value="free">Free recitation (heard text only)</option>
            {surahs.map((s) => (
              <option key={s.surah} value={String(s.surah)}>
                {s.surah}. {s.name} ({s.verseCount} Ayahs)
              </option>
            ))}
          </select>
        </div>

        <div className="recite-field">
          <label htmlFor="recite-ayah">AYAH</label>
          <select
            id="recite-ayah"
            value={String(selectedAyah)}
            disabled={freeMode || listening}
            onChange={(e) => {
              setSelectedAyah(Number(e.target.value));
              setTakeFeedback(null);
            }}
          >
            {Array.from({ length: currentSurahMeta?.verseCount || 7 }, (_, i) => i + 1).map((n) => (
              <option key={n} value={String(n)}>
                Ayah {n}
              </option>
            ))}
          </select>
        </div>

        <div className="recite-field">
          <label htmlFor="recite-preset">FEEDBACK STRICTNESS</label>
          <select
            id="recite-preset"
            value={preset}
            disabled={freeMode || listening}
            onChange={(e) => setPreset(e.target.value as EnginePreset)}
          >
            <option value="strict">Strict (default, fewest false flags)</option>
            <option value="balanced">Balanced</option>
            <option value="sensitive">Sensitive</option>
          </select>
        </div>
      </div>

      {!freeMode && ayahText && (
        <div className="recite-reference-card">
          <div className="recite-reference-meta">
            <span>{ayahText.surah}:{ayahText.ayah} · {ayahText.surahName}</span>
            <label className="recite-optin">
              <input
                type="checkbox"
                checked={optInQalqalah}
                disabled={listening}
                onChange={(e) => setOptInQalqalah(e.target.checked)}
              />
              <span>Include experimental Qalqalah check</span>
            </label>
          </div>
          <div className="recite-arabic" dir="rtl" lang="ar">
            {formatArabicForDigitalKhatt(ayahText.arabic)}
          </div>
          <div className="recite-english">{ayahText.english}</div>
        </div>
      )}

      <div className="recite-actions-row">
        {!listening ? (
          <button
            type="button"
            className="create-button recite-listen-btn"
            disabled={sdkState !== 'ready'}
            onClick={() => void handleStartMicrophone()}
          >
            Start Microphone Recitation <span>→</span>
          </button>
        ) : (
          <button
            type="button"
            className="studio-secondary-btn recite-stop-btn"
            onClick={() => void finishActiveSession()}
          >
            Finish &amp; Check Take
          </button>
        )}

        {showSampleButton && (
          <button
            id="quranlab-run-sample"
            type="button"
            className="studio-secondary-btn"
            disabled={sdkState !== 'ready' || listening}
            onClick={() => void handleRunSampleClip()}
          >
            Play Sample Clip (No Mic)
          </button>
        )}
      </div>

      <div className="recite-heard-box" aria-live="polite">
        <div className="section-kicker">WHAT THE MODEL HEARD</div>
        <div id="quranlab-heard" className="recite-heard-stream">
          {decoded ? (
            decoded.tokens.length > 0 ? (
              <>
                <span className="tokens-settled">
                  {settledTokens.map((t) => t.name).join(' ')}
                </span>
                {pendingTokens.length > 0 && (
                  <span className="tokens-pending">
                    {settledTokens.length > 0 ? ' ' : ''}
                    {pendingTokens.map((t) => t.name).join(' ')}
                  </span>
                )}
              </>
            ) : (
              <span className="tokens-settled">{decoded.text || 'Listening…'}</span>
            )
          ) : (
            <span className="recite-placeholder">
              {listening ? 'Listening for recitation…' : 'Press Start Microphone Recitation and recite the selected Ayah.'}
            </span>
          )}
        </div>
        {decoded && (
          <div className="recite-heard-raw">
            <code>{decoded.text || '(empty)'}</code>
            <span>{decoded.isFinal ? 'Final' : `Streaming · ${decoded.settled} settled`}</span>
          </div>
        )}
      </div>

      {takeFeedback && (
        <div className="recite-feedback-box">
          <div className="recite-feedback-head">
            <div className="section-kicker">POST-TAKE FEEDBACK ({takeFeedback.preset.toUpperCase()})</div>
            <span className={`status-pill ${takeFeedback.findings.length === 0 ? 'complete' : 'error'}`}>
              {takeFeedback.findings.length === 0
                ? 'NO ITEMS FLAGGED'
                : `${takeFeedback.findings.length} ITEM${takeFeedback.findings.length === 1 ? '' : 'S'} FLAGGED`}
            </span>
          </div>
          {takeFeedback.findings.length === 0 ? (
            <p className="recite-feedback-empty">
              {takeFeedback.status === 'no-calibration'
                ? takeFeedback.note
                : 'No calibrated differences were flagged in this take.'}
            </p>
          ) : (
            <ul className="recite-findings-list">
              {takeFeedback.findings.map((item) => (
                <li key={item.id}>
                  <strong>{item.ruleLabel}</strong>
                  <span>{item.detail}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="recite-disclaimer">{AUTOMATIC_FEEDBACK_NOTICE}</p>
        </div>
      )}

      {client?.sharing?.isAvailable && (
        <div className="recite-sharing-wrap">
          {React.createElement('quranlab-sharing-settings', { ref: sharingSettingsRef })}
        </div>
      )}

      {sampleOutput && (
        <div id="quranlab-sample-output" className="recite-sample-debug">
          <div className="section-kicker">SAMPLE CLIP VERIFICATION</div>
          <p>
            <strong>{sampleOutput.clipName}</strong> · Backend: <span>{sampleOutput.backend}</span>
          </p>
          {sampleOutput.vectorStatus ? <p>{sampleOutput.vectorStatus}</p> : null}
          <pre data-testid="quranlab-sample-heard">{sampleOutput.heardText}</pre>
          {diagnosis && (
            <details open={autoRunSample}>
              <summary>client.diagnose()</summary>
              <pre id="quranlab-diagnose" data-testid="quranlab-diagnose">
                {JSON.stringify(diagnosis, null, 2)}
              </pre>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
