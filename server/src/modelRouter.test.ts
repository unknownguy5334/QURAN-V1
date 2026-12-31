import test from 'node:test';
import assert from 'node:assert/strict';
import { ThinkingLevel } from '@google/genai';
import {
  _setDiscoveredModelsCacheForTest,
  buildGenerateContentConfig,
  callWithModelFallback,
  estimateModelBaseLatencyMs,
  getAdaptiveModelCandidates,
  getModelFamily,
  getModelStatus,
  getRankedModels,
  isEligibleFreeModel,
  markModelCooldown,
  markModelSchemaUnsupported,
  recordModelAttempt,
  resetModelRouterState,
  shouldEnableSpeculativeHedge,
  supportsStructuredJsonSchema,
  supportsSystemInstruction,
  supportsThinkingConfig,
} from './modelRouter.js';
import {
  DEFAULT_AUDIO_MODEL_PRIORITY,
  DEFAULT_TRANSCRIPTION_MODEL_PRIORITY,
  DEFAULT_TRANSLATION_MODEL_PRIORITY,
} from './config.js';
import {
  parseFfmpegSilenceIntervals,
} from './gemini.js';
import { assessLocalAyahCoverage } from './quran.js';

test('excludes deprecated and paid-only models and includes all expected free Gemini & Gemma models', () => {
  const forbidden = [
    'gemini-1.5-flash',
    'gemini-1.5-pro',
    'gemini-pro',
    'gemini-2.0-flash',
    'gemini-2.0-pro',
    'gemini-2.0-flash-thinking',
    'gemini-4-carbon',
    'gemini-4-neon',
    'gemini-4-argon',
    'gemini-3-pro-image',
    'gemini-nano-banana-2.1',
    'gemini-omni-1.2-flash',
    'lyria-3-clip-preview',
    'gemini-3.8-flash-tts',
    'gemini-3.8-live',
    'gemini-embedding-2',
    'gemini-decision-1',
  ];

  for (const m of forbidden) {
    assert.equal(isEligibleFreeModel(m, 'text'), false, `expected ${m} excluded for text`);
    assert.equal(isEligibleFreeModel(m, 'audio'), false, `expected ${m} excluded for audio`);
  }

  assert.ok(DEFAULT_TRANSLATION_MODEL_PRIORITY.length >= 18, 'expected full free text/Gemma model pool');
  assert.ok(DEFAULT_AUDIO_MODEL_PRIORITY.length >= 12, 'expected full free audio model pool');
  assert.ok(DEFAULT_TRANSCRIPTION_MODEL_PRIORITY.length >= 13, 'expected full free transcribe model pool');

  for (const m of DEFAULT_TRANSLATION_MODEL_PRIORITY) {
    assert.equal(isEligibleFreeModel(m, 'text'), true, `expected ${m} eligible for text`);
  }
  for (const m of DEFAULT_AUDIO_MODEL_PRIORITY) {
    assert.equal(isEligibleFreeModel(m, 'audio'), true, `expected ${m} eligible for audio`);
  }
  for (const m of DEFAULT_TRANSCRIPTION_MODEL_PRIORITY) {
    assert.equal(isEligibleFreeModel(m, 'transcribe'), true, `expected ${m} eligible for transcribe`);
  }

  // Gemma is text-only; gemini-3.5-transcribe is transcribe-only
  assert.equal(isEligibleFreeModel('gemma-3-27b-it', 'text'), true);
  assert.equal(isEligibleFreeModel('gemma-3-27b-it', 'audio'), false);
  assert.equal(isEligibleFreeModel('gemma-3n-e4b-it', 'text'), true);
  assert.equal(isEligibleFreeModel('gemma-3n-e4b-it', 'transcribe'), false);
  assert.equal(isEligibleFreeModel('gemini-3.5-transcribe', 'transcribe'), true);
  assert.equal(isEligibleFreeModel('gemini-3.5-transcribe', 'text'), false);
  assert.equal(isEligibleFreeModel('gemini-3.5-transcribe', 'audio'), false);
});

test('ranks free models fastest-to-slowest across Gemini & Gemma and adapts to live latency/cooldowns', () => {
  resetModelRouterState();

  const initial = getRankedModels([
    'gemma-3-27b-it',
    'gemma-3n-e4b-it',
    'gemini-2.5-flash',
    'gemini-4-hydrogen',
    'gemini-2.5-flash-lite',
    'gemini-3.1-flash-lite',
  ]);
  assert.deepEqual(initial, [
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-4-hydrogen',
    'gemini-2.5-flash',
    'gemma-3n-e4b-it',
    'gemma-3-27b-it',
  ]);

  assert.ok(estimateModelBaseLatencyMs('gemini-3.1-flash-lite') < estimateModelBaseLatencyMs('gemini-4-hydrogen'));
  assert.ok(estimateModelBaseLatencyMs('gemma-3n-e4b-it') < estimateModelBaseLatencyMs('gemma-3-27b-it'));

  // Simulate gemini-2.5-flash responding very fast (300ms) while gemini-3.1-flash-lite is slow (9000ms)
  recordModelAttempt('gemini-2.5-flash', { ok: true, latencyMs: 300 });
  recordModelAttempt('gemini-3.1-flash-lite', { ok: true, latencyMs: 9000 });

  const adapted = getRankedModels([
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash',
    'gemini-4-hydrogen',
  ]);
  assert.equal(adapted[0], 'gemini-2.5-flash');

  // Cooling down gemini-2.5-flash moves it behind healthy backups
  markModelCooldown('gemini-2.5-flash', 20_000);
  const afterCooldown = getRankedModels([
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash',
    'gemini-4-hydrogen',
  ]);
  assert.equal(afterCooldown[afterCooldown.length - 1], 'gemini-2.5-flash');
});

test('getAdaptiveModelCandidates never shrinks seeded pool when no key is set or catalog is partial', async () => {
  resetModelRouterState();
  _setDiscoveredModelsCacheForTest([]);
  const textNoCatalog = await getAdaptiveModelCandidates('text');
  assert.equal(textNoCatalog.length, DEFAULT_TRANSLATION_MODEL_PRIORITY.length);
  assert.equal(textNoCatalog[0], 'gemini-3.1-flash-lite');

  _setDiscoveredModelsCacheForTest(['gemini-3.1-flash-lite', 'gemini-4-hydrogen']);
  const textPartialCatalog = await getAdaptiveModelCandidates('text');
  assert.equal(textPartialCatalog.length, DEFAULT_TRANSLATION_MODEL_PRIORITY.length);

  assert.equal(isEligibleFreeModel('gemini-transcribe-1', 'transcribe'), true);
  assert.equal(isEligibleFreeModel('gemini-transcribe-1', 'text'), false);

  const status = getModelStatus();
  assert.ok(status.priorityList.length >= 18);
  assert.ok(status.audioPriorityList.length >= 12);
  assert.ok(status.transcriptionPriorityList.length >= 13);
});

test('buildGenerateContentConfig configures ThinkingLevel.LOW for Gemini 4 and strips unsupported params', () => {
  resetModelRouterState();

  const h4 = buildGenerateContentConfig('gemini-4-hydrogen', {
    systemInstruction: 'sys',
    responseMimeType: 'application/json',
    responseSchema: { type: 'OBJECT' },
    temperature: 0.6,
  });
  assert.deepEqual(h4.thinkingConfig, { thinkingLevel: ThinkingLevel.LOW });
  assert.equal(h4.temperature, undefined, 'must never pass temperature to gemini-4-hydrogen');
  assert.equal(h4.responseMimeType, 'application/json');

  const gemma = buildGenerateContentConfig('gemma-3-27b-it', {
    systemInstruction: 'sys',
    responseMimeType: 'application/json',
    responseSchema: { type: 'OBJECT' },
    temperature: 0.4,
  });
  assert.equal(gemma.systemInstruction, undefined);
  assert.equal(gemma.responseMimeType, undefined);
  assert.equal(gemma.responseSchema, undefined);
  assert.equal(gemma.thinkingConfig, undefined);
  assert.equal(gemma.temperature, 0.4);
  assert.equal(supportsStructuredJsonSchema('gemma-3-27b-it'), false);
  assert.equal(supportsSystemInstruction('gemma-3-27b-it'), false);
  assert.equal(supportsThinkingConfig('gemma-3-27b-it'), false);

  markModelSchemaUnsupported('gemini-2.5-flash');
  const noSchema = buildGenerateContentConfig('gemini-2.5-flash', {
    responseMimeType: 'application/json',
    responseSchema: { type: 'OBJECT' },
  });
  assert.equal(noSchema.responseSchema, undefined);
});

test('family-aware 503 failover jumps across healthy families before retrying same overloaded family', async () => {
  resetModelRouterState();
  const tried: string[] = [];

  assert.equal(getModelFamily('gemini-3.1-flash-lite'), 'gemini-3.1');
  assert.equal(getModelFamily('gemini-3.1-flash-lite-preview'), 'gemini-3.1');
  assert.equal(getModelFamily('gemini-2.5-flash-lite'), 'gemini-2.5-lite');

  const res = await callWithModelFallback(
    async (model) => {
      tried.push(model);
      if (model === 'gemini-3.1-flash-lite') {
        throw new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}');
      }
      return `ok:${model}`;
    },
    {
      // Base score of gemini-3.1-flash-lite-preview (600) is lower than gemini-2.5-flash-lite (680),
      // so without family penalty, preview would be tried second. With 750ms family penalty on gemini-3.1,
      // healthy gemini-2.5-flash-lite wins immediately!
      models: ['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-2.5-flash-lite'],
      discoverModels: false,
      hedgeAfterMs: 0,
      maxPasses: 1,
    },
  );

  assert.equal(res.model, 'gemini-2.5-flash-lite');
  assert.deepEqual(tried, ['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite']);
});

test('self-heals on 400 config incompatibility (systemInstruction/schema/thinking) and retries once cleanly', async () => {
  resetModelRouterState();
  let calls = 0;

  const res = await callWithModelFallback(
    async (model) => {
      calls++;
      const cfg = buildGenerateContentConfig(model, {
        systemInstruction: 'sys',
        responseMimeType: 'application/json',
        responseSchema: { type: 'OBJECT' },
        thinkingLevel: ThinkingLevel.LOW,
      });
      if (cfg.systemInstruction) {
        throw new Error('400 INVALID_ARGUMENT: Developer instruction is not enabled for this model');
      }
      return 'healed-ok';
    },
    {
      models: ['gemini-flash-lite-latest'],
      discoverModels: false,
      hedgeAfterMs: 0,
      maxPasses: 1,
    },
  );

  assert.equal(res.model, 'gemini-flash-lite-latest');
  assert.equal(res.value, 'healed-ok');
  assert.equal(calls, 2);
  assert.equal(supportsSystemInstruction('gemini-flash-lite-latest'), false);
});

test('callWithModelFallback fails over across 503/404 and skips 404 permanently', async () => {
  resetModelRouterState();
  const tried: string[] = [];

  const res = await callWithModelFallback(
    async (model) => {
      tried.push(model);
      if (model === 'gemini-3.1-flash-lite') {
        throw new Error('{"error":{"code":503,"status":"UNAVAILABLE"}}');
      }
      if (model === 'gemini-2.5-flash-lite') {
        throw new Error('{"error":{"code":404,"status":"NOT_FOUND"}}');
      }
      return `ok:${model}`;
    },
    {
      models: ['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-4-hydrogen'],
      discoverModels: false,
      hedgeAfterMs: 0,
      maxPasses: 1,
    },
  );

  assert.equal(res.model, 'gemini-4-hydrogen');
  assert.equal(res.value, 'ok:gemini-4-hydrogen');
  assert.deepEqual(tried, ['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-4-hydrogen']);

  // On next call, 404 model is excluded from candidate list
  const rankedAfter404 = getRankedModels(['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-4-hydrogen']);
  assert.equal(rankedAfter404.includes('gemini-2.5-flash-lite'), false);
});

test('callWithModelFallback fails fast on 401/403 auth errors and disables hedging on 429', async () => {
  resetModelRouterState();
  let calls = 0;

  await assert.rejects(
    () =>
      callWithModelFallback(
        async () => {
          calls++;
          throw new Error('API_KEY_INVALID (400)');
        },
        {
          models: ['gemini-3.1-flash-lite', 'gemini-4-hydrogen', 'gemini-2.5-flash'],
          discoverModels: false,
          hedgeAfterMs: 0,
          maxPasses: 2,
        },
      ),
    /API_KEY_INVALID/,
  );
  assert.equal(calls, 1, 'should abort immediately on invalid API key without trying remaining models');

  // Record 429 rate limit -> speculative hedging must auto-disable for quota safety
  recordModelAttempt('gemini-3.1-flash-lite', { ok: false, status: 429, error: '429 RESOURCE_EXHAUSTED' });
  assert.equal(shouldEnableSpeculativeHedge('text'), 0);
});

test('speculative hedge launches backup when primary stalls and returns faster backup', async () => {
  resetModelRouterState();
  const started: string[] = [];

  const res = await callWithModelFallback(
    async (model) => {
      started.push(model);
      if (model === 'gemini-3.1-flash-lite') {
        await new Promise((r) => setTimeout(r, 400));
        return 'slow-primary';
      }
      await new Promise((r) => setTimeout(r, 25));
      return 'fast-hedge';
    },
    {
      models: ['gemini-3.1-flash-lite', 'gemini-4-hydrogen'],
      discoverModels: false,
      hedgeAfterMs: 40,
      timeoutPerModelMs: 2_000,
      maxPasses: 1,
    },
  );

  assert.equal(res.model, 'gemini-4-hydrogen');
  assert.equal(res.value, 'fast-hedge');
  assert.deepEqual(started, ['gemini-3.1-flash-lite', 'gemini-4-hydrogen']);
});

test('respects maxTotalTimeMs deadline guard cleanly during repeated failures', async () => {
  resetModelRouterState();
  let calls = 0;

  await assert.rejects(
    () =>
      callWithModelFallback(
        async () => {
          calls++;
          await new Promise((r) => setTimeout(r, 60));
          throw new Error('503 UNAVAILABLE');
        },
        {
          models: ['gemini-3.1-flash-lite', 'gemini-2.5-flash-lite', 'gemini-4-hydrogen', 'gemini-2.5-flash', 'gemma-3-27b-it'],
          discoverModels: false,
          hedgeAfterMs: 0,
          maxTotalTimeMs: 140,
          maxPasses: 2,
        },
      ),
    /503 UNAVAILABLE/,
  );
  assert.ok(calls >= 2 && calls <= 3, `expected early deadline stop after 2-3 attempts, got ${calls}`);
});

test('parseFfmpegSilenceIntervals extracts detected speech spans without fabricating word timestamps', () => {
  const sampleStderr = [
    '[silencedetect @ 0x1] silence_start: 0.00',
    '[silencedetect @ 0x1] silence_end: 1.00 | silence_duration: 1.00',
    '[silencedetect @ 0x1] silence_start: 4.00',
    '[silencedetect @ 0x1] silence_end: 5.50 | silence_duration: 1.50',
  ].join('\n');
  const intervals = parseFfmpegSilenceIntervals(sampleStderr, 8.0);
  assert.deepEqual(intervals, [
    { start: 1.0, end: 4.0 },
    { start: 5.5, end: 8.0 },
  ]);
});

test('getAdaptiveModelCandidates filters out unlisted preview/404 seeds when live catalog is populated', async () => {
  resetModelRouterState();
  _setDiscoveredModelsCacheForTest([
    'gemini-3.1-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-4-hydrogen',
    'gemini-3.5-transcribe',
    'gemma-4-26b-a4b-it',
  ]);

  const audioCandidates = await getAdaptiveModelCandidates('audio');
  assert.equal(audioCandidates.includes('gemini-3.1-flash-lite'), true);
  assert.equal(audioCandidates.includes('gemini-3.5-flash-lite'), true);
  assert.equal(audioCandidates.includes('gemini-4-hydrogen'), true);
  assert.equal(audioCandidates.includes('gemini-2.5-flash-lite-preview-09-2025'), false);
  assert.equal(audioCandidates.includes('gemini-3-flash'), false);
  assert.equal(audioCandidates.includes('gemma-4-26b-a4b-it'), false, 'Gemma must stay excluded from audio');

  const textCandidates = await getAdaptiveModelCandidates('text');
  assert.equal(textCandidates.includes('gemma-4-26b-a4b-it'), true);
  assert.equal(textCandidates.includes('gemini-3.5-transcribe'), false);
  resetModelRouterState();
});

test('assessLocalAyahCoverage skips redundant AI pass when local matching covers active speech and targets uncovered gaps', () => {
  const ivs = [
    { start: 0.3, end: 8.0 },
    { start: 8.2, end: 15.0 },
  ];
  const words = [
    { index: 0, text: 'ق', start: 0.3, end: 1.5 },
    { index: 1, text: 'والقرآن', start: 2.0, end: 5.0 },
    { index: 2, text: 'المجيد', start: 5.1, end: 8.0 },
    { index: 3, text: 'بل', start: 8.2, end: 10.0 },
    { index: 4, text: 'عجبوا', start: 10.1, end: 14.9 },
  ];

  const complete = assessLocalAyahCoverage(
    [
      { id: '50:1', surah: 50, ayah: 1, start: 0.3, end: 8.0, arabic: 'قٓ', english: 'Qaf', confidence: 0.94, source: 'transcript-alignment' },
      { id: '50:2', surah: 50, ayah: 2, start: 8.2, end: 15.0, arabic: 'بَلْ عَجِبُوا', english: 'Yet they marvel', confidence: 0.96, source: 'transcript-alignment' },
    ],
    words,
    ivs,
  );
  assert.equal(complete.needsAiMatching, false);
  assert.ok(complete.speechCoverageRatio >= 0.98);

  const partial = assessLocalAyahCoverage(
    [
      { id: '50:1', surah: 50, ayah: 1, start: 0.3, end: 8.0, arabic: 'قٓ', english: 'Qaf', confidence: 0.94, source: 'transcript-alignment' },
    ],
    words,
    ivs,
  );
  assert.equal(partial.needsAiMatching, true);
  assert.equal(partial.needsFullAiFallback, true);
  assert.ok(partial.maxUncoveredSpeechSec >= 6.5);
});
