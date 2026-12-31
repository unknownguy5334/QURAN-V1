import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { PROJECT_DIR, ROOT } from './config.js';

export interface MfaWordInput {
  text: string;
  versePos: number;
}

export interface MfaUtteranceInput {
  id: string;
  startSec: number;
  endSec: number;
  words: MfaWordInput[];
}

export interface MfaAlignedPhone {
  phone: string;
  start: number;
  end: number;
  confidence: number;
}

export interface MfaAlignedWord {
  versePos: number;
  text: string;
  dictWord: string;
  start: number;
  end: number;
  duration: number;
  confidence: number;
  phones: MfaAlignedPhone[];
}

export interface MfaAlignedUtterance {
  id: string;
  startSec: number;
  endSec: number;
  beamUsed: string;
  likelihood: number;
  likelihoodPerFrame: number;
  elapsedMs: number;
  words: MfaAlignedWord[];
  silences: Array<{ start: number; end: number }>;
}

export interface MfaAlignResponse {
  ok: boolean;
  provider: 'mfa-quran-hafs';
  modelId: string;
  wavDurationSec: number;
  utterances: MfaAlignedUtterance[];
}

export interface MfaHealthStatus {
  ok: boolean;
  mode: 'local';
  modelLoaded: boolean;
  pythonBin: string;
  modelDir: string;
  modelId?: string;
  mfaVersion?: string;
  dictionaryEntries?: number;
  phoneCount?: number;
  error?: string;
}

const LOCAL_HOST = '127.0.0.1';
const LOCAL_PORT = 3001;
const PER_UTTERANCE_TIMEOUT_MS = 180_000;
const WORKER_SCRIPT = path.join(ROOT, 'workers', 'mfa', 'server.py');
const SYSTEM_PYTHON = '/opt/mfa-env/bin/python';
const SYSTEM_MODEL_DIR = '/opt/mfa-models/quran-hafs';
const WORKSPACE_PYTHON = path.join(ROOT, '.mfa', 'env', 'bin', 'python');
const WORKSPACE_MODEL_DIR = path.join(ROOT, '.mfa', 'models', 'quran-hafs');
const LEGACY_TOKEN_FILE = path.join(ROOT, '.mfa', 'worker-token');

const PYTHON_BIN = fsSync.existsSync(SYSTEM_PYTHON)
  ? SYSTEM_PYTHON
  : fsSync.existsSync(WORKSPACE_PYTHON)
    ? WORKSPACE_PYTHON
    : SYSTEM_PYTHON;

const hasModelInDir = (dir: string): boolean =>
  (fsSync.existsSync(path.join(dir, 'quran_hafs_acoustic.zip'))
    || fsSync.existsSync(path.join(dir, 'acoustic', 'final.mdl')))
  && fsSync.existsSync(path.join(dir, 'quran_hafs.dict'));

const MODEL_DIR = hasModelInDir(SYSTEM_MODEL_DIR)
  ? SYSTEM_MODEL_DIR
  : hasModelInDir(WORKSPACE_MODEL_DIR)
    ? WORKSPACE_MODEL_DIR
    : SYSTEM_MODEL_DIR;

// Clean up any legacy external-worker token file if left over from an earlier setup.
try {
  if (fsSync.existsSync(LEGACY_TOKEN_FILE)) {
    fsSync.unlinkSync(LEGACY_TOKEN_FILE);
  }
} catch {}

let workerChild: ChildProcess | null = null;
let startPromise: Promise<void> | null = null;
let lastWorkerError = '';
let lastWorkerExitInfo = '';
let shuttingDown = false;

function localHttpRequest(options: {
  method: 'GET' | 'POST';
  path: string;
  body?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body ? Buffer.from(options.body, 'utf8') : null;
    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const req = http.request(
      {
        hostname: LOCAL_HOST,
        port: LOCAL_PORT,
        path: options.path,
        method: options.method,
        agent: false,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': String(payload.length),
              Connection: 'close',
            }
          : { Connection: 'close' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            statusCode: res.statusCode || 500,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );

    const onAbort = () => {
      req.destroy(new Error('MFA alignment cancelled.'));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        fail(new Error('MFA alignment cancelled.'));
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    timeoutTimer = setTimeout(() => {
      req.destroy(new Error(`MFA HTTP ${options.method} ${options.path} timed out after ${options.timeoutMs}ms`));
    }, options.timeoutMs);

    req.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      const details = [
        code ? `code=${code}` : '',
        lastWorkerExitInfo ? `workerExit=(${lastWorkerExitInfo})` : '',
        lastWorkerError ? `lastStderr="${lastWorkerError.slice(-260)}"` : '',
      ].filter(Boolean).join(', ');
      fail(new Error(`${err.message}${details ? ` [${details}]` : ''}`));
    });

    if (payload) req.write(payload);
    req.end();
  });
}

function isLocalAvailableOnDisk(): boolean {
  return (
    fsSync.existsSync(PYTHON_BIN)
    && fsSync.existsSync(WORKER_SCRIPT)
    && hasModelInDir(MODEL_DIR)
  );
}

export function isMfaRuntimeAvailable(): boolean {
  return isLocalAvailableOnDisk();
}

async function fetchWorkerHealth(timeoutMs = 2500): Promise<MfaHealthStatus | null> {
  try {
    const res = await localHttpRequest({
      method: 'GET',
      path: '/health',
      timeoutMs,
    });
    if (res.statusCode < 200 || res.statusCode >= 300) return null;
    const body = JSON.parse(res.body) as Record<string, unknown>;
    return {
      ok: Boolean(body.ok && body.modelLoaded),
      mode: 'local',
      modelLoaded: Boolean(body.modelLoaded),
      pythonBin: PYTHON_BIN,
      modelDir: MODEL_DIR,
      modelId: typeof body.modelId === 'string' ? body.modelId : undefined,
      mfaVersion: typeof body.mfaVersion === 'string' ? body.mfaVersion : undefined,
      dictionaryEntries: typeof body.dictionaryEntries === 'number' ? body.dictionaryEntries : undefined,
      phoneCount: typeof body.phoneCount === 'number' ? body.phoneCount : undefined,
    };
  } catch {
    return null;
  }
}

export async function ensureMfaReady(timeoutMs = 45_000): Promise<MfaHealthStatus> {
  const existing = await fetchWorkerHealth(1_200);
  if (existing?.ok) return existing;

  if (!isLocalAvailableOnDisk()) {
    throw new Error(
      `Local MFA Quran Hafs runtime or model files missing (python=${PYTHON_BIN}, modelDir=${MODEL_DIR}).`,
    );
  }

  if (!startPromise) {
    startPromise = (async () => {
      if (!workerChild || workerChild.killed || workerChild.exitCode !== null) {
        lastWorkerError = '';
        lastWorkerExitInfo = '';
        const child = spawn(PYTHON_BIN, [WORKER_SCRIPT], {
          cwd: ROOT,
          env: {
            ...process.env,
            PYTHONUNBUFFERED: '1',
            OMP_NUM_THREADS: '1',
            OPENBLAS_NUM_THREADS: '1',
            MKL_NUM_THREADS: '1',
            NUMEXPR_NUM_THREADS: '1',
            VECLIB_MAXIMUM_THREADS: '1',
            KALDI_NUM_THREADS: '1',
            MFA_ALLOWED_AUDIO_DIR: path.resolve(PROJECT_DIR),
            MFA_EXTRA_ALLOWED_DIR: path.resolve(ROOT, 'data'),
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        workerChild = child;

        child.stdout?.on('data', (chunk: Buffer) => {
          const msg = chunk.toString('utf8').trim();
          if (msg) console.log(msg);
        });
        child.stderr?.on('data', (chunk: Buffer) => {
          const msg = chunk.toString('utf8').trim();
          if (msg) {
            lastWorkerError = msg;
            console.error('[MFA Worker]', msg);
          }
        });
        child.on('exit', (code, sig) => {
          const oomHint = sig === 'SIGKILL' ? ' - likely killed by container OOM (increase Cloud Run memory)' : '';
          lastWorkerExitInfo = `code=${code}, signal=${sig}${oomHint}`;
          if (!shuttingDown) {
            console.warn(`[MFA Worker] exited (${lastWorkerExitInfo})`);
          }
          if (workerChild === child) workerChild = null;
        });
      }

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const h = await fetchWorkerHealth(1500);
        if (h?.ok) return;
        if (!workerChild || workerChild.exitCode !== null) {
          throw new Error(
            lastWorkerError
              || (lastWorkerExitInfo ? `Local MFA worker exited during startup (${lastWorkerExitInfo}).` : 'Local MFA worker exited unexpectedly during startup.'),
          );
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error('Timed out waiting for local MFA Quran Hafs worker to load acoustic model.');
    })().finally(() => {
      startPromise = null;
    });
  }

  await startPromise;
  const finalHealth = await fetchWorkerHealth(3000);
  if (!finalHealth?.ok) {
    throw new Error(
      lastWorkerError
        || (lastWorkerExitInfo ? `Local MFA Quran Hafs worker failed health verification (${lastWorkerExitInfo}).` : 'Local MFA Quran Hafs worker failed health verification.'),
    );
  }
  return finalHealth;
}

export async function getMfaHealth(): Promise<MfaHealthStatus> {
  const live = await fetchWorkerHealth(1500);
  if (live?.ok) return live;

  if (!isLocalAvailableOnDisk()) {
    return {
      ok: false,
      mode: 'local',
      modelLoaded: false,
      pythonBin: PYTHON_BIN,
      modelDir: MODEL_DIR,
      error: `MFA runtime or model files missing on disk (python=${PYTHON_BIN}, modelDir=${MODEL_DIR}).`,
    };
  }

  try {
    return await ensureMfaReady(25_000);
  } catch (err) {
    return {
      ok: false,
      mode: 'local',
      modelLoaded: false,
      pythonBin: PYTHON_BIN,
      modelDir: MODEL_DIR,
      error: err instanceof Error ? err.message : 'Local MFA worker failed to start.',
    };
  }
}

export async function alignUtterancesWithMfa(options: {
  wavPath: string;
  utterances: MfaUtteranceInput[];
  trimSilenceTail?: boolean;
  signal?: AbortSignal;
  onProgress?: (info: { index: number; total: number; utterance: MfaAlignedUtterance }) => void;
}): Promise<MfaAlignResponse> {
  const { wavPath, utterances, trimSilenceTail = true, signal, onProgress } = options;
  if (!utterances.length) {
    return {
      ok: true,
      provider: 'mfa-quran-hafs',
      modelId: 'Quran-Lab/mfa-quran-hafs',
      wavDurationSec: 0,
      utterances: [],
    };
  }

  await ensureMfaReady(90_000);

  const resolvedWav = path.resolve(wavPath);
  const alignedUtterances: MfaAlignedUtterance[] = [];
  let wavDurationSec = 0;

  // Dispatch one utterance per HTTP call so Node never waits on a single monolithic batch
  // (avoids 300s headers timeouts and surfaces exact per-utterance progress & failures).
  for (let i = 0; i < utterances.length; i++) {
    const utt = utterances[i];
    const body = JSON.stringify({
      audioPath: resolvedWav,
      utterances: [utt],
      trimSilenceTail,
    });

    const spanSec = Math.max(0.1, utt.endSec - utt.startSec);
    const timeoutMs = Math.max(PER_UTTERANCE_TIMEOUT_MS, Math.round(spanSec * 4000));
    const res = await localHttpRequest({
      method: 'POST',
      path: '/align',
      body,
      timeoutMs,
      signal,
    });

    let parsed: any = null;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      parsed = null;
    }
    if (res.statusCode < 200 || res.statusCode >= 300 || !parsed?.ok || !Array.isArray(parsed.utterances) || !parsed.utterances.length) {
      throw new Error(
        `MFA alignment failed on utterance ${utt.id} (${utt.startSec.toFixed(2)}s-${utt.endSec.toFixed(2)}s, ${utt.words.length} words): `
        + (parsed?.error || `HTTP ${res.statusCode}: ${res.body.slice(0, 240)}`),
      );
    }
    if (typeof parsed.wavDurationSec === 'number') {
      wavDurationSec = parsed.wavDurationSec;
    }
    const aligned = parsed.utterances[0] as MfaAlignedUtterance;
    alignedUtterances.push(aligned);
    onProgress?.({ index: i, total: utterances.length, utterance: aligned });
  }

  return {
    ok: true,
    provider: 'mfa-quran-hafs',
    modelId: 'Quran-Lab/mfa-quran-hafs',
    wavDurationSec,
    utterances: alignedUtterances,
  };
}

export function shutdownMfaWorker(): void {
  shuttingDown = true;
  if (workerChild && workerChild.exitCode === null) {
    try {
      workerChild.kill('SIGTERM');
    } catch {}
    workerChild = null;
  }
}

process.once('exit', shutdownMfaWorker);
process.once('SIGINT', () => {
  shutdownMfaWorker();
  process.exit(0);
});
process.once('SIGTERM', () => {
  shutdownMfaWorker();
  process.exit(0);
});
