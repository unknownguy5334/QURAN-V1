import dns from 'node:dns/promises';
import net from 'node:net';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { ALLOW_GENERIC_URLS, MAX_URL_MB } from './config.js';
import { run, safeName } from './utils.js';

const MAX_URL_BYTES = MAX_URL_MB * 1024 * 1024;
const USER_AGENT = 'QuranVideoCreator/1.0';
const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_DOWNLOAD_MS = 600_000; // 10 minutes total ceiling for large/long videos

const ALLOWED_PLATFORM_HOSTS = [
  'youtube.com', 'youtu.be', 'www.youtube.com', 'm.youtube.com',
  'tiktok.com', 'www.tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com', 'douyin.com', 'www.douyin.com',
  'instagram.com', 'www.instagram.com', 'twitter.com', 'www.twitter.com', 'x.com', 'www.x.com',
  'reddit.com', 'www.reddit.com', 'v.redd.it',
];

export interface DownloaderDeps {
  fetchFn?: typeof fetch;
  dnsLookup?: (hostname: string) => Promise<Array<{ address: string }>>;
  runFn?: typeof run;
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
  maxDownloadMs?: number;
  minValidVideoBytes?: number;
}

export function extractUrl(input: string) {
  if (!input) return '';
  const match = input.match(/https?:\/\/[^\s"'<>\\]+/i);
  return match ? match[0].trim() : input.trim();
}

function hostnameAllowed(hostname: string) {
  const host = hostname.toLowerCase().replace(/^www\./, '');
  return ALLOWED_PLATFORM_HOSTS.some(
    (allowed) => host === allowed.replace(/^www\./, '') || host.endsWith(`.${allowed.replace(/^www\./, '')}`),
  );
}

function isPrivateIp(ip: string) {
  if (net.isIPv4(ip)) {
    const [a, b, c, d] = ip.split('.').map(Number);
    if ([a, b, c, d].some((n) => !Number.isInteger(n))) return true;
    return (
      a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0 && c === 0) || (a === 192 && b === 0 && c === 2) ||
      (a === 192 && b === 168) || (a === 198 && b >= 18 && b <= 19) ||
      (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113) ||
      a >= 224
    );
  }
  const normalized = ip.toLowerCase().split('%')[0];
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return isPrivateIp(mapped[1]);
  if (normalized === '::' || normalized === '::1') return true;
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(normalized)) return true;
  return false;
}

async function assertSafeExternalUrl(
  rawUrl: string,
  allowGeneric = ALLOW_GENERIC_URLS,
  dnsLookup: (hostname: string) => Promise<Array<{ address: string }>> = (h) => dns.lookup(h, { all: true }),
) {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL.');
  }
  if (parsed.protocol !== 'https:') throw new Error('Only HTTPS video URLs are allowed.');
  if (!allowGeneric && !hostnameAllowed(parsed.hostname)) {
    throw new Error(
      'This URL host is not in the approved video-import allowlist. Upload the file directly or enable ALLOW_GENERIC_URLS explicitly.',
    );
  }
  const addresses = await dnsLookup(parsed.hostname);
  if (!addresses.length || addresses.some((entry) => isPrivateIp(entry.address))) {
    throw new Error('Blocked URL: the destination resolves to a private or reserved network address.');
  }
  return parsed;
}

interface FetchSafeOptions {
  maxBytes?: number;
  maxRedirects?: number;
  connectTimeoutMs?: number;
  timeoutMs?: number;
  allowGeneric?: boolean;
  signal?: AbortSignal;
  deps?: DownloaderDeps;
}

/**
 * Fetches headers cleanly using a connection/header timeout ONLY (not bound to the whole body download).
 * Redirects preserve SSRF DNS validation on every hop.
 */
async function fetchSafe(url: string, init: RequestInit = {}, opts: FetchSafeOptions = {}) {
  const fetchFn = opts.deps?.fetchFn ?? fetch;
  const dnsLookup = opts.deps?.dnsLookup;
  const connectTimeoutMs = opts.connectTimeoutMs ?? opts.timeoutMs ?? opts.deps?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  let current = url;
  for (let redirects = 0; redirects <= (opts.maxRedirects ?? 6); redirects++) {
    if (opts.signal?.aborted) throw new Error('cancelled');
    await assertSafeExternalUrl(current, opts.allowGeneric, dnsLookup);

    const headerController = new AbortController();
    const headerTimer = setTimeout(
      () => headerController.abort(new Error(`Connection timed out after ${connectTimeoutMs}ms`)),
      connectTimeoutMs,
    );
    const onParentAbort = () => headerController.abort(new Error('cancelled'));
    if (opts.signal) opts.signal.addEventListener('abort', onParentAbort, { once: true });

    let response: Response;
    try {
      response = await fetchFn(current, {
        ...init,
        redirect: 'manual',
        signal: headerController.signal,
      });
    } finally {
      clearTimeout(headerTimer);
      if (opts.signal) opts.signal.removeEventListener('abort', onParentAbort);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw new Error('Remote server returned a redirect without a location.');
      current = new URL(location, current).toString();
      continue;
    }

    const length = Number(response.headers.get('content-length') || 0);
    if (length && length > (opts.maxBytes ?? MAX_URL_BYTES)) {
      throw new Error('Remote video exceeds the configured download size limit.');
    }
    return response;
  }
  throw new Error('Too many redirects while downloading video.');
}

async function readWithIdleTimeout<T>(
  promise: Promise<T>,
  idleTimeoutMs: number,
  deadlineAt: number,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) throw new Error('cancelled');
  const remainingTotal = deadlineAt - Date.now();
  if (remainingTotal <= 0) {
    throw new Error('Remote video download exceeded maximum allowed duration.');
  }
  const waitMs = Math.max(50, Math.min(idleTimeoutMs, remainingTotal));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => finish(() => reject(new Error('cancelled')));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(
      () => finish(() => reject(new Error(`Download stalled (no data received for ${Math.round(waitMs / 1000)}s)`))),
      waitMs,
    );
    promise.then(
      (val) => finish(() => resolve(val)),
      (err) => finish(() => reject(err)),
    );
  });
}

async function isValidDownloadedMedia(filePath: string, minBytes: number): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size < minBytes) return false;
    const fh = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(512, stat.size));
      await fh.read(buf, 0, buf.length, 0);
      const headText = buf.toString('utf8').trimStart().toLowerCase();
      if (
        headText.startsWith('<!doctype') ||
        headText.startsWith('<html') ||
        headText.startsWith('<?xml') ||
        headText.startsWith('<head') ||
        headText.startsWith('{"error') ||
        headText.startsWith('{"code"') ||
        headText.startsWith('{"status"')
      ) {
        return false;
      }
      return true;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

async function writeResponse(
  response: Response,
  target: string,
  opts: {
    maxBytes?: number;
    idleTimeoutMs?: number;
    maxDownloadMs?: number;
    minValidBytes?: number;
    signal?: AbortSignal;
  } = {},
) {
  if (!response.ok || !response.body) {
    throw new Error(`Remote download failed with HTTP ${response.status}.`);
  }
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  if (/^(?:text\/html|text\/plain|application\/json|application\/xml|text\/xml)\b/i.test(contentType)) {
    throw new Error(`Remote endpoint returned non-video content (${contentType}).`);
  }

  const maxBytes = opts.maxBytes ?? MAX_URL_BYTES;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const maxDownloadMs = opts.maxDownloadMs ?? DEFAULT_MAX_DOWNLOAD_MS;
  const minValidBytes = opts.minValidBytes ?? 10_000;
  const deadlineAt = Date.now() + maxDownloadMs;

  const writer = createWriteStream(target);
  const reader = response.body.getReader();
  let bytes = 0;

  try {
    while (true) {
      const { done, value } = await readWithIdleTimeout(reader.read(), idleTimeoutMs, deadlineAt, opts.signal);
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        throw new Error('Remote video exceeded the configured download size limit.');
      }
      if (!writer.write(Buffer.from(value))) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            writer.off('error', onError);
            resolve();
          };
          const onError = (err: Error) => {
            writer.off('drain', onDrain);
            reject(err);
          };
          writer.once('drain', onDrain);
          writer.once('error', onError);
        });
      }
    }
    writer.end();
    await new Promise<void>((resolve, reject) => {
      const onFinish = () => {
        writer.off('error', onError);
        resolve();
      };
      const onError = (err: Error) => {
        writer.off('finish', onFinish);
        reject(err);
      };
      writer.once('finish', onFinish);
      writer.once('error', onError);
    });
  } catch (error) {
    writer.destroy();
    await reader.cancel().catch(() => {});
    await fs.rm(target, { force: true }).catch(() => {});
    throw error;
  }

  const valid = await isValidDownloadedMedia(target, minValidBytes);
  if (!valid) {
    await fs.rm(target, { force: true }).catch(() => {});
    throw new Error('Downloaded file was empty, truncated, or returned an HTML/JSON error page.');
  }
  return bytes;
}

async function downloadVideoCandidates(
  candidates: Array<{ url: string; headers?: Record<string, string> }>,
  target: string,
  signal?: AbortSignal,
  deps?: DownloaderDeps,
): Promise<boolean> {
  const seen = new Set<string>();
  for (const item of candidates) {
    if (signal?.aborted) throw new Error('cancelled');
    if (!item.url || seen.has(item.url)) continue;
    seen.add(item.url);
    try {
      const videoResponse = await fetchSafe(
        item.url,
        {
          headers: {
            'User-Agent': BROWSER_USER_AGENT,
            Accept: '*/*',
            ...(item.headers || {}),
          },
        },
        {
          connectTimeoutMs: deps?.connectTimeoutMs ?? 22_000,
          allowGeneric: true,
          signal,
          deps,
        },
      );
      await writeResponse(videoResponse, target, {
        maxBytes: MAX_URL_BYTES,
        idleTimeoutMs: deps?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        maxDownloadMs: deps?.maxDownloadMs ?? DEFAULT_MAX_DOWNLOAD_MS,
        minValidBytes: deps?.minValidVideoBytes ?? 10_000,
        signal,
      });
      return true;
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === 'cancelled')) throw err;
      console.warn(
        `[Downloader] Candidate stream failed (${item.url.slice(0, 72)}):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  return false;
}

function normalizeCandidateUrls(rawUrls: Array<string | undefined | null>, baseUrl?: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawUrls) {
    if (!raw || typeof raw !== 'string') continue;
    const cleaned = raw
      .replace(/\\u002F/gi, '/')
      .replace(/\\u0026/gi, '&')
      .replace(/&amp;/gi, '&')
      .replace(/\\\//g, '/')
      .trim();
    if (!cleaned || /^javascript:|^#|\.(?:mp3|m4a|jpg|jpeg|png|webp|css|js)(?:\?|$)/i.test(cleaned)) continue;
    try {
      const abs = baseUrl ? new URL(cleaned, baseUrl).toString() : new URL(cleaned).toString();
      if (!abs.startsWith('https://')) continue;
      if (!seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    } catch {}
  }
  return out;
}

function extractTikTokVideoId(url: string): string | undefined {
  const m = url.match(/(?:\/video\/|\/v\/|item_id=)(\d{12,24})/i);
  return m?.[1];
}

function extractCookies(response: Response): string {
  const headerList: string[] =
    typeof (response.headers as any).getSetCookie === 'function'
      ? (response.headers as any).getSetCookie()
      : response.headers.get('set-cookie')
        ? [response.headers.get('set-cookie') as string]
        : [];
  return headerList
    .map((c) => c.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');
}

function extractHrefLinksFromHtml(html: string, baseUrl: string): string[] {
  const links: string[] = [];
  const patterns = [
    /href="([^"]+)"[^>]*class="[^"]*(?:without_watermark|download|tik|btn|pure-button)[^"]*"/gi,
    /class="[^"]*(?:without_watermark|download|tik|btn|pure-button)[^"]*"[^>]*href="([^"]+)"/gi,
    /href="([^"]+)"[^>]*download/gi,
    /href="(https?:\/\/[^"]*(?:tikwm|tikcdn|tiktokcdn|muscdn|snaptik|ssstik|savetik|lovetik|byteoversea|ibytedtos)[^"]*)"/gi,
    /href="([^"]*\.mp4[^"]*)"/gi,
  ];
  for (const re of patterns) {
    for (const m of html.matchAll(re)) {
      if (m[1]) links.push(m[1]);
    }
  }
  return normalizeCandidateUrls(links, baseUrl);
}

async function tryTikWmProvider(resolvedUrl: string, target: string, signal?: AbortSignal, deps?: DownloaderDeps): Promise<boolean> {
  const attempts: Array<{ url: string; init: RequestInit }> = [
    {
      url: `https://www.tikwm.com/api/?url=${encodeURIComponent(resolvedUrl)}&hd=1`,
      init: { headers: { 'User-Agent': BROWSER_USER_AGENT, Accept: 'application/json', Referer: 'https://www.tikwm.com/' } },
    },
    {
      url: `https://tikwm.com/api/?url=${encodeURIComponent(resolvedUrl)}&hd=1`,
      init: { headers: { 'User-Agent': BROWSER_USER_AGENT, Accept: 'application/json', Referer: 'https://tikwm.com/' } },
    },
    {
      url: 'https://www.tikwm.com/api/',
      init: {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Origin: 'https://www.tikwm.com',
          Referer: 'https://www.tikwm.com/',
        },
        body: new URLSearchParams({ url: resolvedUrl, hd: '1', web: '1' }).toString(),
      },
    },
  ];

  for (const attempt of attempts) {
    if (signal?.aborted) throw new Error('cancelled');
    try {
      const response = await fetchSafe(attempt.url, attempt.init, {
        connectTimeoutMs: 18_000,
        allowGeneric: true,
        signal,
        deps,
      });
      if (!response.ok) continue;
      const data = (await response.json()) as any;
      const rawCandidates = [data?.data?.hdplay, data?.data?.play, data?.data?.wmplay];
      const candidates = normalizeCandidateUrls(rawCandidates, 'https://www.tikwm.com').map((u) => ({
        url: u,
        headers: { Referer: 'https://www.tikwm.com/' },
      }));
      if (candidates.length && (await downloadVideoCandidates(candidates, target, signal, deps))) {
        return true;
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === 'cancelled')) throw err;
      console.warn('[Downloader] TikWM attempt failed:', err instanceof Error ? err.message : String(err));
    }
  }
  return false;
}

async function tryLovetikProvider(resolvedUrl: string, target: string, signal?: AbortSignal, deps?: DownloaderDeps): Promise<boolean> {
  try {
    const res = await fetchSafe(
      'https://lovetik.com/api/ajax/search',
      {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'application/json, text/plain, */*',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Origin: 'https://lovetik.com',
          Referer: 'https://lovetik.com/',
        },
        body: new URLSearchParams({ query: resolvedUrl }).toString(),
      },
      { connectTimeoutMs: 18_000, allowGeneric: true, signal, deps },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as any;
    const links: Array<{ a?: string; url?: string; t?: string }> = Array.isArray(data?.links) ? data.links : [];
    const prioritized = [...links].sort((a, b) => {
      const score = (x: { t?: string; a?: string }) =>
        /hd/i.test(String(x.t || '')) ? 0 : /no\s*watermark|mp4/i.test(String(x.t || '')) ? 1 : 2;
      return score(a) - score(b);
    });
    const urls = normalizeCandidateUrls(
      prioritized.map((l) => l.a || l.url),
      'https://lovetik.com',
    );
    if (!urls.length) return false;
    return await downloadVideoCandidates(
      urls.map((u) => ({ url: u, headers: { Referer: 'https://lovetik.com/' } })),
      target,
      signal,
      deps,
    );
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.message === 'cancelled')) throw err;
    console.warn('[Downloader] Lovetik attempt failed:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function tryAjaxSearchProvider(
  name: string,
  endpoint: string,
  origin: string,
  resolvedUrl: string,
  target: string,
  signal?: AbortSignal,
  deps?: DownloaderDeps,
): Promise<boolean> {
  try {
    const res = await fetchSafe(
      endpoint,
      {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'application/json, text/javascript, */*',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Origin: origin,
          Referer: `${origin}/`,
        },
        body: new URLSearchParams({ q: resolvedUrl, lang: 'en' }).toString(),
      },
      { connectTimeoutMs: 18_000, allowGeneric: true, signal, deps },
    );
    if (!res.ok) return false;
    const json = (await res.json()) as any;
    const html = typeof json?.data === 'string' ? json.data : JSON.stringify(json || '');
    const urls = extractHrefLinksFromHtml(html, origin);
    if (!urls.length) return false;
    return await downloadVideoCandidates(
      urls.map((u) => ({ url: u, headers: { Referer: `${origin}/` } })),
      target,
      signal,
      deps,
    );
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.message === 'cancelled')) throw err;
    console.warn(`[Downloader] ${name} attempt failed:`, err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function tryTikMateProvider(resolvedUrl: string, target: string, signal?: AbortSignal, deps?: DownloaderDeps): Promise<boolean> {
  try {
    const res = await fetchSafe(
      'https://api.tikmate.app/api/lookup',
      {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'application/json, */*',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Origin: 'https://tikmate.app',
          Referer: 'https://tikmate.app/',
        },
        body: new URLSearchParams({ url: resolvedUrl }).toString(),
      },
      { connectTimeoutMs: 18_000, allowGeneric: true, signal, deps },
    );
    if (!res.ok) return false;
    const data = (await res.json()) as any;
    if (!data?.token || !data?.id) return false;
    const candidates = normalizeCandidateUrls([
      `https://tikmate.app/download/${encodeURIComponent(String(data.token))}/${encodeURIComponent(String(data.id))}.mp4?hd=1`,
      `https://tikmate.app/download/${encodeURIComponent(String(data.token))}/${encodeURIComponent(String(data.id))}.mp4`,
    ]);
    return await downloadVideoCandidates(
      candidates.map((u) => ({ url: u, headers: { Referer: 'https://tikmate.app/' } })),
      target,
      signal,
      deps,
    );
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.message === 'cancelled')) throw err;
    console.warn('[Downloader] TikMate attempt failed:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function trySsstikProvider(resolvedUrl: string, target: string, signal?: AbortSignal, deps?: DownloaderDeps): Promise<boolean> {
  try {
    let ttToken = '0';
    let cookie = '';
    try {
      const home = await fetchSafe(
        'https://ssstik.io/en',
        { headers: { 'User-Agent': BROWSER_USER_AGENT, Accept: 'text/html,application/xhtml+xml' } },
        { connectTimeoutMs: 12_000, allowGeneric: true, signal, deps },
      );
      cookie = extractCookies(home);
      const homeHtml = await home.text();
      const ttMatch =
        homeHtml.match(/tt\s*:\s*['"]([^'"]+)['"]/i) ||
        homeHtml.match(/s_tt\s*=\s*['"]([^'"]+)['"]/i);
      if (ttMatch?.[1]) ttToken = ttMatch[1];
    } catch {}

    const form = new URLSearchParams({ id: resolvedUrl, locale: 'en', tt: ttToken });
    const response = await fetchSafe(
      'https://ssstik.io/abc?url=dl',
      {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Origin: 'https://ssstik.io',
          Referer: 'https://ssstik.io/en',
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: form.toString(),
      },
      { connectTimeoutMs: 18_000, allowGeneric: true, signal, deps },
    );
    const html = await response.text();
    const urls = extractHrefLinksFromHtml(html, 'https://ssstik.io');
    if (!urls.length) return false;
    return await downloadVideoCandidates(
      urls.map((u) => ({ url: u, headers: { Referer: 'https://ssstik.io/', ...(cookie ? { Cookie: cookie } : {}) } })),
      target,
      signal,
      deps,
    );
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.message === 'cancelled')) throw err;
    console.warn('[Downloader] SSStik attempt failed:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function tryMusicalDownProvider(resolvedUrl: string, target: string, signal?: AbortSignal, deps?: DownloaderDeps): Promise<boolean> {
  try {
    const home = await fetchSafe(
      'https://musicaldown.com/en',
      { headers: { 'User-Agent': BROWSER_USER_AGENT, Accept: 'text/html,application/xhtml+xml' } },
      { connectTimeoutMs: 15_000, allowGeneric: true, signal, deps },
    );
    const cookie = extractCookies(home);
    const homeHtml = await home.text();
    const params = new URLSearchParams();
    const inputNameMatch = homeHtml.match(/<input[^>]+name="([^"]+)"[^>]+id="link_url"/i) || homeHtml.match(/id="link_url"[^>]+name="([^"]+)"/i);
    params.set(inputNameMatch?.[1] || 'link_url', resolvedUrl);
    for (const m of homeHtml.matchAll(/<input[^>]+type="hidden"[^>]*>/gi)) {
      const name = m[0].match(/name="([^"]+)"/i)?.[1];
      const value = m[0].match(/value="([^"]*)"/i)?.[1] ?? '';
      if (name) params.set(name, value);
    }

    const res = await fetchSafe(
      'https://musicaldown.com/download',
      {
        method: 'POST',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          Origin: 'https://musicaldown.com',
          Referer: 'https://musicaldown.com/en',
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: params.toString(),
      },
      { connectTimeoutMs: 18_000, allowGeneric: true, signal, deps },
    );
    const html = await res.text();
    const urls = extractHrefLinksFromHtml(html, 'https://musicaldown.com');
    if (!urls.length) return false;
    return await downloadVideoCandidates(
      urls.map((u) => ({ url: u, headers: { Referer: 'https://musicaldown.com/', ...(cookie ? { Cookie: cookie } : {}) } })),
      target,
      signal,
      deps,
    );
  } catch (err) {
    if (signal?.aborted || (err instanceof Error && err.message === 'cancelled')) throw err;
    console.warn('[Downloader] MusicalDown attempt failed:', err instanceof Error ? err.message : String(err));
    return false;
  }
}

async function tryTikTokRehydrationProvider(resolvedUrl: string, target: string, signal?: AbortSignal, deps?: DownloaderDeps): Promise<boolean> {
  const videoId = extractTikTokVideoId(resolvedUrl);
  const pagesToCheck = [
    resolvedUrl,
    ...(videoId ? [`https://www.tiktok.com/embed/v2/${videoId}`] : []),
  ];

  for (const pageUrl of pagesToCheck) {
    if (signal?.aborted) throw new Error('cancelled');
    try {
      const pageRes = await fetchSafe(
        pageUrl,
        {
          headers: {
            'User-Agent': BROWSER_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.9',
          },
        },
        { connectTimeoutMs: 18_000, signal, deps },
      );
      const cookie = extractCookies(pageRes);
      const html = await pageRes.text();

      const rawMatches: string[] = [];
      for (const re of [
        /"playAddr"\s*:\s*"([^"]+)"/g,
        /"downloadAddr"\s*:\s*"([^"]+)"/g,
        /"PlayAddr"\s*:\s*\{[^}]*"UrlList"\s*:\s*\[\s*"([^"]+)"/g,
      ]) {
        for (const m of html.matchAll(re)) {
          if (m[1]) rawMatches.push(m[1]);
        }
      }
      const urls = normalizeCandidateUrls(rawMatches, 'https://www.tiktok.com');
      if (urls.length) {
        const ok = await downloadVideoCandidates(
          urls.map((u) => ({
            url: u,
            headers: {
              Referer: 'https://www.tiktok.com/',
              ...(cookie ? { Cookie: cookie } : {}),
            },
          })),
          target,
          signal,
          deps,
        );
        if (ok) return true;
      }
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === 'cancelled')) throw err;
      console.warn('[Downloader] TikTok page rehydration notice:', err instanceof Error ? err.message : String(err));
    }
  }
  return false;
}

export async function acquireSource(rawInput: string, outDir: string, signal?: AbortSignal, deps?: DownloaderDeps) {
  await fs.mkdir(outDir, { recursive: true });
  const url = extractUrl(rawInput);
  if (!url) throw new Error('Please provide a valid video URL.');
  if (signal?.aborted) throw new Error('cancelled');
  await assertSafeExternalUrl(url, ALLOW_GENERIC_URLS, deps?.dnsLookup);
  console.log(`[Downloader] Starting video extraction for: ${url}`);

  if (/tiktok\.com|douyin\.com/i.test(new URL(url).hostname)) {
    return extractTikTok(url, outDir, signal, deps);
  }

  const isDirect = /\.(mp4|mov|m4v|webm|mkv)(?:\?.*)?$/i.test(url);
  if (isDirect) {
    try {
      const ext = new URL(url).pathname.split('.').pop() || 'mp4';
      const target = path.join(outDir, `source.${safeName(ext)}`);
      const response = await fetchSafe(
        url,
        { headers: { 'User-Agent': USER_AGENT } },
        { connectTimeoutMs: deps?.connectTimeoutMs ?? 25_000, signal, deps },
      );
      await writeResponse(response, target, {
        maxBytes: MAX_URL_BYTES,
        idleTimeoutMs: deps?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        maxDownloadMs: deps?.maxDownloadMs ?? DEFAULT_MAX_DOWNLOAD_MS,
        minValidBytes: deps?.minValidVideoBytes ?? 10_000,
        signal,
      });
      return target;
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.message.includes('cancelled'))) throw error;
      console.warn('[Downloader] Direct download failed; trying yt-dlp:', error instanceof Error ? error.message : String(error));
    }
  }
  return extractWithYtDlp(url, outDir, signal, deps);
}

export async function extractTikTok(url: string, outDir: string, signal?: AbortSignal, deps?: DownloaderDeps) {
  await fs.mkdir(outDir, { recursive: true });
  const target = path.join(outDir, 'source.mp4');
  let resolvedUrl = url;
  if (signal?.aborted) throw new Error('cancelled');

  const shortHost = /vm\.tiktok\.com|vt\.tiktok\.com/i.test(new URL(url).hostname);
  if (shortHost) {
    try {
      const headRes = await fetchSafe(
        url,
        { headers: { 'User-Agent': BROWSER_USER_AGENT, Accept: 'text/html,application/xhtml+xml' } },
        { connectTimeoutMs: 15_000, signal, deps },
      );
      if (headRes.url) resolvedUrl = headRes.url;
    } catch (err) {
      if (signal?.aborted || (err instanceof Error && err.message === 'cancelled')) throw err;
      console.warn('[Downloader] Short URL resolution notice:', err instanceof Error ? err.message : String(err));
    }
  }

  const providers: Array<{ name: string; fn: () => Promise<boolean> }> = [
    { name: 'TikWM', fn: () => tryTikWmProvider(resolvedUrl, target, signal, deps) },
    { name: 'Lovetik', fn: () => tryLovetikProvider(resolvedUrl, target, signal, deps) },
    {
      name: 'SaveTik',
      fn: () => tryAjaxSearchProvider('SaveTik', 'https://savetik.co/api/ajaxSearch', 'https://savetik.co', resolvedUrl, target, signal, deps),
    },
    {
      name: 'TikVideo',
      fn: () => tryAjaxSearchProvider('TikVideo', 'https://tikvideo.app/api/ajaxSearch', 'https://tikvideo.app', resolvedUrl, target, signal, deps),
    },
    { name: 'TikMate', fn: () => tryTikMateProvider(resolvedUrl, target, signal, deps) },
    { name: 'SSStik', fn: () => trySsstikProvider(resolvedUrl, target, signal, deps) },
    { name: 'MusicalDown', fn: () => tryMusicalDownProvider(resolvedUrl, target, signal, deps) },
    { name: 'TikTokWeb', fn: () => tryTikTokRehydrationProvider(resolvedUrl, target, signal, deps) },
  ];

  for (const provider of providers) {
    if (signal?.aborted) throw new Error('cancelled');
    const ok = await provider.fn();
    if (ok) {
      console.log(`[Downloader] Extracted TikTok video via ${provider.name}.`);
      return target;
    }
  }

  return extractWithYtDlp(resolvedUrl, outDir, signal, deps);
}

async function extractWithYtDlp(url: string, outDir: string, signal?: AbortSignal, deps?: DownloaderDeps) {
  if (signal?.aborted) throw new Error('cancelled');
  await assertSafeExternalUrl(url, ALLOW_GENERIC_URLS, deps?.dnsLookup);
  const runFn = deps?.runFn ?? run;
  const output = path.join(outDir, 'source.%(ext)s');
  const args = [
    '--no-warnings',
    '--no-playlist',
    '--socket-timeout', '30',
    '--retries', '4',
    '--fragment-retries', '4',
    '--prefer-free-formats',
    '--merge-output-format', 'mp4',
    '--max-filesize', `${MAX_URL_MB}M`,
    '--user-agent', BROWSER_USER_AGENT,
    '-o', output,
    url,
  ];
  try {
    await runFn('yt-dlp', args, { timeoutMs: 360_000, signal });
  } catch (err) {
    if (signal?.aborted) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    if (/ENOENT|not found/i.test(msg)) {
      throw new Error(
        'All TikTok/video extractors failed for this URL (and yt-dlp is unavailable). Please retry or upload the MP4 file directly.',
      );
    }
    console.warn('[Downloader] yt-dlp first pass notice:', msg);
    const fallbackArgs = [
      '--no-warnings',
      '--no-playlist',
      '--socket-timeout', '30',
      '--retries', '4',
      '-f', 'bestvideo+bestaudio/best',
      '--merge-output-format', 'mp4',
      '-o', output,
      url,
    ];
    await runFn('yt-dlp', fallbackArgs, { timeoutMs: 360_000, signal });
  }

  const files = await fs.readdir(outDir);
  const candidate = files.find(
    (f) => !f.endsWith('.part') && !f.endsWith('.ytdl') && !f.startsWith('.') && /\.(mp4|mkv|webm|mov|m4v)$/i.test(f),
  );
  if (!candidate) throw new Error('Video extractor completed but no valid video file was produced.');
  const resultPath = path.join(outDir, candidate);
  const stat = await fs.stat(resultPath);
  if (stat.size < 5_000) throw new Error('Extracted video file is empty or corrupted.');

  const targetMp4 = path.join(outDir, 'source.mp4');
  if (resultPath !== targetMp4) {
    try {
      await runFn('ffmpeg', ['-y', '-i', resultPath, '-c', 'copy', targetMp4], { timeoutMs: 90_000 });
      if ((await fs.stat(targetMp4)).size > 5_000) {
        await fs.unlink(resultPath).catch(() => {});
        return targetMp4;
      }
    } catch {
      return resultPath;
    }
  }
  return targetMp4;
}
