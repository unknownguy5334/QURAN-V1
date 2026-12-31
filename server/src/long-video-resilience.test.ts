import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireSource, extractTikTok, type DownloaderDeps } from './downloader.js';
import { mergeChunkedWordResults, planAudioChunks, transcribe } from './gemini.js';
import { partitionRenderTimelineChunks, type AnimatedOverlayTiming } from './quran-render.js';
import type { TimedWord } from './types.js';

const publicDnsLookup = async () => [{ address: '93.184.216.34' }];

function makeFakeMp4Bytes(size = 8192): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(size));
  // Standard MP4 ftyp box header at offset 4: "ftypisom"
  buf.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 0);
  return buf;
}

test('extractTikTok falls back seamlessly when TikWM aborts or returns HTML and succeeds via backup providers', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qvc-dl-fallback-'));
  const visited: string[] = [];

  try {
    const deps: DownloaderDeps = {
      dnsLookup: publicDnsLookup,
      minValidVideoBytes: 1024,
      fetchFn: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        visited.push(url);

        if (url.includes('tikwm.com')) {
          return new Response('<html>503 Service Unavailable</html>', {
            status: 503,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (url.includes('lovetik.com')) {
          throw new Error('ECONNRESET');
        }
        if (url.includes('savetik.co/api/ajaxSearch')) {
          return new Response(
            JSON.stringify({
              data: '<a href="https://cdn.savetik-backup.example/video/123.mp4">Download HD</a>',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url === 'https://cdn.savetik-backup.example/video/123.mp4') {
          return new Response(makeFakeMp4Bytes(4096), {
            status: 200,
            headers: { 'content-type': 'video/mp4' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    };

    const outPath = await extractTikTok('https://www.tiktok.com/@reciter/video/7400000000000000001', tmpDir, undefined, deps);
    const stat = await fs.stat(outPath);
    assert.ok(stat.size >= 4096);
    assert.ok(visited.some((u) => u.includes('tikwm.com')));
    assert.ok(visited.some((u) => u.includes('lovetik.com')));
    assert.ok(visited.some((u) => u.includes('savetik.co/api/ajaxSearch')));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('extractTikTok upgrades through to SSStik token scraping when earlier providers fail', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qvc-dl-ssstik-'));
  let seenToken = '';

  try {
    const deps: DownloaderDeps = {
      dnsLookup: publicDnsLookup,
      minValidVideoBytes: 1024,
      fetchFn: async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

        if (url === 'https://ssstik.io/en') {
          return new Response('<script>var s_tt = "tok_live_987";</script>', {
            status: 200,
            headers: { 'content-type': 'text/html', 'set-cookie': 'cf_clearance=abc; Path=/' },
          });
        }
        if (url === 'https://ssstik.io/abc?url=dl') {
          const bodyStr = String(init?.body || '');
          seenToken = new URLSearchParams(bodyStr).get('tt') || '';
          return new Response('<a href="https://tikcdn.ssstik.example/dl/quran.mp4">Without watermark</a>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (url === 'https://tikcdn.ssstik.example/dl/quran.mp4') {
          return new Response(makeFakeMp4Bytes(4096), {
            status: 200,
            headers: { 'content-type': 'video/mp4' },
          });
        }
        return new Response(JSON.stringify({}), { status: 404, headers: { 'content-type': 'application/json' } });
      },
    };

    const outPath = await extractTikTok('https://www.tiktok.com/@reciter/video/7400000000000000002', tmpDir, undefined, deps);
    assert.equal(seenToken, 'tok_live_987');
    assert.ok((await fs.stat(outPath)).size >= 4096);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloader allows slow multi-minute streams longer than connectTimeoutMs while aborting truly stalled streams', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qvc-dl-stream-'));

  try {
    // 1. Slow healthy stream: 4 chunks x 35ms = 140ms total > connectTimeoutMs (60ms),
    //    each chunk within idleTimeoutMs (120ms) -> MUST SUCCEED.
    const slowHealthyDeps: DownloaderDeps = {
      dnsLookup: publicDnsLookup,
      connectTimeoutMs: 60,
      idleTimeoutMs: 120,
      maxDownloadMs: 2_000,
      minValidVideoBytes: 1024,
      fetchFn: async () => {
        const chunk = makeFakeMp4Bytes(1024);
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (let i = 0; i < 4; i++) {
              await new Promise((r) => setTimeout(r, 35));
              controller.enqueue(chunk);
            }
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'video/mp4' },
        });
      },
    };

    const saved = await acquireSource('https://cdn.example.com/long-5min-recitation.mp4', tmpDir, undefined, slowHealthyDeps);
    assert.equal((await fs.stat(saved)).size, 4096);

    // 2. Truly stalled stream: hangs after chunk 1 for > idleTimeoutMs -> MUST ABORT & fallback cleanly
    const stalledDeps: DownloaderDeps = {
      dnsLookup: publicDnsLookup,
      connectTimeoutMs: 60,
      idleTimeoutMs: 80,
      maxDownloadMs: 2_000,
      minValidVideoBytes: 1024,
      fetchFn: async () => {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(makeFakeMp4Bytes(1024));
            await new Promise((r) => setTimeout(r, 300));
            try {
              controller.close();
            } catch {}
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'video/mp4' } });
      },
      runFn: async () => {
        const err = new Error('spawn yt-dlp ENOENT');
        throw err;
      },
    };

    await assert.rejects(
      () => acquireSource('https://cdn.example.com/stalled-video.mp4', tmpDir, undefined, stalledDeps),
      /All TikTok\/video extractors failed|yt-dlp is unavailable/i,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('downloader blocks SSRF redirects resolving to private IPs', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qvc-dl-ssrf-'));
  try {
    const deps: DownloaderDeps = {
      dnsLookup: async (host) => (host === 'internal.local' ? [{ address: '127.0.0.1' }] : [{ address: '93.184.216.34' }]),
      fetchFn: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://internal.local/secret.mp4' },
        }),
      runFn: async () => {
        throw new Error('spawn yt-dlp ENOENT');
      },
    };

    await assert.rejects(
      () => acquireSource('https://public.example.com/redirect.mp4', tmpDir, undefined, deps),
      /private or reserved|yt-dlp is unavailable/i,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('planAudioChunks + mergeChunkedWordResults + transcribe handle a 5-minute (300s) recitation cleanly', async () => {
  // Build 300s of natural 12s speech intervals separated by 0.8s silences
  const speechIntervals: Array<{ start: number; end: number }> = [];
  for (let t = 0; t < 296; t += 12) {
    speechIntervals.push({ start: t + 0.2, end: Math.min(299.8, t + 11.4) });
  }

  const plans = planAudioChunks(speechIntervals, 300, 35, 46);
  assert.ok(plans.length >= 7 && plans.length <= 12, `Expected 7-12 chunks for 300s, got ${plans.length}`);
  assert.equal(plans[0].start, 0);
  assert.equal(plans[plans.length - 1].end, 300);
  for (const p of plans) {
    assert.ok(p.end - p.start <= 46.01, `Chunk exceeded maxChunkSec: ${p.end - p.start}`);
    assert.ok(p.isSilenceCut, 'Should cut cleanly at silence midpoints when pauses exist');
  }

  // Test forced-cut overlap deduplication
  const forcedChunks = planAudioChunks([{ start: 0, end: 120 }], 120, 35, 46);
  assert.ok(forcedChunks.length >= 3);
  assert.equal(forcedChunks[1].isSilenceCut, false);
  const mergedForced = await mergeChunkedWordResults(
    [
      {
        plan: { start: 0, end: 35, isSilenceCut: true },
        text: 'الحمد لله رب العالمين',
        words: [
          { index: 0, text: 'الحمد', start: 0.2, end: 1.0 },
          { index: 1, text: 'لله', start: 1.1, end: 2.0 },
          { index: 2, text: 'العالمين', start: 34.4, end: 34.9 },
        ],
      },
      {
        plan: { start: 34.5, end: 70, isSilenceCut: false },
        text: 'العالمين الرحمن الرحيم',
        words: [
          { index: 0, text: 'العالمين', start: 0.0, end: 0.4 },
          { index: 1, text: 'الرحمن', start: 0.6, end: 1.4 },
          { index: 2, text: 'الرحيم', start: 1.5, end: 2.2 },
        ],
      },
    ],
    120,
  );
  assert.equal(
    mergedForced.words.filter((w) => w.text === 'العالمين').length,
    1,
    'Should deduplicate overlapping boundary token on forced non-silence cuts',
  );

  // End-to-end 300s transcribe() using injected chunk transcriber
  let chunkCallbackCount = 0;
  const res = await transcribe('/tmp/mock-300s.wav', 300, {
    speechIntervals,
    sliceAndTranscribeChunk: async (plan, idx) => {
      chunkCallbackCount++;
      const dur = plan.end - plan.start;
      const words: TimedWord[] = [
        { index: 0, text: 'قل', start: 0.4, end: Math.min(dur - 0.5, 1.5) },
        { index: 1, text: 'هو', start: Math.min(dur - 0.4, 1.8), end: Math.min(dur - 0.2, 2.8) },
        { index: 2, text: `آية_${idx}`, start: Math.min(dur - 0.15, 3.0), end: Math.min(dur - 0.05, 4.2) },
      ];
      return { words, text: words.map((w) => w.text).join(' ') };
    },
  });

  assert.equal(res.language, 'ar');
  assert.ok(chunkCallbackCount >= 7, `Expected >= 7 chunks for 300s, got ${chunkCallbackCount}`);
  assert.equal(res.words.length, chunkCallbackCount * 3);
  assert.ok(res.words[res.words.length - 1].start > 240, 'Final words must reach near end of 5-minute timeline');
  for (let i = 1; i < res.words.length; i++) {
    assert.ok(res.words[i].start >= res.words[i - 1].start, 'Merged timestamps must be monotonic');
    assert.ok(res.words[i].end <= 300, 'Merged timestamps must stay within duration');
  }
});

test('partitionRenderTimelineChunks splits 5-minute (90-segment) timelines into frame-accurate <=12-input chunks', () => {
  const duration = 300;
  const items: Array<{ timing: AnimatedOverlayTiming }> = [];
  for (let i = 0; i < 90; i++) {
    const start = i * 3.3;
    const end = Math.min(duration, start + 3.25);
    items.push({
      timing: {
        segment: {
          id: `seg-${i}`,
          surah: 2,
          ayah: i + 1,
          arabic: 'آية',
          english: 'Ayah',
          start,
          end,
          isAyahEnd: true,
          confidence: 1,
          source: 'transcript-alignment',
        },
        index: i,
        start,
        end,
        inStart: start,
        inEnd: Math.min(end, start + 0.25),
        outStart: Math.max(start + 0.25, end - 0.2),
        outEnd: end,
        transitionInType: 'switch',
        transitionOutType: 'switch',
      },
    });
  }

  for (const mode of ['fade-rise', 'blur-reveal', 'arabic-first'] as const) {
    const chunks = partitionRenderTimelineChunks(items, duration, mode, 12, 30);
    assert.ok(chunks.length >= 8, `Expected multiple chunks for 90 overlays in ${mode} mode`);
    assert.equal(chunks[0].startFrame, 0);
    assert.equal(chunks[chunks.length - 1].endFrame, Math.round(duration * 30));

    let totalFrames = 0;
    const costPerItem = mode === 'blur-reveal' || mode === 'arabic-first' ? 2 : 1;
    for (let c = 0; c < chunks.length; c++) {
      const chunk = chunks[c];
      assert.ok(chunk.frameCount > 0);
      assert.ok(
        chunk.items.length * costPerItem <= 12,
        `Chunk ${c} exceeded max 12 inputs (${chunk.items.length * costPerItem}) in ${mode}`,
      );
      totalFrames += chunk.frameCount;
      if (c > 0) {
        assert.equal(chunk.startFrame, chunks[c - 1].endFrame, 'Chunks must be contiguous with zero gaps');
      }
    }
    assert.equal(totalFrames, Math.round(duration * 30), 'Sum of chunk frames must match 5-minute 30fps total');
  }
});
