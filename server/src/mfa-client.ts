import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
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
const LOCAL_URL = `http://${LOCAL_HOST}:${LOCAL_PORT}`;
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
let shuttingDown = false;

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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${LOCAL_URL}/health`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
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
  } finally {
    clearTimeout(timer);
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
        const child = spawn(PYTHON_BIN, [WORKER_SCRIPT], {
          cwd: ROOT,
          env: {
            ...process.env,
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
          if (!shuttingDown) {
            console.warn(`[MFA Worker] exited (code=${code}, signal=${sig})`);
          }
          if (workerChild === child) workerChild = null;
        });
      }

      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const h = await fetchWorkerHealth(1500);
        if (h?.ok) return;
        if (!workerChild || workerChild.exitCode !== null) {
          throw new Error(lastWorkerError || 'Local MFA worker exited unexpectedly during startup.');
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error('Timed out waiting for local MFA Quran Hafs worker to load acoustic model.');
    })().finally(() => {
      startPromise = null;
    });
  }

  await startPromise;
  const finalHealth = await fetchWorkerHealth(2000);
  if (!finalHealth?.ok) {
    throw new Error(lastWorkerError || 'Local MFA Quran Hafs worker failed health verification.');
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
}): Promise<MfaAlignResponse> {
  const { wavPath, utterances, trimSilenceTail = true, signal } = options;
  if (!utterances.length) {
    return {
      ok: true,
      provider: 'mfa-quran-hafs',
      modelId: 'Quran-Lab/mfa-quran-hafs',
      wavDurationSec: 0,
      utterances: [],
    };
  }

  await ensureMfaReady();

  const resolvedWav = path.resolve(wavPath);
  const body = {
    audioPath: resolvedWav,
    utterances,
    trimSilenceTail,
  };

  const res = await fetch(`${LOCAL_URL}/align`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });

  const text = await res.text();
  let parsed: any = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  if (!res.ok || !parsed?.ok || !Array.isArray(parsed.utterances)) {
    throw new Error(parsed?.error || `MFA alignment HTTP ${res.status}: ${text.slice(0, 240)}`);
  }
  return parsed as MfaAlignResponse;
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
