import { GoogleGenAI, ThinkingLevel } from '@google/genai';
import {
  AUDIO_MODEL_PRIORITY as CONFIG_AUDIO_PRIORITY,
  getGeminiApiKey,
  TRANSCRIPTION_MODEL_PRIORITY as CONFIG_TRANSCRIPTION_PRIORITY,
  TRANSLATION_MODEL_PRIORITY as CONFIG_TRANSLATION_PRIORITY,
} from './config.js';
import type { ModelMetric } from './types.js';

export type ModelTaskType = 'text' | 'audio' | 'transcribe';

export const TRANSLATION_MODEL_PRIORITY = CONFIG_TRANSLATION_PRIORITY;
export const AUDIO_MODEL_PRIORITY = CONFIG_AUDIO_PRIORITY;
export const TRANSCRIPTION_MODEL_PRIORITY = CONFIG_TRANSCRIPTION_PRIORITY;
export const CANDIDATE_TRANSLATE_MODELS = [...TRANSLATION_MODEL_PRIORITY];

// Strictly prohibited / deprecated / non-text-audio models (never use or route to)
const PROHIBITED_DEPRECATED_PATTERNS = [
  /^gemini-1\./i,
  /^gemini-pro$/i,
  /^gemini-pro-vision$/i,
  /^gemini-2\.0-/i,
  /embedding/i,
  /decision/i,
  /-tts\b/i,
  /-live\b/i,
  /live-translate/i,
  /transcribe-live/i,
  /image/i,
  /nano-banana/i,
  /imagen/i,
  /veo/i,
  /lyria/i,
  /genie/i,
  /omni/i,
  /deep-research/i,
  /computer-use/i,
  /robotics/i,
  /^aqa$/i,
];

// Paid-only models that require paid billing flow — excluded from automatic free-tier routing
const PAID_ONLY_PATTERNS = [
  /^gemini-4-(carbon|neon|argon)\b/i,
  /-pro\b/i,
  /\bpro-/i,
  /gemini-3\.1-pro/i,
  /gemini-2\.5-pro/i,
];

interface InternalMetricEntry {
  latencies: number[];
  ewmaLatencyMs?: number;
  consecutiveFailures: number;
  permanentlyUnavailable: boolean;
  schemaUnsupported: boolean;
  systemInstructionUnsupported: boolean;
  thinkingUnsupported: boolean;
  cooldownUntil?: number;
  metric: ModelMetric;
}

interface FamilyFailureState {
  count: number;
  lastAt: number;
}

const metrics = new Map<string, InternalMetricEntry>();
const familyFailures = new Map<string, FamilyFailureState>();
let lastRateLimit429At = 0;

const FAMILY_PENALTY_WINDOW_MS = 45_000;
const DISCOVERY_TTL_MS = 10 * 60_000;
let discoveredModelsCache: { models: string[]; listedSet: Set<string>; fetchedAt: number } | null = null;
let discoveryInFlight: Promise<string[]> | null = null;

export function createGeminiClient(apiKeyOverride?: string): GoogleGenAI {
  const apiKey = apiKeyOverride || getGeminiApiKey();
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

export function resetModelRouterState() {
  metrics.clear();
  familyFailures.clear();
  lastRateLimit429At = 0;
  discoveredModelsCache = null;
  discoveryInFlight = null;
}

export function _setDiscoveredModelsCacheForTest(listedModels: string[]) {
  const normalized = listedModels.map(normalizeModelId).filter(Boolean);
  const listedSet = new Set(normalized);
  const eligible = normalized.filter((m) => isEligibleFreeModel(m, 'text') || m === 'gemini-3.5-transcribe');
  discoveredModelsCache = {
    models: eligible,
    listedSet,
    fetchedAt: Date.now(),
  };
}

export function normalizeModelId(raw: string): string {
  return String(raw || '').trim().replace(/^models\//i, '');
}

export function isModelGemma(model: string): boolean {
  return /^gemma-/i.test(normalizeModelId(model));
}

export function isModelGemini4(model: string): boolean {
  return /^gemini-4-/i.test(normalizeModelId(model));
}

export function isModelGemini3Series(model: string): boolean {
  return /^gemini-3/i.test(normalizeModelId(model));
}

export function getModelFamily(rawModel: string): string {
  const m = normalizeModelId(rawModel).toLowerCase();
  if (m === 'gemini-3.5-transcribe') return 'transcribe-3.5';
  if (/^gemini-4-/.test(m)) return 'gemini-4';
  if (/^gemini-3\.1-/.test(m)) return 'gemini-3.1';
  if (/^gemini-3(?:\.\d+)?-/.test(m)) return 'gemini-3';
  if (/^gemini-2\.5-flash-lite/.test(m)) return 'gemini-2.5-lite';
  if (/^gemini-2\.5-/.test(m)) return 'gemini-2.5';
  if (/^gemini-flash-lite/.test(m)) return 'gemini-alias-lite';
  if (/^gemini-flash/.test(m)) return 'gemini-alias';
  if (/^gemma-3n-/.test(m)) return 'gemma-3n';
  if (/^gemma-4-/.test(m)) return 'gemma-4';
  if (/^gemma-/.test(m)) return 'gemma-3';
  return m.split('-').slice(0, 2).join('-') || 'other';
}

export function supportsStructuredJsonSchema(model: string): boolean {
  const id = normalizeModelId(model);
  if (isModelGemma(id)) return false;
  if (metrics.get(id)?.schemaUnsupported) return false;
  return true;
}

export function supportsSystemInstruction(model: string): boolean {
  const id = normalizeModelId(model);
  if (isModelGemma(id)) return false;
  if (metrics.get(id)?.systemInstructionUnsupported) return false;
  return true;
}

export function supportsThinkingConfig(model: string): boolean {
  const id = normalizeModelId(model);
  if (isModelGemma(id)) return false;
  if (metrics.get(id)?.thinkingUnsupported) return false;
  return isModelGemini4(id) || (isModelGemini3Series(id) && !/flash-lite/i.test(id) && !/transcribe/i.test(id));
}

export function markModelSchemaUnsupported(model: string) {
  const entry = getEntry(normalizeModelId(model));
  entry.schemaUnsupported = true;
}

export function markModelSystemInstructionUnsupported(model: string) {
  const entry = getEntry(normalizeModelId(model));
  entry.systemInstructionUnsupported = true;
}

export function markModelThinkingUnsupported(model: string) {
  const entry = getEntry(normalizeModelId(model));
  entry.thinkingUnsupported = true;
}

export function isEligibleFreeModel(rawModel: string, taskType: ModelTaskType = 'text'): boolean {
  const model = normalizeModelId(rawModel);
  if (!model) return false;

  // Transcribe-only models are restricted to transcription tasks
  if (/transcribe/i.test(model)) {
    return taskType === 'transcribe';
  }

  for (const pattern of PROHIBITED_DEPRECATED_PATTERNS) {
    if (pattern.test(model)) return false;
  }
  for (const pattern of PAID_ONLY_PATTERNS) {
    if (pattern.test(model)) return false;
  }

  // Gemma open models are text-only (no audio input)
  if (isModelGemma(model)) {
    return taskType === 'text';
  }

  // Only allow Gemini or Gemma text/multimodal models
  return /^(gemini|gemma)-/i.test(model);
}

/**
 * Baseline latency heuristic (ms) from fastest free-tier models -> slowest.
 * Used before live latency measurements arrive and for breaking ties.
 */
export function estimateModelBaseLatencyMs(rawModel: string, taskType: ModelTaskType = 'text'): number {
  const m = normalizeModelId(rawModel).toLowerCase();

  if (m === 'gemini-3.5-transcribe') {
    return taskType === 'transcribe' ? 450 : 9_999;
  }
  if (m === 'gemini-3.1-flash-lite') return 550;
  if (m === 'gemini-3.1-flash-lite-preview') return 600;
  if (m === 'gemini-3.5-flash-lite') return 620;
  if (m === 'gemini-2.5-flash-lite') return 680;
  if (/^gemini-2\.5-flash-lite/.test(m)) return 730;
  if (m === 'gemini-flash-lite-latest' || /flash-lite/i.test(m)) return 780;
  if (m === 'gemini-4-hydrogen') return 1_050;
  if (m === 'gemini-3.8-flash') return 1_080;
  if (m === 'gemini-3.7-flash') return 1_120;
  if (m === 'gemini-3.6-flash') return 1_160;
  if (m === 'gemini-3.5-flash') return 1_200;
  if (m === 'gemini-3-flash-preview' || m === 'gemini-3-flash' || /^gemini-3(?:\.\d+)?-flash/.test(m)) return 1_250;
  if (m === 'gemini-2.5-flash') return 1_400;
  if (/^gemini-2\.5-flash/.test(m)) return 1_500;
  if (m === 'gemini-flash-latest' || /flash/i.test(m)) return 1_650;
  if (/gemma-3n-e2b/i.test(m)) return 1_850;
  if (/gemma-3n/i.test(m)) return 1_950;
  if (/gemma-3-1b/i.test(m)) return 2_050;
  if (/gemma-3-4b/i.test(m)) return 2_150;
  if (/gemma-4-26b/i.test(m)) return 2_250;
  if (/gemma-4-31b/i.test(m)) return 2_400;
  if (/gemma-3-12b/i.test(m)) return 2_500;
  if (/gemma-4-/i.test(m)) return 2_650;
  if (/gemma-3-27b/i.test(m)) return 2_900;
  if (/^gemma-/i.test(m)) return 3_100;
  return 2_400;
}

export function getEffectiveModelTimeoutMs(
  rawModel: string,
  baseTimeoutMs: number,
  taskType: ModelTaskType,
): number {
  const m = normalizeModelId(rawModel).toLowerCase();
  if (m === 'gemini-3.5-transcribe') {
    return Math.min(baseTimeoutMs, 42_000);
  }
  if (/flash-lite/i.test(m)) {
    const cap = taskType === 'transcribe' ? 36_000 : taskType === 'audio' ? 34_000 : 28_000;
    return Math.min(baseTimeoutMs, cap);
  }
  if (/^gemma-/i.test(m)) {
    return Math.min(baseTimeoutMs, 26_000);
  }
  const cap = taskType === 'transcribe' ? 42_000 : taskType === 'audio' ? 38_000 : 32_000;
  return Math.min(baseTimeoutMs, cap);
}

function getEntry(rawModel: string): InternalMetricEntry {
  const model = normalizeModelId(rawModel);
  if (!metrics.has(model)) {
    metrics.set(model, {
      latencies: [],
      consecutiveFailures: 0,
      permanentlyUnavailable: false,
      schemaUnsupported: false,
      systemInstructionUnsupported: false,
      thinkingUnsupported: false,
      metric: {
        model,
        attempts: 0,
        successes: 0,
        failures: 0,
        timeouts: 0,
        rate429: 0,
        rate503: 0,
      },
    });
  }
  return metrics.get(model)!;
}

function recordFamilyHealth(rawModel: string, ok: boolean, status?: number, errorMessage = '') {
  const family = getModelFamily(rawModel);
  if (ok) {
    familyFailures.delete(family);
    return;
  }
  const isCapacityOrSlow =
    status === 503 ||
    status === 429 ||
    status === 504 ||
    status === 408 ||
    /timeout|timed out|UNAVAILABLE|high demand|RESOURCE_EXHAUSTED|overloaded/i.test(errorMessage);
  if (!isCapacityOrSlow) return;

  const now = Date.now();
  const prev = familyFailures.get(family);
  if (!prev || now - prev.lastAt > FAMILY_PENALTY_WINDOW_MS) {
    familyFailures.set(family, { count: 1, lastAt: now });
  } else {
    familyFailures.set(family, { count: Math.min(8, prev.count + 1), lastAt: now });
  }
}

function getFamilyPenaltyMs(rawModel: string): number {
  const family = getModelFamily(rawModel);
  const state = familyFailures.get(family);
  if (!state) return 0;
  const age = Date.now() - state.lastAt;
  if (age > FAMILY_PENALTY_WINDOW_MS) {
    familyFailures.delete(family);
    return 0;
  }
  const decay = 1 - age / FAMILY_PENALTY_WINDOW_MS;
  return Math.round(state.count * 750 * decay);
}

export function recordModelAttempt(
  rawModel: string,
  result: { ok: boolean; latencyMs?: number; status?: number; error?: string },
) {
  const model = normalizeModelId(rawModel);
  const entry = getEntry(model);
  const m = entry.metric;
  m.attempts++;

  if (result.ok) {
    m.successes++;
    m.lastSuccessAt = Date.now();
    entry.consecutiveFailures = 0;
    entry.cooldownUntil = undefined;
    m.cooldownUntil = undefined;
    recordFamilyHealth(model, true);

    if (result.latencyMs != null && Number.isFinite(result.latencyMs)) {
      entry.latencies.push(result.latencyMs);
      if (entry.latencies.length > 120) entry.latencies.shift();
      entry.ewmaLatencyMs =
        entry.ewmaLatencyMs == null
          ? result.latencyMs
          : Math.round(entry.ewmaLatencyMs * 0.6 + result.latencyMs * 0.4);
      m.lastLatencyMs = result.latencyMs;
      const sorted = [...entry.latencies].sort((a, b) => a - b);
      m.p50LatencyMs = sorted[Math.floor(sorted.length * 0.5)];
      m.p95LatencyMs = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    }
  } else {
    m.failures++;
    m.lastError = result.error;
    m.lastStatus = result.status;
    entry.consecutiveFailures++;
    if (result.status === 429) {
      m.rate429++;
      lastRateLimit429At = Date.now();
    }
    if (result.status === 503) {
      m.rate503++;
    }
    if (result.status === 404) {
      entry.permanentlyUnavailable = true;
    }
    if (/timeout|timed out/i.test(result.error || '')) {
      m.timeouts++;
    }
    recordFamilyHealth(model, false, result.status, result.error || '');
  }
}

export function markModelCooldown(rawModel: string, durationMs = 30_000, permanent = false) {
  const model = normalizeModelId(rawModel);
  const entry = getEntry(model);
  const until = Date.now() + durationMs;
  entry.cooldownUntil = until;
  entry.metric.cooldownUntil = until;
  if (permanent) {
    entry.permanentlyUnavailable = true;
  }
}

export function isModelCooledDown(rawModel: string): boolean {
  const model = normalizeModelId(rawModel);
  const entry = metrics.get(model);
  if (!entry?.cooldownUntil) return false;
  if (entry.cooldownUntil <= Date.now()) {
    entry.cooldownUntil = undefined;
    entry.metric.cooldownUntil = undefined;
    if (entry.permanentlyUnavailable) {
      entry.permanentlyUnavailable = false;
    }
    return false;
  }
  return true;
}

export function isModelPermanentlyUnavailable(rawModel: string): boolean {
  const entry = metrics.get(normalizeModelId(rawModel));
  return Boolean(entry?.permanentlyUnavailable && entry?.cooldownUntil && entry.cooldownUntil > Date.now());
}

function jitterMs(baseMs: number, ratio = 0.15): number {
  const delta = baseMs * ratio;
  return Math.max(0, Math.round(baseMs - delta + Math.random() * delta * 2));
}

function computeAdaptiveCooldownMs(rawModel: string, status?: number, errorMessage = ''): { ms: number; permanent: boolean } {
  const entry = getEntry(rawModel);
  const streak = Math.max(1, entry.consecutiveFailures);

  if (status === 404 || /NOT_FOUND|is not found|not supported for generateContent/i.test(errorMessage)) {
    return { ms: 24 * 3600_000, permanent: true };
  }
  if (status === 429 || /RESOURCE_EXHAUSTED|quota|rate limit/i.test(errorMessage)) {
    return { ms: jitterMs(Math.min(180_000, 22_000 * Math.pow(1.8, streak - 1))), permanent: false };
  }
  if (status === 503 || /UNAVAILABLE|high demand|overloaded/i.test(errorMessage)) {
    return { ms: jitterMs(Math.min(120_000, 14_000 * Math.pow(1.75, streak - 1))), permanent: false };
  }
  if (/timeout|timed out|aborted/i.test(errorMessage) || status === 504 || status === 408) {
    return { ms: jitterMs(Math.min(45_000, 9_000 * Math.pow(1.45, streak - 1))), permanent: false };
  }
  return { ms: jitterMs(Math.min(60_000, 10_000 * Math.pow(1.5, streak - 1))), permanent: false };
}

function scoreModelForSpeedAndHealth(rawModel: string, taskType: ModelTaskType): number {
  const model = normalizeModelId(rawModel);
  const entry = metrics.get(model);
  const base = estimateModelBaseLatencyMs(model, taskType);
  const catalogBoost = discoveredModelsCache?.listedSet?.has(model) ? -140 : 0;
  const familyPenalty = getFamilyPenaltyMs(model);

  if (!entry) return Math.max(50, base + catalogBoost + familyPenalty);

  const latencyComponent =
    entry.ewmaLatencyMs != null
      ? Math.round(entry.ewmaLatencyMs * 0.7 + base * 0.3)
      : base;

  const provenBonus = entry.metric.successes > 0 && entry.consecutiveFailures === 0 ? -160 : 0;
  const failurePenalty = entry.consecutiveFailures * 3_500;
  return Math.max(50, latencyComponent + catalogBoost + provenBonus + failurePenalty + familyPenalty);
}

/**
 * Ranks models fastest & healthiest first, cooling models pushed to back (soonest expiry first).
 * Permanently unavailable (404) models are excluded unless nothing else exists.
 */
export function getRankedModels(
  candidates: readonly string[] | string[] = TRANSLATION_MODEL_PRIORITY,
  taskType: ModelTaskType = 'text',
): string[] {
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const raw of candidates) {
    const model = normalizeModelId(raw);
    if (!model || seen.has(model)) continue;
    if (!isEligibleFreeModel(model, taskType)) continue;
    seen.add(model);
    deduped.push(model);
  }

  const nonDead = deduped.filter((m) => !isModelPermanentlyUnavailable(m));
  const pool = nonDead.length > 0 ? nonDead : deduped;

  const active = pool
    .filter((m) => !isModelCooledDown(m))
    .sort((a, b) => scoreModelForSpeedAndHealth(a, taskType) - scoreModelForSpeedAndHealth(b, taskType));

  const cooling = pool
    .filter((m) => isModelCooledDown(m))
    .sort((a, b) => {
      const ca = metrics.get(a)?.cooldownUntil ?? Number.MAX_SAFE_INTEGER;
      const cb = metrics.get(b)?.cooldownUntil ?? Number.MAX_SAFE_INTEGER;
      if (ca !== cb) return ca - cb;
      return scoreModelForSpeedAndHealth(a, taskType) - scoreModelForSpeedAndHealth(b, taskType);
    });

  return [...active, ...cooling];
}

/**
 * Discovers all free-tier Gemini / Gemma models enabled on the configured API key via ai.models.list().
 * Results are cached for 10 minutes and deduplicated across concurrent callers.
 */
export async function discoverFreeGeminiModels(options: { forceRefresh?: boolean; timeoutMs?: number } = {}): Promise<string[]> {
  const now = Date.now();
  if (!options.forceRefresh && discoveredModelsCache && now - discoveredModelsCache.fetchedAt < DISCOVERY_TTL_MS) {
    return discoveredModelsCache.models;
  }
  if (discoveryInFlight) return discoveryInFlight;

  const apiKey = getGeminiApiKey();
  if (!apiKey) return [];

  discoveryInFlight = (async () => {
    try {
      const ai = createGeminiClient(apiKey);
      const collectAll = async (): Promise<Set<string>> => {
        const pager = await ai.models.list();
        const listed = new Set<string>();
        for await (const m of pager as AsyncIterable<any>) {
          const name = normalizeModelId(m?.name || '');
          if (!name) continue;
          const actions: string[] = Array.isArray(m?.supportedActions)
            ? m.supportedActions
            : Array.isArray(m?.supportedGenerationMethods)
              ? m.supportedGenerationMethods
              : [];
          if (actions.length && !actions.includes('generateContent') && name !== 'gemini-3.5-transcribe') {
            continue;
          }
          listed.add(name);
        }
        return listed;
      };

      const listed = await withTimeout(
        collectAll(),
        options.timeoutMs ?? 5_000,
        'Gemini models.list timed out',
      );
      const discoveredFree = [...listed].filter((name) => isEligibleFreeModel(name, 'text') || name === 'gemini-3.5-transcribe');
      discoveredModelsCache = { models: discoveredFree, listedSet: listed, fetchedAt: Date.now() };
      return discoveredFree;
    } catch {
      return discoveredModelsCache?.models || [];
    } finally {
      discoveryInFlight = null;
    }
  })();

  return discoveryInFlight;
}

/**
 * Builds the complete ordered candidate list combining all static speed-tiered free seeds +
 * dynamically discovered free models from the Gemini API. Never shrinks the pool below all
 * valid non-404 seeded backups; catalog-confirmed models are prioritized within their tier.
 */
export async function getAdaptiveModelCandidates(
  taskType: ModelTaskType = 'text',
  baseCandidates?: readonly string[] | string[],
): Promise<string[]> {
  const seed = baseCandidates
    ? [...baseCandidates]
    : taskType === 'transcribe'
      ? [...TRANSCRIPTION_MODEL_PRIORITY]
      : taskType === 'audio'
        ? [...AUDIO_MODEL_PRIORITY]
        : [...TRANSLATION_MODEL_PRIORITY];

  const discovered = await discoverFreeGeminiModels();
  const listedSet = discoveredModelsCache?.listedSet;
  const discoveredEligible = discovered
    .map((raw) => normalizeModelId(raw))
    .filter((m) => Boolean(m) && isEligibleFreeModel(m, taskType));
  const useStrictListedFilter = Boolean(listedSet && listedSet.size >= 3 && discoveredEligible.length >= 2);

  const merged: string[] = [];
  const seen = new Set<string>();

  for (const raw of seed) {
    const m = normalizeModelId(raw);
    if (!m || seen.has(m)) continue;
    if (!isEligibleFreeModel(m, taskType)) continue;
    if (useStrictListedFilter && !listedSet!.has(m)) continue;
    seen.add(m);
    merged.push(m);
  }

  for (const raw of discovered) {
    const m = normalizeModelId(raw);
    if (!m || seen.has(m)) continue;
    if (!isEligibleFreeModel(m, taskType)) continue;
    seen.add(m);
    merged.push(m);
  }

  return getRankedModels(merged.length ? merged : seed, taskType);
}

/**
 * Model-aware GenerateContent config builder:
 * - Passes ThinkingLevel.LOW for gemini-4-hydrogen (prevents 45s+ ThinkingLevel.HIGH timeouts).
 * - Never sends temperature/topP/topK/candidateCount to gemini-4-* models.
 * - Automatically omits responseSchema/responseMimeType/systemInstruction/thinkingConfig for Gemma or incompatible models.
 */
export function buildGenerateContentConfig(
  rawModel: string,
  options: {
    systemInstruction?: string;
    responseMimeType?: string;
    responseSchema?: unknown;
    thinkingLevel?: ThinkingLevel;
    temperature?: number;
    maxOutputTokens?: number;
    allowSchema?: boolean;
    abortSignal?: AbortSignal;
  } = {},
): Record<string, unknown> {
  const model = normalizeModelId(rawModel);
  const config: Record<string, unknown> = {};
  const isGemini4 = isModelGemini4(model);

  if (options.systemInstruction && supportsSystemInstruction(model)) {
    config.systemInstruction = options.systemInstruction;
  }

  if (options.allowSchema !== false && supportsStructuredJsonSchema(model)) {
    if (options.responseMimeType) {
      config.responseMimeType = options.responseMimeType;
    }
    if (options.responseSchema) {
      config.responseSchema = options.responseSchema;
    }
  }

  if (supportsThinkingConfig(model)) {
    if (isGemini4) {
      // Gemini 4 defaults to HIGH thinking; use LOW by default for fast reliable responses (never MINIMAL)
      const level = options.thinkingLevel === ThinkingLevel.MINIMAL
        ? ThinkingLevel.LOW
        : (options.thinkingLevel ?? ThinkingLevel.LOW);
      config.thinkingConfig = { thinkingLevel: level };
    } else if (options.thinkingLevel && String(options.thinkingLevel) !== 'XHIGH') {
      config.thinkingConfig = { thinkingLevel: options.thinkingLevel };
    }
  }

  // Never pass deprecated sampling params to Gemini 4 series
  if (!isGemini4 && typeof options.temperature === 'number') {
    config.temperature = options.temperature;
  }

  if (typeof options.maxOutputTokens === 'number') {
    config.maxOutputTokens = options.maxOutputTokens;
  }

  if (options.abortSignal) {
    config.abortSignal = options.abortSignal;
  }

  return config;
}

function withTimeout<T>(promise: Promise<T>, ms: number, errMsg: string, controller?: AbortController): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (controller && !controller.signal.aborted) {
        controller.abort(new Error(errMsg));
      }
      reject(new Error(errMsg));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

export function extractHttpStatus(err: unknown): number | undefined {
  const message = err instanceof Error ? err.message : String(err);
  const explicitStatus = Number((err as any)?.status || (err as any)?.code || 0);
  if (explicitStatus >= 400 && explicitStatus <= 599) return explicitStatus;
  const match = message.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/)?.[1];
  return match ? Number(match) : undefined;
}

export function isAuthFailure(status?: number, message = ''): boolean {
  return (
    status === 401 ||
    status === 403 ||
    /API_KEY_INVALID|API key not valid|PERMISSION_DENIED/i.test(message)
  );
}

function applyCompatibilityLearnings(model: string, status: number | undefined, message: string): boolean {
  if (status !== 400 || isAuthFailure(status, message)) return false;
  let learned = false;
  if (/schema|responseSchema|responseMimeType|JSON mode/i.test(message)) {
    markModelSchemaUnsupported(model);
    learned = true;
  }
  if (/developer instruction|systemInstruction|system_instruction/i.test(message)) {
    markModelSystemInstructionUnsupported(model);
    learned = true;
  }
  if (/thinking|thinkingConfig|thinkingLevel|thinkingBudget/i.test(message)) {
    markModelThinkingUnsupported(model);
    learned = true;
  }
  return learned;
}

export function shouldEnableSpeculativeHedge(
  taskType: ModelTaskType,
  hedgeAfterMs?: number,
): number {
  if (hedgeAfterMs === 0) return 0;
  // Disable speculative hedging for 60s if a 429 rate-limit occurred recently to preserve quota
  if (lastRateLimit429At && Date.now() - lastRateLimit429At < 60_000) {
    return 0;
  }
  if (typeof hedgeAfterMs === 'number' && hedgeAfterMs > 0) return hedgeAfterMs;
  return taskType === 'transcribe' ? 18_000 : taskType === 'audio' ? 11_000 : 9_000;
}

export interface ModelFallbackOptions {
  models?: readonly string[] | string[];
  taskType?: ModelTaskType;
  timeoutPerModelMs?: number;
  maxTotalTimeMs?: number;
  hedgeAfterMs?: number;
  maxPasses?: number;
  discoverModels?: boolean;
}

/**
 * Executes task against ALL free models ordered fastest & healthiest first with:
 * 1. Dynamic live model catalog discovery + real latency/health/family ranking
 * 2. Dynamic re-selection on every failure so a 503 spike on one family jumps straight to a healthy family
 * 3. Self-healing 400 config stripping (schema / systemInstruction / thinking) with instant 1x retry
 * 4. Optional speculative hedged backup when primary stalls (auto-disabled under 429 rate limits)
 * 5. Adaptive per-model timeouts + total deadline guard + 24h permanent block on 404s
 */
export async function callWithModelFallback<T>(
  task: (model: string, signal: AbortSignal) => Promise<T>,
  modelsOrOptions: readonly string[] | string[] | ModelFallbackOptions = TRANSLATION_MODEL_PRIORITY,
  timeoutPerModelMsArg = 22_000,
): Promise<{ value: T; model: string }> {
  const opts: ModelFallbackOptions = Array.isArray(modelsOrOptions)
    ? { models: modelsOrOptions, timeoutPerModelMs: timeoutPerModelMsArg }
    : { ...(modelsOrOptions as ModelFallbackOptions) };

  const taskType: ModelTaskType = opts.taskType ?? 'text';
  const timeoutPerModelMs = opts.timeoutPerModelMs ?? timeoutPerModelMsArg ?? 22_000;
  const maxTotalTimeMs =
    opts.maxTotalTimeMs ??
    (taskType === 'transcribe' ? 85_000 : taskType === 'audio' ? 55_000 : 50_000);
  const maxPasses = Math.max(1, opts.maxPasses ?? 2);
  const startedAt = Date.now();

  const rawCandidates =
    opts.discoverModels === false && opts.models
      ? getRankedModels(opts.models, taskType)
      : await getAdaptiveModelCandidates(taskType, opts.models);

  const poolList = rawCandidates.length > 0
    ? rawCandidates
    : getRankedModels(opts.models ?? TRANSLATION_MODEL_PRIORITY, taskType);

  let lastError: unknown;

  for (let pass = 0; pass < maxPasses; pass++) {
    const attemptedThisPass = new Set<string>();
    const initialRanked = getRankedModels(poolList, taskType);
    const activeInitial = initialRanked.filter((m) => !isModelCooledDown(m));
    const maxAttemptsThisPass = pass === 0
      ? initialRanked.length
      : Math.min(8, initialRanked.length);
    const allowCooledInPass = pass > 0 || activeInitial.length === 0;

    const pickNextCandidate = (exclude?: Set<string>): string | undefined => {
      const rankedNow = getRankedModels(poolList, taskType);
      for (const m of rankedNow) {
        if (attemptedThisPass.has(m) || exclude?.has(m)) continue;
        if (!allowCooledInPass && isModelCooledDown(m)) continue;
        return m;
      }
      return undefined;
    };

    const runSingle = async (
      model: string,
      allowConfigRetry = true,
      externalController?: AbortController,
    ): Promise<{ value: T; model: string }> => {
      const started = Date.now();
      const remainingBudget = Math.max(4_000, maxTotalTimeMs - (Date.now() - startedAt));
      const perModelTimeout = Math.min(
        remainingBudget,
        getEffectiveModelTimeoutMs(model, timeoutPerModelMs, taskType),
      );
      const attemptController = externalController || new AbortController();

      try {
        const value = await withTimeout(
          task(model, attemptController.signal),
          perModelTimeout,
          `${model} timed out after ${Math.round(perModelTimeout / 1000)}s`,
          attemptController,
        );
        recordModelAttempt(model, { ok: true, latencyMs: Date.now() - started });
        return { value, model };
      } catch (err) {
        const latencyMs = Date.now() - started;
        const message = err instanceof Error ? err.message : String(err);
        const status = extractHttpStatus(err);

        if (isAuthFailure(status, message)) {
          recordModelAttempt(model, { ok: false, latencyMs, status, error: message });
          throw Object.assign(err instanceof Error ? err : new Error(message), { __authFatal: true });
        }

        // Self-healing: if 400 due to schema / systemInstruction / thinkingConfig, strip & retry ONCE immediately
        if (allowConfigRetry && applyCompatibilityLearnings(model, status, message)) {
          console.log(`[ModelRouter] ${model} rejected optional config (400). Stripping incompatible flags and retrying once...`);
          return runSingle(model, false);
        }

        recordModelAttempt(model, { ok: false, latencyMs, status, error: message });
        const cd = computeAdaptiveCooldownMs(model, status, message);
        markModelCooldown(model, cd.ms, cd.permanent);

        throw err;
      }
    };

    while (attemptedThisPass.size < maxAttemptsThisPass) {
      if (Date.now() - startedAt >= maxTotalTimeMs) {
        break;
      }

      const primaryModel = pickNextCandidate();
      if (!primaryModel) break;
      attemptedThisPass.add(primaryModel);

      const previewNext = pickNextCandidate();
      const hedgeMs =
        pass === 0 && previewNext && !isModelCooledDown(previewNext)
          ? shouldEnableSpeculativeHedge(taskType, opts.hedgeAfterMs)
          : 0;
      const primaryTimeout = getEffectiveModelTimeoutMs(primaryModel, timeoutPerModelMs, taskType);

      // Speculative hedged race if primary stalls past hedgeMs and a healthy backup exists
      if (hedgeMs > 0 && hedgeMs < Math.round(primaryTimeout * 0.85) && previewNext) {
        let hedgeTriggered = false;
        let hedgeModel = previewNext;
        let primaryFinished = false;

        try {
          const raceResult = await new Promise<{ value: T; model: string }>((resolve, reject) => {
            let settled = false;
            let failures = 0;
            let latestErr: unknown;
            let hedgeTimer: NodeJS.Timeout | undefined;
            const primaryController = new AbortController();
            const hedgeController = new AbortController();

            const onWin = (res: { value: T; model: string }) => {
              if (settled) return;
              settled = true;
              if (hedgeTimer) clearTimeout(hedgeTimer);
              if (res.model !== primaryModel && !primaryController.signal.aborted) {
                primaryController.abort(new Error('Superseded by faster hedged backup'));
              }
              if (res.model === primaryModel && hedgeTriggered && !hedgeController.signal.aborted) {
                hedgeController.abort(new Error('Primary model won race'));
              }
              resolve(res);
            };

            const onFail = (model: string, err: unknown) => {
              if (settled) return;
              if ((err as any)?.__authFatal) {
                settled = true;
                if (hedgeTimer) clearTimeout(hedgeTimer);
                reject(err);
                return;
              }
              latestErr = err;
              failures++;
              const status = extractHttpStatus(err);
              const msg = err instanceof Error ? err.message : String(err);

              if (!hedgeTriggered) {
                // Re-pick dynamically after recording failure so family penalties apply immediately!
                const dynamicBackup = pickNextCandidate() || hedgeModel;
                if (!dynamicBackup || attemptedThisPass.has(dynamicBackup)) {
                  settled = true;
                  if (hedgeTimer) clearTimeout(hedgeTimer);
                  console.log(
                    `[ModelRouter] ${model} failed (${status ? `status ${status}` : msg.slice(0, 100)}). Switching to next model: none`,
                  );
                  reject(Object.assign(new Error('pair_failed'), { latestErr }));
                  return;
                }
                console.log(
                  `[ModelRouter] ${model} failed (${status ? `status ${status}` : msg.slice(0, 100)}). Switching to next model: ${dynamicBackup}`,
                );
                if (hedgeTimer) clearTimeout(hedgeTimer);
                hedgeTriggered = true;
                hedgeModel = dynamicBackup;
                attemptedThisPass.add(hedgeModel);
                runSingle(hedgeModel, true, hedgeController).then(onWin, (e2) => onFail(hedgeModel, e2));
                return;
              }

              const nextAfter = pickNextCandidate() || 'none';
              console.log(
                `[ModelRouter] ${model} failed (${status ? `status ${status}` : msg.slice(0, 100)}). Switching to next model: ${nextAfter}`,
              );

              if (failures >= 2) {
                settled = true;
                if (hedgeTimer) clearTimeout(hedgeTimer);
                reject(Object.assign(new Error('pair_failed'), { latestErr }));
              }
            };

            hedgeTimer = setTimeout(() => {
              if (settled || primaryFinished) return;
              const dynamicBackup = pickNextCandidate() || hedgeModel;
              if (!dynamicBackup || attemptedThisPass.has(dynamicBackup)) return;
              hedgeTriggered = true;
              hedgeModel = dynamicBackup;
              attemptedThisPass.add(hedgeModel);
              console.log(
                `[ModelRouter] ${primaryModel} exceeded ${Math.round(hedgeMs / 1000)}s soft latency budget; launching parallel backup: ${hedgeModel}`,
              );
              runSingle(hedgeModel, true, hedgeController).then(onWin, (e2) => onFail(hedgeModel, e2));
            }, hedgeMs);

            runSingle(primaryModel, true, primaryController)
              .then((res) => {
                primaryFinished = true;
                onWin(res);
              })
              .catch((err) => {
                primaryFinished = true;
                onFail(primaryModel, err);
              });
          });

          return raceResult;
        } catch (pairErr: any) {
          if (pairErr?.__authFatal) throw pairErr;
          lastError = pairErr?.latestErr ?? pairErr;
          continue;
        }
      }

      // Standard fastest-first sequential execution with dynamic re-selection
      try {
        return await runSingle(primaryModel);
      } catch (err: any) {
        if (err?.__authFatal) throw err;
        lastError = err;
        const status = extractHttpStatus(err);
        const msg = err instanceof Error ? err.message : String(err);
        const nextLabel = pickNextCandidate() || 'none';
        console.log(
          `[ModelRouter] ${primaryModel} failed (${status ? `status ${status}` : msg.slice(0, 100)}). Switching to next model: ${nextLabel}`,
        );

        // Minimal breather only on 429 rate limits within same family; instant switch on 503/404/timeout
        if (status === 429 && nextLabel !== 'none' && getModelFamily(nextLabel) === getModelFamily(primaryModel)) {
          await new Promise((r) => setTimeout(r, jitterMs(250)));
        }
      }
    }

    if (Date.now() - startedAt >= maxTotalTimeMs) break;

    const lastMsg = lastError instanceof Error ? lastError.message : String(lastError);
    const isTransient = /\b(429|500|502|503|504)\b|timed out|high demand|UNAVAILABLE/i.test(lastMsg);
    if (!isTransient || pass >= maxPasses - 1) break;

    const pauseMs = Math.min(jitterMs(1_600), Math.max(0, maxTotalTimeMs - (Date.now() - startedAt) - 4_000));
    if (pauseMs <= 200) break;
    console.log(
      `[ModelRouter] Transient demand/rate limit encountered across ${attemptedThisPass.size} models. Pausing ${(pauseMs / 1000).toFixed(1)}s before retry pass...`,
    );
    await new Promise((r) => setTimeout(r, pauseMs));
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('No free Gemini model in the priority pool succeeded.');
}

export interface ModelPingResult {
  model: string;
  ok: boolean;
  latencyMs: number;
  status?: number;
  error?: string;
  testedAt: number;
}

export async function pingModel(rawModel: string, timeoutMs = 6_000): Promise<ModelPingResult> {
  const model = normalizeModelId(rawModel);
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    return {
      model,
      ok: false,
      latencyMs: 0,
      status: 401,
      error: 'Gemini API key not configured',
      testedAt: Date.now(),
    };
  }

  const started = Date.now();
  try {
    const ai = createGeminiClient(apiKey);

    await withTimeout(
      ai.models.generateContent({
        model,
        contents: 'Reply with OK.',
        config: buildGenerateContentConfig(model, {
          thinkingLevel: ThinkingLevel.LOW,
          temperature: 0,
        }) as any,
      }),
      timeoutMs,
      `${model} ping timed out after ${Math.round(timeoutMs / 1000)}s`,
    );

    const latencyMs = Date.now() - started;
    recordModelAttempt(model, { ok: true, latencyMs });
    return { model, ok: true, latencyMs, testedAt: Date.now() };
  } catch (err: any) {
    const latencyMs = Date.now() - started;
    const message = err instanceof Error ? err.message : String(err);
    const status = extractHttpStatus(err);

    recordModelAttempt(model, { ok: false, latencyMs, status, error: message });
    const cd = computeAdaptiveCooldownMs(model, status, message);
    markModelCooldown(model, cd.ms, cd.permanent);
    return { model, ok: false, latencyMs, status, error: message, testedAt: Date.now() };
  }
}

export function getModelStatus() {
  const discovered = discoveredModelsCache?.models || [];
  const allKnown = Array.from(
    new Set([
      ...TRANSLATION_MODEL_PRIORITY,
      ...AUDIO_MODEL_PRIORITY,
      ...TRANSCRIPTION_MODEL_PRIORITY,
      ...discovered,
    ]),
  ).filter((m) => isEligibleFreeModel(m, 'text') || m === 'gemini-3.5-transcribe');

  const rankedText = getRankedModels(allKnown, 'text');
  const rankedAudio = getRankedModels(allKnown, 'audio');
  const rankedTranscribe = getRankedModels(allKnown, 'transcribe');

  const rows = rankedText.map((model) => ({
    ...getEntry(model).metric,
    family: getModelFamily(model),
    estimatedBaseLatencyMs: estimateModelBaseLatencyMs(model, 'text'),
    cooldownUntil: metrics.get(model)?.cooldownUntil,
  }));

  const recommendedModel =
    rows.find((r) => !isModelCooledDown(r.model))?.model || rows[0]?.model || '';

  return {
    fastestModel: recommendedModel,
    recommendedModel,
    priorityList: rankedText,
    audioPriorityList: rankedAudio,
    transcriptionPriorityList: rankedTranscribe,
    discoveredModels: discovered,
    models: rows,
    activeModels: rows.filter((r) => !isModelCooledDown(r.model)),
    generatedAt: new Date().toISOString(),
  };
}
