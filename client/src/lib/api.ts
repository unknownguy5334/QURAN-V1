import type { AyahSegment, Project, RenderSettings } from '../types';
import type { ClientTajweedRecognitionPayload } from './tajweedRecognition';

function isValidProject(value: unknown): value is Project {
  return Boolean(
    value &&
    typeof value === 'object' &&
    typeof (value as Project).id === 'string' &&
    typeof (value as Project).status === 'string',
  );
}

function normalizeProject(project: Project): Project {
  return {
    ...project,
    status: project.status || 'queued',
    stage: project.stage || 'Waiting to process',
    progress: Number.isFinite(project.progress) ? project.progress : 0,
    logs: Array.isArray(project.logs) ? project.logs : [],
  };
}

async function fetchWithRetry(input: RequestInfo | URL, init?: RequestInit, retries = 3): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(input, init);
      if ([429, 502, 503, 504].includes(response.status) && attempt < retries) {
        const delayMs = response.status === 429 ? 1500 * (attempt + 1) : 1200;
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      return response;
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
        continue;
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Could not reach the server. Please try again.');
}

const CHUNKED_UPLOAD_THRESHOLD_BYTES = 20 * 1024 * 1024;

function summarizeNonJsonBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^<!doctype html|^<html/i.test(trimmed)) {
    const titleMatch = trimmed.match(/<title>([^<]{1,100})<\/title>/i);
    if (titleMatch?.[1]) return `HTML response: ${titleMatch[1].trim()}`;
    return 'HTML error page returned by proxy or server';
  }
  return trimmed.slice(0, 140);
}

async function readJson<T>(response: Response): Promise<T> {
  if (response.status === 413) {
    throw new Error('The uploaded video exceeds the 32 MB single-request proxy limit. Chunked upload or a smaller clip is required.');
  }
  const raw = await response.text();
  let body: any = null;
  if (raw) {
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
  }
  if (!response.ok) {
    const detail = body?.error || body?.message || summarizeNonJsonBody(raw);
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      throw new Error(detail ? `Server temporarily unavailable (${response.status}: ${detail}).` : `Server temporarily unavailable (HTTP ${response.status}).`);
    }
    throw new Error(detail || `Request failed (HTTP ${response.status}).`);
  }
  if (body === null) {
    const snippet = summarizeNonJsonBody(raw);
    throw new Error(snippet
      ? `The server returned a non-JSON response (${snippet}). Please refresh and try again.`
      : 'The server returned an unexpected non-JSON response. Please refresh and try again.');
  }
  return body as T;
}

async function uploadFileInChunks(file: File): Promise<string> {
  const init = await readJson<{ uploadId: string; chunkSizeBytes: number }>(
    await fetchWithRetry('/api/uploads/init', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        size: file.size,
        contentType: file.type || 'application/octet-stream',
      }),
    }),
  );
  const chunkSize = Math.max(1024 * 1024, Math.min(8 * 1024 * 1024, init.chunkSizeBytes || 8 * 1024 * 1024));
  let offset = 0;
  while (offset < file.size) {
    const end = Math.min(file.size, offset + chunkSize);
    const slice = file.slice(offset, end);
    const buf = await slice.arrayBuffer();
    await readJson<{ ok: boolean; receivedBytes: number }>(
      await fetchWithRetry(
        `/api/uploads/${encodeURIComponent(init.uploadId)}/chunk?offset=${offset}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
        },
      ),
    );
    offset = end;
  }
  return init.uploadId;
}

export async function listProjects(): Promise<Project[]> {
  const data = await readJson<unknown>(await fetchWithRetry('/api/projects'));
  if (!Array.isArray(data)) return [];
  return data.filter(isValidProject).map(normalizeProject);
}

export async function getProject(id: string): Promise<Project> {
  const data = await readJson<unknown>(await fetchWithRetry(`/api/projects/${encodeURIComponent(id)}`));
  if (!isValidProject(data)) throw new Error('Invalid project data returned by the server.');
  return normalizeProject(data);
}

export async function createProject(
  file: File | null,
  url: string,
  backgroundMode: 'original' | 'black' | 'black-4-3',
  renderSettings?: RenderSettings,
): Promise<Project> {
  let response: Response;
  if (file && file.size > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
    const uploadId = await uploadFileInChunks(file);
    response = await fetchWithRetry('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId, backgroundMode, renderSettings }),
    });
  } else {
    const form = new FormData();
    if (file) form.append('video', file);
    if (url.trim()) form.append('url', url.trim());
    form.append('backgroundMode', backgroundMode);
    if (renderSettings) form.append('renderSettings', JSON.stringify(renderSettings));
    response = await fetchWithRetry('/api/projects', { method: 'POST', body: form });
  }
  const data = await readJson<unknown>(response);
  if (!isValidProject(data)) throw new Error('Could not create project: unexpected response from server.');
  return normalizeProject(data);
}

export async function prepareStudioSource(
  file: File | null,
  url: string,
  backgroundMode: 'original' | 'black' | 'black-4-3',
  renderSettings?: RenderSettings,
): Promise<{ reused: boolean; project: Project }> {
  let response: Response;
  if (file && file.size > CHUNKED_UPLOAD_THRESHOLD_BYTES) {
    const uploadId = await uploadFileInChunks(file);
    response = await fetchWithRetry('/api/studio/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId, backgroundMode, renderSettings }),
    });
  } else {
    const form = new FormData();
    if (file) form.append('video', file);
    if (url.trim()) form.append('url', url.trim());
    form.append('backgroundMode', backgroundMode);
    if (renderSettings) form.append('renderSettings', JSON.stringify(renderSettings));
    response = await fetchWithRetry('/api/studio/prepare', { method: 'POST', body: form });
  }
  const data = await readJson<{ reused: boolean; project: Project }>(response);
  if (!isValidProject(data?.project)) throw new Error('Could not load video into Studio.');
  return { reused: Boolean(data.reused), project: normalizeProject(data.project) };
}

export async function renderTestClip(
  id: string,
  payload: {
    backgroundMode: 'original' | 'black' | 'black-4-3';
    renderSettings: RenderSettings;
    clipStart: number;
    clipDuration?: number;
  },
): Promise<{
  previewUrl: string;
  clipStart: number;
  clipDuration: number;
  width: number;
  height: number;
  settings: RenderSettings;
}> {
  return readJson(
    await fetchWithRetry(
      `/api/projects/${encodeURIComponent(id)}/test-clip`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      0,
    ),
  );
}

export async function rerenderProject(
  id: string,
  payload: {
    backgroundMode: 'original' | 'black' | 'black-4-3';
    renderSettings: RenderSettings;
    realign?: boolean;
    segments?: AyahSegment[];
    preserveCaptions?: boolean;
  },
): Promise<Project> {
  const data = await readJson<unknown>(
    await fetchWithRetry(
      `/api/projects/${encodeURIComponent(id)}/rerender`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      0,
    ),
  );
  if (!isValidProject(data)) throw new Error('Invalid project data returned after re-render.');
  return normalizeProject(data);
}

export async function updateProjectCaptions(
  id: string,
  segments: AyahSegment[],
): Promise<Project> {
  const data = await readJson<unknown>(
    await fetchWithRetry(`/api/projects/${encodeURIComponent(id)}/captions`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ segments }),
    }),
  );
  if (!isValidProject(data)) throw new Error('Invalid project data returned after saving captions.');
  return normalizeProject(data);
}

export async function openYasinTemplate(
  mode: 'open' | 'copy' | 'reset' = 'open',
): Promise<Project> {
  const data = await readJson<unknown>(
    await fetchWithRetry('/api/templates/yasin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    }),
  );
  if (!isValidProject(data)) throw new Error('Invalid template project returned by the server.');
  return normalizeProject(data);
}

export async function cancelProject(id: string): Promise<Project> {
  const data = await readJson<unknown>(await fetchWithRetry(`/api/projects/${encodeURIComponent(id)}/cancel`, { method: 'POST' }));
  if (!isValidProject(data)) throw new Error('Invalid response when cancelling project.');
  return normalizeProject(data);
}

export async function deleteProject(id: string) {
  return readJson<{ ok: boolean }>(await fetchWithRetry(`/api/projects/${encodeURIComponent(id)}`, { method: 'DELETE' }));
}

export async function submitProjectRecognition(
  id: string,
  payload: ClientTajweedRecognitionPayload,
): Promise<Project> {
  const data = await readJson<unknown>(
    await fetchWithRetry(`/api/projects/${encodeURIComponent(id)}/recognize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  );
  if (!isValidProject(data)) throw new Error('Invalid response when submitting recitation recognition.');
  return normalizeProject(data);
}

export async function reportProjectRecognitionFailed(
  id: string,
  errorMessage: string,
): Promise<Project | null> {
  try {
    const data = await readJson<unknown>(
      await fetchWithRetry(`/api/projects/${encodeURIComponent(id)}/recognition-failed`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: errorMessage }),
      }, 1),
    );
    return isValidProject(data) ? normalizeProject(data) : null;
  } catch {
    return null;
  }
}

export async function retryProjectRecognition(id: string): Promise<Project> {
  const data = await readJson<unknown>(
    await fetchWithRetry(`/api/projects/${encodeURIComponent(id)}/retry-recognition`, {
      method: 'POST',
    }, 1),
  );
  if (!isValidProject(data)) throw new Error('Invalid response when retrying recitation analysis.');
  return normalizeProject(data);
}

export async function getHealth() {
  return readJson<{
    ok: boolean;
    geminiReady?: boolean;
    tajweedFormerReady?: boolean;
    mfaReady?: boolean;
    mfaModelLoaded?: boolean;
    mfaDictionaryReady?: boolean;
    nodePythonCommunicationReady?: boolean;
    dualModelPipelineReady?: boolean;
    productionReady?: boolean;
    mfa?: { ok: boolean; mode: string; modelLoaded: boolean; dictionaryEntries?: number; phoneCount?: number; mfaVersion?: string };
    geminiConfigured: boolean;
    quranAyahs: number;
  }>(await fetchWithRetry('/api/health'));
}

export interface QuranSurahMeta {
  surah: number;
  name: string;
  verseCount: number;
}

export interface QuranAyahText {
  surah: number;
  ayah: number;
  surahName: string;
  arabic: string;
  english: string;
}

export async function listQuranSurahs(): Promise<QuranSurahMeta[]> {
  return readJson<QuranSurahMeta[]>(await fetchWithRetry('/api/quran/surahs'));
}

export async function getQuranAyah(surah: number, ayah: number): Promise<QuranAyahText> {
  return readJson<QuranAyahText>(await fetchWithRetry(`/api/quran/ayah?surah=${encodeURIComponent(surah)}&ayah=${encodeURIComponent(ayah)}`));
}

export function getProjectDownloadFilename(project: Project): string {
  const base = (project.name || 'Quran-Video').replace(/[^\w.\- ]+/g, '_').replace(/\.mp4$/i, '') || 'Quran-Video';
  return `${base}.mp4`;
}

export function getProjectDownloadUrl(project: Project): string {
  if (!project.outputUrl) return '#';
  const separator = project.outputUrl.includes('?') ? '&' : '?';
  const filename = encodeURIComponent(getProjectDownloadFilename(project));
  return `${project.outputUrl}${separator}download=1&filename=${filename}`;
}

export async function fetchProjectMp4Blob(
  project: Project,
  onProgress?: (loadedBytes: number, totalBytes: number | null) => void,
): Promise<{ blob: Blob; filename: string }> {
  if (!project.outputUrl) {
    throw new Error('No rendered MP4 is available for this project yet.');
  }
  const filename = getProjectDownloadFilename(project);
  const separator = project.outputUrl.includes('?') ? '&' : '?';
  const url = `${project.outputUrl}${separator}download=1`;
  const CHUNK_SIZE = 4 * 1024 * 1024; // 4 MB chunks stay well under the 32 MB proxy limit

  const firstRes = await fetch(url, {
    credentials: 'include',
    cache: 'no-store',
    headers: { Range: `bytes=0-${CHUNK_SIZE - 1}` },
  });
  if (!firstRes.ok && firstRes.status !== 206) {
    throw new Error(`Download failed (HTTP ${firstRes.status}).`);
  }
  const firstType = (firstRes.headers.get('content-type') || '').toLowerCase();
  if (firstType.includes('text/html')) {
    throw new Error('Download returned a webpage instead of the MP4 file. Refresh the page and try again.');
  }

  const firstBuf = await firstRes.arrayBuffer();
  if (firstBuf.byteLength < 12) {
    throw new Error('Downloaded video header is empty or incomplete.');
  }
  const headerTag = String.fromCharCode(...new Uint8Array(firstBuf.slice(4, 8)));
  if (headerTag !== 'ftyp') {
    throw new Error('The downloaded file is not a valid MP4 video.');
  }

  const contentRange = firstRes.headers.get('content-range') || '';
  if (firstRes.status === 200) {
    const advertisedLength = Number(firstRes.headers.get('content-length') || 0);
    if (advertisedLength > 0 && firstBuf.byteLength !== advertisedLength) {
      throw new Error(`Incomplete MP4 response (${firstBuf.byteLength} of ${advertisedLength} bytes).`);
    }
    onProgress?.(firstBuf.byteLength, firstBuf.byteLength);
    return { blob: new Blob([firstBuf], { type: 'video/mp4' }), filename };
  }

  const rangeMatch = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!rangeMatch || Number(rangeMatch[1]) !== 0) {
    throw new Error('The server returned an invalid partial MP4 response (missing or invalid Content-Range).');
  }
  const firstRangeEnd = Number(rangeMatch[2]);
  const totalBytes = Number(rangeMatch[3]);
  if (
    !Number.isSafeInteger(firstRangeEnd)
    || !Number.isSafeInteger(totalBytes)
    || totalBytes <= 0
    || firstRangeEnd < 0
    || firstRangeEnd >= totalBytes
    || firstBuf.byteLength !== firstRangeEnd + 1
  ) {
    throw new Error('The first MP4 byte range is incomplete or inconsistent with Content-Range.');
  }

  onProgress?.(firstBuf.byteLength, totalBytes);
  const ranges: Array<{ index: number; start: number; end: number }> = [];
  let offset = firstBuf.byteLength;
  let index = 1;
  while (offset < totalBytes) {
    const end = Math.min(totalBytes - 1, offset + CHUNK_SIZE - 1);
    ranges.push({ index, start: offset, end });
    offset = end + 1;
    index += 1;
  }

  const parts: ArrayBuffer[] = new Array(ranges.length + 1);
  parts[0] = firstBuf;
  let loadedBytes = firstBuf.byteLength;
  let nextCursor = 0;
  const CONCURRENCY = 3;

  async function worker() {
    while (nextCursor < ranges.length) {
      const current = ranges[nextCursor++];
      const res = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        headers: { Range: `bytes=${current.start}-${current.end}` },
      });
      if (res.status !== 206) {
        throw new Error(`Chunk download failed: expected HTTP 206, received ${res.status}.`);
      }
      const rangeHeader = res.headers.get('content-range') || '';
      const rangeHeaderMatch = rangeHeader.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
      if (
        !rangeHeaderMatch
        || Number(rangeHeaderMatch[1]) !== current.start
        || Number(rangeHeaderMatch[2]) !== current.end
        || Number(rangeHeaderMatch[3]) !== totalBytes
      ) {
        throw new Error(`MP4 chunk ${current.index + 1} returned an invalid Content-Range header.`);
      }
      const chunkType = (res.headers.get('content-type') || '').toLowerCase();
      if (chunkType.includes('text/html')) {
        throw new Error('Download chunk returned HTML instead of video data. Refresh and try again.');
      }
      const buf = await res.arrayBuffer();
      const expectedLen = current.end - current.start + 1;
      if (buf.byteLength !== expectedLen) {
        throw new Error(`Incomplete video chunk (${buf.byteLength} vs ${expectedLen} bytes).`);
      }
      parts[current.index] = buf;
      loadedBytes += buf.byteLength;
      onProgress?.(loadedBytes, totalBytes);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, ranges.length) }, () => worker()),
  );

  const blob = new Blob(parts, { type: 'video/mp4' });
  if (blob.size !== totalBytes) {
    throw new Error(`Assembled MP4 size mismatch (${blob.size} vs ${totalBytes} bytes).`);
  }
  return { blob, filename };
}

