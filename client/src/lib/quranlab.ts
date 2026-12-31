import {
  TajweedClient,
  TajweedError,
  type TajweedClip,
  type TajweedDecoded,
  type TajweedDiagnosis,
  type TajweedEvent,
  type TajweedHead,
  type TajweedHeads,
  type TajweedModel,
  type TajweedSession,
} from '@quran-lab/tajweedformer';
import {
  evaluateRecitationTake,
  type EngineHeadsMap,
  type EnginePreset,
  type EngineResult,
  type WordPreset,
} from './tajweedEngine';

export const FEEDBACK_HEADS = [
  'log_probs',
  'inter1_log_probs',
  'timing_log_probs',
  'gem',
  'attr_qalqalah',
  'conf',
] as const;

export const AUTOMATIC_FEEDBACK_NOTICE =
  'Automatic tajweed feedback can be wrong. It does not replace a qualified teacher.';

let clientPromise: Promise<TajweedClient> | null = null;
let modelPromise: Promise<TajweedModel> | null = null;

export function getQuranLabKey(): string {
  const runtimeKey = typeof window !== 'undefined'
    ? (window.__RUNTIME_ENV__?.VITE_QURANLAB_KEY || '').trim()
    : '';
  if (
    import.meta.env.DEV &&
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')
  ) {
    const devKey = (import.meta.env.VITE_QURANLAB_DEV_KEY || '').trim();
    if (devKey) return devKey;
  }
  return (runtimeKey || import.meta.env.VITE_QURANLAB_KEY || '').trim();
}

export function isQuranLabConfigured(): boolean {
  return getQuranLabKey().startsWith('qlk_');
}

export function isEmbeddedInParentFrame(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

export async function getQuranLabClient(): Promise<TajweedClient> {
  const key = getQuranLabKey();
  if (!key) {
    throw new Error('VITE_QURANLAB_KEY is not configured in this build.');
  }
  if (!clientPromise) {
    clientPromise = TajweedClient.create({
      key,
      appVersion: '1.0.0',
    }).catch((err) => {
      clientPromise = null;
      throw err;
    });
  }
  return clientPromise;
}

export async function prefetchQuranLabModel(
  onProgress?: (progress: { bytesDone: number; bytesTotal: number }) => void,
): Promise<{ bytesDone: number; bytesTotal: number; complete: boolean }> {
  const client = await getQuranLabClient();
  return client.prefetch({ onProgress });
}

export interface GetQuranLabModelOptions {
  /** Skip model.reference.fetch() when only audio recognition is needed. */
  withReference?: boolean;
  /** Progress callback fired while downloading/verifying the on-device model. */
  onDownloadProgress?: (progress: { bytesDone: number; bytesTotal: number }) => void;
}

function isRetryableModelLoadError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: string }).code;
  return code === 'download_failed' || code === 'needs_connection';
}

export async function getQuranLabModel(options: GetQuranLabModelOptions = {}): Promise<TajweedModel> {
  const { withReference = true, onDownloadProgress } = options;
  if (!modelPromise) {
    modelPromise = (async () => {
      const client = await getQuranLabClient();
      // Ensure the encrypted model bundle is downloaded and verified on-device before opening it.
      let lastPrefetchError: unknown = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await client.prefetch({ onProgress: onDownloadProgress });
          if (result.complete) {
            lastPrefetchError = null;
            break;
          }
        } catch (err) {
          lastPrefetchError = err;
          if (attempt === 0 && isRetryableModelLoadError(err) && !isEmbeddedInParentFrame()) {
            await new Promise((r) => setTimeout(r, 800));
            continue;
          }
          // Fall through to client.model() if prefetch fails offline; it can still open an already-cached model.
          break;
        }
      }

      let model: TajweedModel;
      try {
        model = await client.model();
      } catch (err) {
        if (lastPrefetchError && (err as { code?: string })?.code === 'needs_connection') {
          throw lastPrefetchError;
        }
        throw err;
      }

      if (withReference && model.reference && !model.reference.isDownloaded) {
        await model.reference.fetch();
      }
      return model;
    })().catch((err) => {
      modelPromise = null;
      throw err;
    });
  } else if (withReference) {
    const existing = await modelPromise;
    if (existing.reference && !existing.reference.isDownloaded) {
      await existing.reference.fetch();
    }
    return existing;
  }
  return modelPromise;
}

export function formatTajweedError(err: unknown): {
  title: string;
  message: string;
  fix?: string;
  code?: string;
  needsStandaloneTab?: boolean;
} {
  if (err instanceof TajweedError || (err && typeof err === 'object' && 'code' in err && 'fix' in err)) {
    const te = err as TajweedError & {
      errorCause?: { stage?: string; reason?: string; needs?: string; httpStatus?: number; errorCode?: string };
    };
    const embeddedBlocked = te.code === 'needs_connection' && isEmbeddedInParentFrame();
    const causeParts: string[] = [];
    if (te.errorCause?.stage) causeParts.push(`stage: ${te.errorCause.stage}`);
    if (te.errorCause?.reason) causeParts.push(`reason: ${te.errorCause.reason}`);
    if (te.errorCause?.needs) causeParts.push(`needs: ${te.errorCause.needs}`);
    if (te.errorCause?.httpStatus) causeParts.push(`HTTP ${te.errorCause.httpStatus}`);
    if (te.errorCause?.errorCode) causeParts.push(te.errorCause.errorCode);
    const baseMsg = te.message || 'Quran Lab SDK encountered an error.';
    const message = embeddedBlocked
      ? 'The on-device TajweedFormer frame is blocked inside this embedded preview because the parent origin is not in your key\'s frame-ancestors list.'
      : causeParts.length > 0
        ? `${baseMsg} (${causeParts.join(', ')})`
        : baseMsg;
    const fix = embeddedBlocked
      ? 'Open this app directly in its own browser tab so the model can download and run on your device, then click Retry analysis.'
      : te.fix;
    return {
      title: `SDK error (${te.code})`,
      message,
      fix,
      code: te.code,
      needsStandaloneTab: embeddedBlocked,
    };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return {
    title: 'Recitation error',
    message: msg || 'Unexpected error during recitation.',
  };
}

export function formatTajweedDiagnosticMessage(err: unknown): {
  message: string;
  code?: string;
  needsStandaloneTab: boolean;
} {
  const formatted = formatTajweedError(err);
  const full = formatted.fix && !formatted.message.includes(formatted.fix)
    ? `${formatted.message} ${formatted.fix}`
    : formatted.message;
  return {
    message: full,
    code: formatted.code,
    needsStandaloneTab: Boolean(formatted.needsStandaloneTab),
  };
}

export interface FeedbackFinding {
  id: string;
  kind: 'site' | 'word' | 'madd' | 'qalqalah' | 'gemination';
  wordIndex: number | null;
  ruleLabel: string;
  detail: string;
}

export interface TakeFeedbackReport {
  status: 'evaluated' | 'no-calibration';
  preset: EnginePreset;
  engineResult: EngineResult | null;
  findings: FeedbackFinding[];
  note: string;
}

const SITE_CLASS_LABELS: Record<string, string> = {
  vowel_sub: 'Vowel quality difference',
  vowel_del: 'Short vowel possibly omitted',
  vowel_ins: 'Extra vowel sound heard',
  short_to_long: 'Short vowel heard lengthened',
  long_to_short: 'Long vowel heard shortened',
  cons_sub: 'Letter articulation difference',
  cons_del: 'Letter sound possibly omitted',
};

function formatUnitsList(units: readonly number[], model: TajweedModel): string {
  return units
    .map((u) => model.tokens.name(u) ?? String(u))
    .join('');
}

function toEngineHead(head: TajweedHead | null): { frames: number; classes: number; values: Float32Array } | null {
  if (!head) return null;
  return {
    frames: head.frames,
    classes: head.classes,
    values: head.values,
  };
}

export function extractEngineHeads(heads: TajweedHeads): EngineHeadsMap | null {
  const lp = toEngineHead(heads.get('log_probs'));
  const inter1 = toEngineHead(heads.get('inter1_log_probs'));
  const timing = toEngineHead(heads.get('timing_log_probs'));
  if (!lp || !inter1 || !timing) return null;
  return {
    log_probs: lp,
    inter1_log_probs: inter1,
    timing_log_probs: timing,
    attr_qalqalah: toEngineHead(heads.get('attr_qalqalah')),
    gem: toEngineHead(heads.get('gem')),
  };
}

export async function evaluateAyahTakeFeedback(options: {
  client: TajweedClient;
  model: TajweedModel;
  session: TajweedSession;
  heads: TajweedHeads;
  surah: number;
  ayah: number;
  arabicWords?: string[];
  preset?: EnginePreset;
  wordPreset?: WordPreset;
  optIn?: string[];
}): Promise<TakeFeedbackReport> {
  const {
    client,
    model,
    session,
    heads,
    surah,
    ayah,
    arabicWords = [],
    preset = 'strict',
    wordPreset = 'strict',
    optIn = [],
  } = options;

  if (!model.calibration || !model.reference) {
    return {
      status: 'no-calibration',
      preset,
      engineResult: null,
      findings: [],
      note: 'Loaded model does not include calibration or reference data; showing what the model heard only.',
    };
  }

  await model.reference.fetch();
  const ref = await model.reference.units(surah, ayah);
  const engineHeads = extractEngineHeads(heads);
  if (!engineHeads) {
    return {
      status: 'no-calibration',
      preset,
      engineResult: null,
      findings: [],
      note: 'Required model heads were not captured for this take.',
    };
  }

  const tokenNames: string[] = [];
  for (let i = 0; i < model.tokens.count; i++) {
    tokenNames.push(model.tokens.name(i) ?? String(i));
  }

  const engineResult = evaluateRecitationTake({
    heads: engineHeads,
    calibration: model.calibration.json as Record<string, any>,
    context: model.defaultContext,
    input: {
      units: ref.units,
      words: ref.words,
    },
    preset,
    wordPreset,
    optIn,
    tokenNames,
  });

  const findings: FeedbackFinding[] = [];
  const maddPreset: 'strict' | 'balanced' = preset === 'strict' ? 'strict' : 'balanced';

  const getWordText = (wordIdx: number): string => {
    const candidate = arabicWords[wordIdx];
    return candidate ? ` (${candidate})` : '';
  };

  for (const site of engineResult.sites) {
    const flag = site.flagged[preset];
    if (!flag.site_class) continue;
    const alt = site.classes[flag.site_class];
    const expectedText = formatUnitsList(site.window, model);
    const heardText = alt ? formatUnitsList(alt.alternative, model) : '';
    const ruleLabel = SITE_CLASS_LABELS[flag.site_class] || flag.site_class;
    findings.push({
      id: `site-${site.i}-${flag.site_class}`,
      kind: 'site',
      wordIndex: site.word,
      ruleLabel,
      detail: `Word ${site.word + 1}${getWordText(site.word)}: model heard "${heardText || 'omitted'}" where the ayah has "${expectedText}".`,
    });
  }

  // Flag words where no specific site flagged inside the word
  const flaggedWordIndices = new Set(findings.map((f) => f.wordIndex).filter((w): w is number => w !== null));
  for (const w of engineResult.words) {
    if (!w.flagged[wordPreset] || flaggedWordIndices.has(w.word)) continue;
    findings.push({
      id: `word-${w.word}`,
      kind: 'word',
      wordIndex: w.word,
      ruleLabel: 'Word difference detected',
      detail: `Word ${w.word + 1}${getWordText(w.word)}: pronunciation differed from expected recitation pattern.`,
    });
  }

  for (const m of engineResult.madd.items) {
    if (!m.flagged[maddPreset]) continue;
    const wordIdx = engineResult.path_word[m.i] ?? null;
    const observedCount = m.count[maddPreset];
    const expectedCounts = m.scoring.join(' or ');
    findings.push({
      id: `madd-${m.i}`,
      kind: 'madd',
      wordIndex: wordIdx,
      ruleLabel: 'Vowel lengthening (Madd)',
      detail:
        wordIdx !== null
          ? `Word ${wordIdx + 1}${getWordText(wordIdx)}: lengthened vowel measured around ${observedCount} counts (expected ${expectedCounts}).`
          : `Lengthened vowel measured around ${observedCount} counts (expected ${expectedCounts}).`,
    });
  }

  for (const q of engineResult.qalqalah) {
    if (!q.flagged[maddPreset]) continue;
    const wordIdx = engineResult.path_word[q.i] ?? null;
    findings.push({
      id: `qalqalah-${q.i}`,
      kind: 'qalqalah',
      wordIndex: wordIdx,
      ruleLabel: 'Qalqalah bounce (experimental)',
      detail:
        wordIdx !== null
          ? `Word ${wordIdx + 1}${getWordText(wordIdx)}: echoing bounce was below threshold.`
          : 'Qalqalah release was below threshold.',
    });
  }

  // Report anonymous aggregated counts to SDK analytics & session
  try {
    const classCounts = new Map<string, { checked: number; flagged: number }>();
    for (const site of engineResult.sites) {
      const f = site.flagged[preset];
      for (const cls of Object.keys(site.classes)) {
        const entry = classCounts.get(cls) || { checked: 0, flagged: 0 };
        entry.checked += 1;
        if (f.classes.includes(cls)) entry.flagged += 1;
        classCounts.set(cls, entry);
      }
    }
    for (const [cls, stats] of classCounts.entries()) {
      client.analytics.reportChecks(cls, stats.checked, stats.flagged);
    }
    if (engineResult.madd.items.length > 0) {
      const flaggedMadd = engineResult.madd.items.filter((m) => m.flagged[maddPreset]).length;
      client.analytics.reportChecks('madd', engineResult.madd.items.length, flaggedMadd);
    }

    const ruleSet = [...new Set(findings.map((f) => f.kind === 'madd' ? 'madd' : f.kind === 'qalqalah' ? 'qalqalah' : f.ruleLabel))];
    session.reportRecited(surah, ayah, ayah, {
      outcome:
        findings.length === 0
          ? { correct: true }
          : { correct: false, mistakes: findings.length, rules: ruleSet },
    });
  } catch {
    // Non-fatal analytics reporting
  }

  return {
    status: 'evaluated',
    preset,
    engineResult,
    findings,
    note: AUTOMATIC_FEEDBACK_NOTICE,
  };
}

export interface LiveClipRunResult {
  clip: TajweedClip;
  heardText: string;
  decoded: TajweedDecoded | null;
  heads: TajweedHeads;
  diagnosis: TajweedDiagnosis;
  backendText: string;
  events: TajweedEvent[];
}

export async function runSampleClipTake(options: {
  client: TajweedClient;
  model: TajweedModel;
  clipIndex?: number;
  pace?: 'fast' | 'realTime';
  backend?: 'auto' | 'cpu';
  context?: string;
  onDecoded?: (decoded: TajweedDecoded) => void;
}): Promise<LiveClipRunResult> {
  const { client, model, clipIndex = 0, pace = 'fast', backend, context, onDecoded } = options;
  const clip = model.sampleClips[clipIndex];
  if (!clip) {
    throw new Error(`No sample clip at index ${clipIndex}.`);
  }

  let latestDecoded: TajweedDecoded | null = null;
  const events: TajweedEvent[] = [];
  const session = await model.listen({
    from: clip,
    pace,
    backend,
    context,
    heads: [...FEEDBACK_HEADS],
    onEvent: (ev) => events.push(ev),
  });

  for await (const chunk of session.chunks) {
    latestDecoded = chunk.decoded;
    onDecoded?.(chunk.decoded);
  }

  const heads = await session.finish();
  const finalDecoded = latestDecoded?.isFinal ? latestDecoded : heads.decoded();
  onDecoded?.(finalDecoded);

  const diagnosis = await client.diagnose();
  const backendInfo = session.backend || model.backend;
  return {
    clip,
    heardText: finalDecoded.text || '',
    decoded: finalDecoded,
    heads,
    diagnosis,
    backendText: `${backendInfo.kind} (${backendInfo.name})`,
    events,
  };
}

function applyCalibrationChanges(
  baseCal: Record<string, any>,
  changes?: Record<string, unknown>,
): Record<string, any> {
  const copy = JSON.parse(JSON.stringify(baseCal));
  if (!changes) return copy;
  for (const [dotPath, value] of Object.entries(changes)) {
    const parts = dotPath.split('.');
    let cursor: any = copy;
    for (let i = 0; i < parts.length - 1; i++) {
      cursor = cursor[parts[i]];
    }
    cursor[parts[parts.length - 1]] = value;
  }
  return copy;
}

function removeIndexFromPathUnits(
  unitsWithBars: number[],
  wordsWithBars: number[],
  targetPathIndex: number,
  replacementUnit: number,
): { units: number[]; words: number[] } {
  const units = unitsWithBars.slice();
  const words = wordsWithBars.slice();
  let p = 0;
  for (let i = 0; i < units.length; i++) {
    if (units[i] !== 1) {
      if (p === targetPathIndex) {
        units[i] = replacementUnit;
        break;
      }
      p += 1;
    }
  }
  return { units, words };
}

export async function verifyLiveEngineVectors(options: {
  model: TajweedModel;
  vectorsJson?: any;
}): Promise<{
  skipped?: boolean;
  reason?: string;
  checkedCases: number;
  checkedClips: number;
  passed: boolean;
  failures: string[];
}> {
  const { model } = options;
  const calSha = model.calibration?.sha256;
  if (!model.calibration || !model.reference || !calSha) {
    return {
      skipped: true,
      reason: `No engine vectors for calibration ${calSha || 'none'} yet.`,
      checkedCases: 0,
      checkedClips: 0,
      passed: true,
      failures: [],
    };
  }

  let vectors = options.vectorsJson || (typeof window !== 'undefined' ? (window as any).__QURANLAB_VECTORS__ : undefined);
  if (!vectors) {
    try {
      const idxRes = await fetch('https://sdk.quranlab.ai/engine-vectors/index.json');
      if (!idxRes.ok) throw new Error(`HTTP ${idxRes.status}`);
      const indexList = (await idxRes.json()) as Array<{ calibration_sha256: string; url: string }>;
      const match = Array.isArray(indexList)
        ? indexList.find((e) => e.calibration_sha256 === calSha)
        : undefined;
      if (!match) {
        return {
          skipped: true,
          reason: `No engine vectors for calibration ${calSha} yet.`,
          checkedCases: 0,
          checkedClips: 0,
          passed: true,
          failures: [],
        };
      }
      const vecRes = await fetch(match.url);
      if (!vecRes.ok) throw new Error(`HTTP ${vecRes.status}`);
      vectors = await vecRes.json();
    } catch {
      return {
        skipped: true,
        reason: `No engine vectors for calibration ${calSha} yet.`,
        checkedCases: 0,
        checkedClips: 0,
        passed: true,
        failures: [],
      };
    }
  }

  if (vectors.calibration_sha256 && vectors.calibration_sha256 !== calSha) {
    return {
      skipped: true,
      reason: `No engine vectors for calibration ${calSha} yet.`,
      checkedCases: 0,
      checkedClips: 0,
      passed: true,
      failures: [],
    };
  }

  await model.reference.fetch();
  const baseCal = model.calibration.json as Record<string, any>;
  const tol = vectors.tolerance || { llr: 0.001, probability: 0.0001, ratio: 0.001, spans: 0 };
  const tokenNames: string[] = [];
  for (let i = 0; i < model.tokens.count; i++) {
    tokenNames.push(model.tokens.name(i) ?? String(i));
  }

  const clipMap = new Map(model.sampleClips.map((c) => [c.name, c]));
  const headsByRun = new Map<string, EngineHeadsMap>();
  const cases = (vectors.cases || []) as any[];
  const failures: string[] = [];
  let checkedClips = 0;
  let checkedCases = 0;

  // Run each sample clip present in vectors across each context present for that clip
  const uniqueRuns = new Set<string>();
  for (const c of cases) {
    if (clipMap.has(c.clip)) {
      uniqueRuns.add(`${c.context}::${c.clip}`);
    }
  }

  for (const key of uniqueRuns) {
    const [context, clipName] = key.split('::');
    const clip = clipMap.get(clipName)!;
    const session = await model.listen({
      from: clip,
      context,
      backend: 'cpu',
      pace: 'fast',
      heads: [...FEEDBACK_HEADS],
    });
    for await (const _chunk of session.chunks) {
      // consume stream to completion
    }
    const rawHeads = await session.finish();
    const extracted = extractEngineHeads(rawHeads);
    if (!extracted) {
      failures.push(`${context}/${clipName}: missing required engine heads`);
      continue;
    }
    headsByRun.set(key, extracted);
    checkedClips += 1;
  }

  for (const c of cases) {
    const runHeads = headsByRun.get(`${c.context}::${c.clip}`);
    if (!runHeads) continue;
    checkedCases += 1;
    const tag = `${c.context}/${c.clip} (${c.kind})`;

    let inputData = c.input;
    if (c.kind === 'mutated' && c.mutation) {
      const ref = await model.reference.units(c.ayah[0], c.ayah[1]);
      const mutated = removeIndexFromPathUnits(ref.units, ref.words, c.mutation.unit, c.mutation.to);
      inputData = {
        units: mutated.units,
        words: mutated.words,
        lengthening: c.input?.lengthening,
        geminate: c.input?.geminate,
      };
    }

    const cal = applyCalibrationChanges(baseCal, c.calibration_changes);
    const actual = evaluateRecitationTake({
      heads: runHeads,
      calibration: cal,
      context: c.context,
      input: inputData,
      optIn: c.opt_in || [],
      tokenNames,
    });

    if (JSON.stringify(actual.path) !== JSON.stringify(c.path)) {
      failures.push(`${tag}: path mismatch`);
    }
    if (JSON.stringify(actual.spans) !== JSON.stringify(c.spans)) {
      failures.push(`${tag}: spans mismatch`);
    }
    if (JSON.stringify(actual.must_flag) !== JSON.stringify(c.must_flag)) {
      failures.push(`${tag}: must_flag mismatch`);
    }
    for (let sIdx = 0; sIdx < (c.sites || []).length; sIdx++) {
      const expS = c.sites[sIdx];
      const actS = actual.sites[sIdx];
      if (!actS) {
        failures.push(`${tag}: missing site ${sIdx}`);
        continue;
      }
      for (const [cls, expAlt] of Object.entries<any>(expS.classes || {})) {
        const actAlt = actS.classes[cls];
        if (!actAlt || Math.abs(actAlt.fused - expAlt.fused) > tol.llr) {
          failures.push(`${tag}: site ${sIdx} ${cls} fused ${actAlt?.fused} vs ${expAlt.fused}`);
        }
      }
    }
  }

  return {
    skipped: false,
    checkedCases,
    checkedClips,
    passed: failures.length === 0,
    failures,
  };
}
