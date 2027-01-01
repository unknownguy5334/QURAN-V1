import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deduplicateReciters,
  getSeedReciters,
  shouldExcludeReciter,
  type CleanReciter,
} from './reciters.js';
import {
  buildPassagePool,
  DEFAULT_COOLDOWN_SETTINGS,
  planDailyBatchSlots,
  type UsageHistoryItem,
} from './passage-picker.js';
import { loadQuranIndex } from './quran.js';
import {
  createTikTokAuthRequest,
  sealTikTokTokenBundle,
  unsealTikTokTokenBundle,
} from './tiktok.js';
import {
  assertAllowedAudioUrl,
  buildQuranComTimestampedSlicePlan,
  cancelDailyBatchJob,
  enforceFixedFontPhraseSplits,
  getBatchJob,
  getVisualPresetConfig,
  normalizeQuranComChapterWordTimings,
  startDailyBatchJob,
} from './daily-batch.js';
import { computeSegmentTextLayout } from './text-layout.js';

test('shouldExcludeReciter filters teaching, kids, taraweeh, non-Hafs, and translations', () => {
  assert.equal(shouldExcludeReciter('Al-Husary Muallim', 'Murattal', 1), true);
  assert.equal(shouldExcludeReciter('Al-Minshawi Children Repeat', 'Murattal', 1), true);
  assert.equal(shouldExcludeReciter('Mishari [Taraweeh]', '', 1), true);
  assert.equal(shouldExcludeReciter('AbdulBaset Warsh', '', 1), true);
  assert.equal(shouldExcludeReciter('Saad al-Ghamdi', '', 2), true); // Taraweeh archive section
  assert.equal(shouldExcludeReciter('Hafs Reciter', '', 3), true); // Non-Hafs Qira'at
  assert.equal(shouldExcludeReciter('English Translation', '', 4), true);
  assert.equal(shouldExcludeReciter('Yasser ad-Dussary', 'Murattal', 1), false);
  assert.equal(shouldExcludeReciter('Mohamed Siddiq al-Minshawi', 'Mujawwad', 1), false);
});

test('deduplicateReciters prefers quran-com-timestamped and preserves Murattal vs Mujawwad', () => {
  const candidates: CleanReciter[] = [
    {
      id: 'qa-10',
      name: 'AbdulBaset AbdulSamad',
      style: 'Murattal',
      source: 'quranicaudio',
      sourceId: 10,
      hasWordTimestamps: false,
      fullSurahOnly: true,
      relativePath: 'abdulbaset',
    },
    {
      id: 'qcom-ts-2',
      name: 'AbdulBaset AbdulSamad',
      style: 'Murattal',
      source: 'quran-com-timestamped',
      sourceId: 2,
      hasWordTimestamps: true,
      fullSurahOnly: false,
    },
    {
      id: 'qcom-ts-1',
      name: 'AbdulBaset AbdulSamad',
      style: 'Mujawwad',
      source: 'quran-com-timestamped',
      sourceId: 1,
      hasWordTimestamps: true,
      fullSurahOnly: false,
    },
  ];
  const deduped = deduplicateReciters(candidates);
  assert.equal(deduped.length, 2);
  const murattal = deduped.find((r) => r.style === 'Murattal');
  const mujawwad = deduped.find((r) => r.style === 'Mujawwad');
  assert.equal(murattal?.source, 'quran-com-timestamped');
  assert.equal(mujawwad?.source, 'quran-com-timestamped');
});

test('planDailyBatchSlots enforces 12 unique reciters and 12 unique passages with LRU fallback', async () => {
  const quranIndex = await loadQuranIndex();
  const passages = buildPassagePool(quranIndex);
  assert.ok(passages.length >= 12, 'Expected at least 12 curated passages');

  const reciters: CleanReciter[] = Array.from({ length: 16 }, (_, idx) => ({
    id: `qcom-ts-${idx + 1}`,
    name: `Reciter ${idx + 1}`,
    style: 'Murattal',
    source: 'quran-com-timestamped',
    sourceId: idx + 1,
    hasWordTimestamps: true,
    fullSurahOnly: false,
  }));

  const slots = planDailyBatchSlots({
    quranIndex,
    reciters,
    passages,
    videosPerAccount: 3,
  });

  assert.equal(slots.length, 12);
  assert.equal(new Set(slots.map((s) => s.reciter.id)).size, 12);
  assert.equal(new Set(slots.map((s) => s.passage.passageKey)).size, 12);

  // Force EVERY passage & reciter into cooldown to verify LRU fallback never deadlocks
  const now = Date.now();
  const history: UsageHistoryItem[] = passages.flatMap((p, idx) =>
    (['quranicdeen.1', 'quranicdeen.2', 'quranicdeen.3', 'quranicdeen.4'] as const).map((acct) => ({
      accountId: acct,
      sessionId: `session_${idx % 5}`,
      passageKey: p.passageKey,
      surah: p.surah,
      ayahStart: p.ayahStart,
      ayahEnd: p.ayahEnd,
      reciterId: reciters[idx % reciters.length].id,
      usedAt: now - (passages.length - idx) * 60_000,
    })),
  );

  const fallbackSlots = planDailyBatchSlots({
    quranIndex,
    reciters,
    passages,
    history,
    videosPerAccount: 3,
  });

  assert.equal(fallbackSlots.length, 12);
  assert.equal(new Set(fallbackSlots.map((s) => s.reciter.id)).size, 12);
  assert.equal(new Set(fallbackSlots.map((s) => s.passage.passageKey)).size, 12);
});

test('sealTikTokTokenBundle / unsealTikTokTokenBundle round-trip and reject tampering', () => {
  const orig = {
    accountId: 'quranicdeen.1' as const,
    accessToken: 'act_secret_sample_value',
    refreshToken: 'rft_secret_sample_value',
    openId: 'oid_12345',
    username: 'my_custom_handle',
    displayName: 'Quranic Deen One',
    expiresAt: Date.now() + 86_400_000,
    connectedAt: Date.now(),
  };
  const sealed = sealTikTokTokenBundle(orig);
  assert.ok(sealed.startsWith('v1.'));
  assert.equal(sealed.includes('act_secret_sample_value'), false);

  const unsealed = unsealTikTokTokenBundle(sealed);
  assert.deepEqual(unsealed, orig);

  // Tamper with ciphertext / tag
  const parts = sealed.split('.');
  const flipped = parts[3].slice(0, -2) + (parts[3].endsWith('AA') ? 'BB' : 'AA');
  assert.throws(() => unsealTikTokTokenBundle(`${parts[0]}.${parts[1]}.${parts[2]}.${flipped}`));
});

test('assertAllowedAudioUrl allows trusted Quran CDNs and blocks SSRF targets', () => {
  assert.doesNotThrow(() => assertAllowedAudioUrl('https://download.quranicaudio.com/quran/abdulbaset/001.mp3'));
  assert.doesNotThrow(() => assertAllowedAudioUrl('https://verses.quran.com/Alafasy/mp3/001001.mp3'));
  assert.throws(() => assertAllowedAudioUrl('http://127.0.0.1:3000/api/health'));
  assert.throws(() => assertAllowedAudioUrl('http://localhost/secret'));
  assert.throws(() => assertAllowedAudioUrl('http://169.254.169.254/latest/meta-data/'));
  assert.throws(() => assertAllowedAudioUrl('https://evil.example.com/audio.mp3'));
  assert.throws(() => assertAllowedAudioUrl('file:///etc/passwd'));
});

test('all 4 Daily Batch presets share identical pure-white benchmark styling with orientation-tuned sizes', () => {
  const expected: Record<
    'pure-black-9-16' | 'minimal-gold-9-16' | 'cool-silver-9-16' | 'classic-4-3',
    {
      backgroundMode: 'black' | 'black-16-9' | 'black-3-2' | 'black-4-3';
      arabicSizeScale: number;
      englishSizeScale: number;
      lineGapPx: number;
      verticalPositionPct: number;
      englishMaxWidthPct: number;
    }
  > = {
    'pure-black-9-16': {
      backgroundMode: 'black',
      arabicSizeScale: 1.24,
      englishSizeScale: 0.64,
      lineGapPx: 30,
      verticalPositionPct: 45,
      englishMaxWidthPct: 68,
    },
    'minimal-gold-9-16': {
      backgroundMode: 'black-16-9',
      arabicSizeScale: 1.00,
      englishSizeScale: 1.00,
      lineGapPx: 43,
      verticalPositionPct: 50,
      englishMaxWidthPct: 76,
    },
    'cool-silver-9-16': {
      backgroundMode: 'black-3-2',
      arabicSizeScale: 1.00,
      englishSizeScale: 1.00,
      lineGapPx: 43,
      verticalPositionPct: 50,
      englishMaxWidthPct: 80,
    },
    'classic-4-3': {
      backgroundMode: 'black-4-3',
      arabicSizeScale: 1.00,
      englishSizeScale: 1.00,
      lineGapPx: 43,
      verticalPositionPct: 50,
      englishMaxWidthPct: 86,
    },
  };
  for (const [id, spec] of Object.entries(expected) as Array<[keyof typeof expected, (typeof expected)[keyof typeof expected]]>) {
    const cfg = getVisualPresetConfig(id);
    assert.equal(cfg.backgroundMode, spec.backgroundMode);
    assert.equal(cfg.renderSettings.textColor, '#FFFFFF');
    assert.equal(cfg.renderSettings.englishColorMode, 'match');
    assert.equal(cfg.renderSettings.englishFontStyle, 'italic');
    assert.equal(cfg.renderSettings.textOpacity, 1.0);
    assert.equal(cfg.renderSettings.textShadowStrength, 0);
    assert.equal(cfg.renderSettings.textGlowStrength, 0);
    assert.equal(cfg.renderSettings.animationType, 'fade');
    assert.equal(cfg.renderSettings.exitAnimation, 'fade-only');
    assert.equal(cfg.renderSettings.transitionSeconds, 0.46);
    assert.equal(cfg.renderSettings.motionDistancePx, 0);
    assert.equal(cfg.renderSettings.arabicSizeScale, spec.arabicSizeScale);
    assert.equal(cfg.renderSettings.englishSizeScale, spec.englishSizeScale);
    assert.equal(cfg.renderSettings.lineGapPx, spec.lineGapPx);
    assert.equal(cfg.renderSettings.verticalPositionPct, spec.verticalPositionPct);
    assert.equal(cfg.renderSettings.englishMaxWidthPct, spec.englishMaxWidthPct);
  }
});

test('createTikTokAuthRequest sets disable_auto_auth=1 so multi-account connect always prompts', () => {
  const prevKey = process.env.TIKTOK_CLIENT_KEY;
  const prevSecret = process.env.TIKTOK_CLIENT_SECRET;
  process.env.TIKTOK_CLIENT_KEY = 'test_client_key';
  process.env.TIKTOK_CLIENT_SECRET = 'test_client_secret';
  try {
    const req = createTikTokAuthRequest('quranicdeen.2');
    const url = new URL(req.url);
    assert.equal(url.searchParams.get('disable_auto_auth'), '1');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  } finally {
    if (prevKey === undefined) delete process.env.TIKTOK_CLIENT_KEY;
    else process.env.TIKTOK_CLIENT_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.TIKTOK_CLIENT_SECRET;
    else process.env.TIKTOK_CLIENT_SECRET = prevSecret;
  }
});

test('locked font size stays identical across short and long verses on all 4 orientations and splits long phrases', () => {
  const dimsByPreset = {
    'pure-black-9-16': [1080, 1920],
    'minimal-gold-9-16': [1920, 1080],
    'cool-silver-9-16': [1440, 960],
    'classic-4-3': [1280, 960],
  } as const;
  const shortSeg = {
    id: 'short',
    surah: 112,
    ayah: 1,
    start: 0,
    end: 3,
    arabic: 'قُلْ هُوَ اللَّهُ أَحَدٌ',
    english: 'Say, “He is Allah—One.”',
    isAyahEnd: true,
    confidence: 0.99,
    source: 'transcript-alignment' as const,
  };
  const longSeg = {
    id: 'long',
    surah: 2,
    ayah: 255,
    start: 3,
    end: 18,
    arabic: 'ٱللَّهُ لَآ إِلَٰهَ إِلَّا هُوَ ٱلۡحَيُّ ٱلۡقَيُّومُۚ لَا تَأۡخُذُهُۥ سِنَةٞ وَلَا نَوۡمٞۚ لَّهُۥ مَا فِي ٱلسَّمَٰوَٰتِ وَمَا فِي ٱلۡأَرۡضِ',
    english: 'Allah! There is no god worthy of worship except Him, the Ever-Living, All-Sustaining. Neither drowsiness nor sleep overtakes Him. To Him belongs whatever is in the heavens and whatever is on the earth.',
    isAyahEnd: true,
    confidence: 0.99,
    source: 'transcript-alignment' as const,
  };

  for (const [presetId, [w, h]] of Object.entries(dimsByPreset) as Array<[keyof typeof dimsByPreset, readonly [number, number]]>) {
    const cfg = getVisualPresetConfig(presetId);
    const shortLayout = computeSegmentTextLayout({
      width: w,
      height: h,
      settings: { ...cfg.renderSettings, lockFontSize: true },
      segment: shortSeg,
    });
    const longLayout = computeSegmentTextLayout({
      width: w,
      height: h,
      settings: { ...cfg.renderSettings, lockFontSize: true },
      segment: longSeg,
    });
    assert.equal(longLayout.arSize, shortLayout.arSize, `${presetId}: Arabic font size must never shrink`);
    assert.equal(longLayout.enSize, shortLayout.enSize, `${presetId}: English font size must never shrink`);
    assert.ok(longLayout.arLineScaleX.every((sx) => sx === 1), `${presetId}: Arabic must not squish horizontally`);

    const split = enforceFixedFontPhraseSplits([longSeg], w, h, cfg.renderSettings);
    assert.ok(split.length >= 2, `${presetId}: expected long Ayat al-Kursi clause to split into 2+ subtitles`);
    assert.equal(split[split.length - 1].isAyahEnd, true);
    assert.ok(split.slice(0, -1).every((s) => s.isAyahEnd === false));
    assert.equal(split.map((s) => s.arabic).join(' ').replace(/\s+/g, ' ').trim(), longSeg.arabic.replace(/\s+/g, ' ').trim());
  }
});

test('duration settings allow 1-2 min preferred, 20-30s allowed, and 6 min hard max ceiling', () => {
  assert.equal(DEFAULT_COOLDOWN_SETTINGS.targetDurationMinSec, 60);
  assert.equal(DEFAULT_COOLDOWN_SETTINGS.targetDurationMaxSec, 120);
  assert.equal(DEFAULT_COOLDOWN_SETTINGS.hardMaxDurationSec, 360);
});

test('getSeedReciters excludes Muallim and segmentless IDs while keeping >= 12 non-full-surah verified reciters', () => {
  const seeds = getSeedReciters();
  const tsIds = new Set(seeds.filter((r) => r.source === 'quran-com-timestamped').map((r) => r.sourceId));
  assert.equal(tsIds.has(12), false, 'Husary Muallim (id 12) must not be in timestamped pool');
  assert.equal(tsIds.has(104), false, 'Segmentless chapter reciter 104 must not be marked timestamped');
  assert.equal(tsIds.has(159), false, 'Segmentless chapter reciter 159 must not be marked timestamped');
  assert.equal(tsIds.has(160), false, 'Segmentless chapter reciter 160 must not be marked timestamped');
  assert.equal(tsIds.has(161), true);
  assert.equal(tsIds.has(170), true);
  assert.ok(seeds.filter((r) => !r.fullSurahOnly).length >= 12);
});

test('buildQuranComTimestampedSlicePlan rejects missing word segments and strips leading Bismillah on Ayah 1', () => {
  assert.throws(() =>
    buildQuranComTimestampedSlicePlan({
      reciterName: 'CorruptReciter',
      surah: 55,
      ayahStart: 1,
      ayahEnd: 3,
      timestamps: [
        { verse_key: '55:1', timestamp_from: 0, timestamp_to: 7684, segments: [] },
        { verse_key: '55:2', timestamp_from: 7684, timestamp_to: 12000, segments: [] },
        { verse_key: '55:3', timestamp_from: 12000, timestamp_to: 18000, segments: [] },
      ],
    }),
  );

  // Surah 55:1 with leading Bismillah in 0..2860ms should anchor start to word 1 (2860ms)
  const plan55 = buildQuranComTimestampedSlicePlan({
    reciterName: 'AbdulBaset',
    surah: 55,
    ayahStart: 1,
    ayahEnd: 2,
    timestamps: [
      { verse_key: '55:1', timestamp_from: 0, timestamp_to: 6880, segments: [[1, 2860, 5660]] },
      { verse_key: '55:2', timestamp_from: 6880, timestamp_to: 12000, segments: [[1, 6950, 9200], [2, 9200, 11800]] },
    ],
  });
  assert.equal(plan55.firstStartMs, 2860);
  assert.equal(Number(plan55.sliceStartSec.toFixed(3)), 2.71);

  // Surah 1 Al-Fatihah Ayah 1 IS Bismillah, so start must stay anchored to timestamp_from
  const plan1 = buildQuranComTimestampedSlicePlan({
    reciterName: 'AbdulBaset',
    surah: 1,
    ayahStart: 1,
    ayahEnd: 2,
    timestamps: [
      { verse_key: '1:1', timestamp_from: 200, timestamp_to: 4500, segments: [[1, 1000, 2000], [2, 2000, 4400]] },
      { verse_key: '1:2', timestamp_from: 4500, timestamp_to: 9000, segments: [[1, 4600, 6200]] },
    ],
  });
  assert.equal(plan1.firstStartMs, 200);
});

test('normalizeQuranComChapterWordTimings keeps first clean monotonic occurrence when words repeat', () => {
  const timings = normalizeQuranComChapterWordTimings(
    [
      [1, 1000, 1500],
      [2, 1500, 2200],
      [1, 2500, 3100], // repeated word 1
      [2, 3100, 3800], // repeated word 2
      [3, 4000, 4000], // zero-duration artifact ignored
      [3, 4100, 5000],
    ],
    4,
    0.5,
    6.0,
    0.0,
  );
  assert.ok(timings);
  assert.deepEqual(timings.map((t) => t.versePos), [0, 1, 2]);
  assert.equal(timings[0].start, 1.0);
  assert.equal(timings[1].end, 2.2);
  assert.equal(timings[2].start, 4.1);
});

test('cancelDailyBatchJob returns null for unknown sessions and aborts running batch jobs cleanly', async () => {
  assert.equal(cancelDailyBatchJob('nonexistent_session_id'), null);

  const quranIndex = await loadQuranIndex();
  const passages = buildPassagePool(quranIndex);
  const reciters = getSeedReciters();
  const slots = planDailyBatchSlots({
    quranIndex,
    reciters,
    passages,
    videosPerAccount: 1,
  });

  const started = startDailyBatchJob({
    slots,
    quranIndex,
    autoPushToTikTok: false,
    sealedTokens: {},
  });
  assert.equal(started.status, 'running');
  assert.equal(started.items.length, 4);

  const cancelled = cancelDailyBatchJob(started.sessionId);
  assert.ok(cancelled);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.items.every((it) => it.status === 'cancelled'), true);
  assert.equal(getBatchJob(started.sessionId)?.status, 'cancelled');

  // Allow queued background microtask to settle cleanly on aborted signal
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getBatchJob(started.sessionId)?.status, 'cancelled');
});

