import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import { PROJECT_DIR } from './config.js';

export const MANAGED_TIKTOK_ACCOUNTS = [
  'quranicdeen.1',
  'quranicdeen.2',
  'quranicdeen.3',
  'quranicdeen.4',
] as const;

export type ManagedTikTokAccountId = (typeof MANAGED_TIKTOK_ACCOUNTS)[number];

export const TIKTOK_STATE_COOKIE_NAME = 'tiktok_oauth_state_nonce';
export const TIKTOK_CALLBACK_PATH = '/api/tiktok/callback';
const TIKTOK_AUTH_URL = 'https://www.tiktok.com/v2/auth/authorize/';
const TIKTOK_TOKEN_URL = 'https://open.tiktokapis.com/v2/oauth/token/';
const TIKTOK_USER_INFO_URL = 'https://open.tiktokapis.com/v2/user/info/?fields=open_id,union_id,display_name,username';
const TIKTOK_INBOX_INIT_URL = 'https://open.tiktokapis.com/v2/post/publish/inbox/video/init/';
const TIKTOK_SCOPES = 'user.info.basic,video.upload';

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 500;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;
const SINGLE_CHUNK_MAX_BYTES = 64 * 1024 * 1024;
const MULTIPART_CHUNK_BYTES = 10 * 1024 * 1024;
const PROJECT_ID_RE = /^[a-f0-9]{20,40}$/i;

export interface TikTokTokenBundle {
  accountId: ManagedTikTokAccountId;
  accessToken: string;
  refreshToken: string;
  openId: string;
  username: string;
  displayName: string;
  expiresAt: number;
  connectedAt: number;
}

export interface TikTokAccountPublic {
  accountId: ManagedTikTokAccountId;
  username: string;
  displayName: string;
  connected: boolean;
  expiresAt: number;
  connectedAt: number;
  sealedToken: string;
}

interface PendingStateEntry {
  accountId: ManagedTikTokAccountId;
  nonceHash: string;
  codeVerifier: string;
  redirectUri: string;
  expiresAt: number;
}

const globalStore = globalThis as typeof globalThis & {
  __tiktokOAuthPendingStates?: Map<string, PendingStateEntry>;
  __tiktokEphemeralEncSecret?: Buffer;
};

const pendingStates = (globalStore.__tiktokOAuthPendingStates ??= new Map());

export function isManagedTikTokAccountId(value: string): value is ManagedTikTokAccountId {
  return (MANAGED_TIKTOK_ACCOUNTS as readonly string[]).includes(value);
}

export function getAppUrl(): string {
  const raw = (process.env.APP_URL || '').trim();
  if (raw && raw !== 'MY_APP_URL') {
    return raw.replace(/\/+$/, '');
  }
  return 'http://localhost:3000';
}

export function getTikTokRedirectUri(): string {
  const explicit = (process.env.TIKTOK_REDIRECT_URI || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  return `${getAppUrl()}${TIKTOK_CALLBACK_PATH}`;
}

export function isTikTokConfigured(): boolean {
  return Boolean(
    (process.env.TIKTOK_CLIENT_KEY || '').trim()
    && (process.env.TIKTOK_CLIENT_SECRET || '').trim(),
  );
}

export function getTikTokPublicConfig() {
  const appUrl = getAppUrl();
  const redirectUri = getTikTokRedirectUri();
  return {
    configured: isTikTokConfigured(),
    appUrl,
    redirectUri,
    scopes: TIKTOK_SCOPES.split(','),
    accounts: [...MANAGED_TIKTOK_ACCOUNTS],
  };
}

function getEncryptionKey(): Buffer {
  const raw = (process.env.TOKEN_ENCRYPTION_KEY || process.env.TIKTOK_CLIENT_SECRET || '').trim();
  if (raw) {
    return crypto.createHash('sha256').update(raw, 'utf8').digest();
  }
  if (!globalStore.__tiktokEphemeralEncSecret) {
    globalStore.__tiktokEphemeralEncSecret = crypto.randomBytes(32);
  }
  return globalStore.__tiktokEphemeralEncSecret;
}

export function sealTikTokTokenBundle(bundle: TikTokTokenBundle): string {
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(bundle), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${ciphertext.toString('base64url')}`;
}

export function unsealTikTokTokenBundle(sealedToken: string): TikTokTokenBundle {
  if (!sealedToken || typeof sealedToken !== 'string') {
    throw new Error('Missing sealed TikTok token.');
  }
  const parts = sealedToken.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid sealed TikTok token format.');
  }
  const key = getEncryptionKey();
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  const parsed = JSON.parse(plaintext) as Partial<TikTokTokenBundle>;
  if (
    !parsed.accountId
    || !isManagedTikTokAccountId(parsed.accountId)
    || typeof parsed.accessToken !== 'string'
    || typeof parsed.refreshToken !== 'string'
    || typeof parsed.expiresAt !== 'number'
  ) {
    throw new Error('Decrypted TikTok token bundle is incomplete.');
  }
  return {
    accountId: parsed.accountId,
    accessToken: parsed.accessToken,
    refreshToken: parsed.refreshToken,
    openId: String(parsed.openId || ''),
    username: String(parsed.username || parsed.accountId),
    displayName: String(parsed.displayName || parsed.username || parsed.accountId),
    expiresAt: parsed.expiresAt,
    connectedAt: typeof parsed.connectedAt === 'number' ? parsed.connectedAt : Date.now(),
  };
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Base64Url(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('base64url');
}

export function isHttpsRequest(req: Request): boolean {
  const protoHeader = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (protoHeader === 'https') return true;
  if (req.secure) return true;
  const host = String(req.headers.host || '').toLowerCase();
  if (host && !host.startsWith('localhost') && !host.startsWith('127.0.0.1') && !host.startsWith('[::1]')) {
    return true;
  }
  return getAppUrl().startsWith('https://');
}

export function buildTikTokStateCookieOptions(req: Request) {
  const secure = isHttpsRequest(req);
  return {
    httpOnly: true,
    secure,
    sameSite: (secure ? 'none' : 'lax') as 'none' | 'lax',
    path: TIKTOK_CALLBACK_PATH,
    maxAge: 600 * 1000,
  };
}

export function isAllowedMutationOrigin(req: Request): boolean {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (!origin) return false;
  try {
    const parsedOrigin = new URL(origin).origin;
    const allowed = new Set<string>();
    const appUrl = getAppUrl();
    if (appUrl) {
      try { allowed.add(new URL(appUrl).origin); } catch {}
    }
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    const host = forwardedHost || String(req.headers.host || '').trim();
    if (host) {
      const proto = isHttpsRequest(req) ? 'https' : 'http';
      allowed.add(`${proto}://${host}`);
      allowed.add(`https://${host}`);
      allowed.add(`http://${host}`);
    }
    return allowed.has(parsedOrigin);
  } catch {
    return false;
  }
}

export function createTikTokAuthRequest(accountId: ManagedTikTokAccountId): {
  url: string;
  nonce: string;
  redirectUri: string;
} {
  const clientKey = (process.env.TIKTOK_CLIENT_KEY || '').trim();
  if (!clientKey || !(process.env.TIKTOK_CLIENT_SECRET || '').trim()) {
    throw new Error('TikTok OAuth is not configured. Set TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET on the server.');
  }

  const now = Date.now();
  for (const [k, v] of pendingStates.entries()) {
    if (v.expiresAt <= now) pendingStates.delete(k);
  }
  while (pendingStates.size >= MAX_PENDING_STATES) {
    const oldest = pendingStates.keys().next().value;
    if (!oldest) break;
    pendingStates.delete(oldest);
  }

  const state = crypto.randomBytes(24).toString('base64url');
  const nonce = crypto.randomBytes(32).toString('hex');
  const codeVerifier = crypto.randomBytes(48).toString('base64url');
  const codeChallenge = sha256Base64Url(codeVerifier);
  const redirectUri = getTikTokRedirectUri();

  pendingStates.set(state, {
    accountId,
    nonceHash: sha256Hex(nonce),
    codeVerifier,
    redirectUri,
    expiresAt: now + STATE_TTL_MS,
  });

  const params = new URLSearchParams({
    client_key: clientKey,
    scope: TIKTOK_SCOPES,
    response_type: 'code',
    redirect_uri: redirectUri,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    disable_auto_auth: '1',
  });

  return {
    url: `${TIKTOK_AUTH_URL}?${params.toString()}`,
    nonce,
    redirectUri,
  };
}

export function consumeTikTokOAuthState(
  incomingState: string | undefined,
  cookieNonce: string | undefined,
): PendingStateEntry | null {
  if (!incomingState || !cookieNonce) return null;
  const entry = pendingStates.get(incomingState);
  if (!entry) return null;
  pendingStates.delete(incomingState);
  if (entry.expiresAt <= Date.now()) return null;

  const expected = Buffer.from(entry.nonceHash, 'utf8');
  const actual = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
    return null;
  }
  return entry;
}

const recentCallbackResults = new Map<string, { account: TikTokAccountPublic; expiresAt: number }>();

export function takeRecentConnectedAccount(accountId: ManagedTikTokAccountId): TikTokAccountPublic | null {
  const now = Date.now();
  for (const [k, v] of recentCallbackResults.entries()) {
    if (v.expiresAt <= now) recentCallbackResults.delete(k);
  }
  const hit = recentCallbackResults.get(accountId);
  if (!hit) return null;
  recentCallbackResults.delete(accountId);
  return hit.account;
}

export async function exchangeTikTokCode(
  code: string,
  entry: PendingStateEntry,
): Promise<TikTokAccountPublic> {
  const clientKey = (process.env.TIKTOK_CLIENT_KEY || '').trim();
  const clientSecret = (process.env.TIKTOK_CLIENT_SECRET || '').trim();
  if (!clientKey || !clientSecret) {
    throw new Error('TikTok OAuth credentials are not configured on the server.');
  }

  const tokenResp = await fetch(TIKTOK_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cache-Control': 'no-cache',
    },
    body: new URLSearchParams({
      client_key: clientKey,
      client_secret: clientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: entry.redirectUri,
      code_verifier: entry.codeVerifier,
    }),
  });

  const tokenJson = (await tokenResp.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    open_id?: string;
    error?: string;
    error_description?: string;
    data?: {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      open_id?: string;
    };
  };

  const payload = tokenJson.access_token ? tokenJson : (tokenJson.data || {});
  if (!tokenResp.ok || !payload.access_token) {
    throw new Error(tokenJson.error_description || tokenJson.error || `TikTok token exchange failed (${tokenResp.status}).`);
  }

  const accessToken = payload.access_token;
  const refreshToken = payload.refresh_token || '';
  const openId = payload.open_id || '';
  const expiresInSec = Number.isFinite(Number(payload.expires_in)) ? Number(payload.expires_in) : 86400;
  const now = Date.now();

  // Explicit string types (not narrowed to ManagedTikTokAccountId union)
  let username: string = entry.accountId;
  let displayName: string = entry.accountId;

  try {
    const userResp = await fetch(TIKTOK_USER_INFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (userResp.ok) {
      const userJson = (await userResp.json().catch(() => ({}))) as {
        data?: { user?: { username?: string; display_name?: string; open_id?: string } };
      };
      const user = userJson.data?.user;
      if (user?.username && user.username.trim()) username = user.username.trim();
      if (user?.display_name && user.display_name.trim()) displayName = user.display_name.trim();
    }
  } catch {
    // Keep managed handle defaults when user profile fetch fails transiently
  }

  const bundle: TikTokTokenBundle = {
    accountId: entry.accountId,
    accessToken,
    refreshToken,
    openId,
    username,
    displayName,
    expiresAt: now + expiresInSec * 1000,
    connectedAt: now,
  };
  const sealedToken = sealTikTokTokenBundle(bundle);
  const publicAccount: TikTokAccountPublic = {
    accountId: entry.accountId,
    username,
    displayName,
    connected: true,
    expiresAt: bundle.expiresAt,
    connectedAt: bundle.connectedAt,
    sealedToken,
  };

  recentCallbackResults.set(entry.accountId, {
    account: publicAccount,
    expiresAt: now + 5 * 60 * 1000,
  });

  return publicAccount;
}

export async function ensureFreshTikTokToken(sealedToken: string): Promise<{
  bundle: TikTokTokenBundle;
  sealedToken: string;
  rotated: boolean;
}> {
  const bundle = unsealTikTokTokenBundle(sealedToken);
  if (bundle.expiresAt - Date.now() > REFRESH_MARGIN_MS) {
    return { bundle, sealedToken, rotated: false };
  }
  if (!bundle.refreshToken) {
    throw new Error(`TikTok access token for ${bundle.accountId} expired. Please reconnect the account.`);
  }
  const clientKey = (process.env.TIKTOK_CLIENT_KEY || '').trim();
  const clientSecret = (process.env.TIKTOK_CLIENT_SECRET || '').trim();
  if (!clientKey || !clientSecret) {
    throw new Error('TikTok OAuth credentials are not configured on the server.');
  }

  const resp = await fetch(TIKTOK_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cache-Control': 'no-cache',
    },
    body: new URLSearchParams({
      client_key: clientKey,
      client_secret: clientSecret,
      grant_type: 'refresh_token',
      refresh_token: bundle.refreshToken,
    }),
  });

  const json = (await resp.json().catch(() => ({}))) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    open_id?: string;
    error?: string;
    error_description?: string;
    data?: {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      open_id?: string;
    };
  };
  const payload = json.access_token ? json : (json.data || {});
  if (!resp.ok || !payload.access_token) {
    throw new Error(json.error_description || json.error || `TikTok token refresh failed (${resp.status}).`);
  }

  const expiresInSec = Number.isFinite(Number(payload.expires_in)) ? Number(payload.expires_in) : 86400;
  const updated: TikTokTokenBundle = {
    ...bundle,
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token || bundle.refreshToken,
    openId: payload.open_id || bundle.openId,
    expiresAt: Date.now() + expiresInSec * 1000,
  };
  const rotatedSealedToken = sealTikTokTokenBundle(updated);
  return { bundle: updated, sealedToken: rotatedSealedToken, rotated: true };
}

export function resolveSafeProjectMp4Path(projectId: string): string {
  if (!PROJECT_ID_RE.test(projectId)) {
    throw new Error('Invalid projectId.');
  }
  const baseDir = path.resolve(PROJECT_DIR);
  const candidate = path.resolve(baseDir, projectId, 'Quran-Video.mp4');
  if (!candidate.startsWith(baseDir + path.sep)) {
    throw new Error('Invalid project file path.');
  }
  if (!fsSync.existsSync(candidate)) {
    throw new Error('Rendered Quran-Video.mp4 not found for this project.');
  }
  return candidate;
}

export async function uploadVideoToTikTokInbox(args: {
  accountId: ManagedTikTokAccountId;
  sealedToken: string;
  mp4Path: string;
}): Promise<{
  publishId: string;
  accountId: ManagedTikTokAccountId;
  rotatedSealedToken?: string;
  bytesUploaded: number;
  chunks: number;
}> {
  const { bundle, sealedToken, rotated } = await ensureFreshTikTokToken(args.sealedToken);
  if (bundle.accountId !== args.accountId) {
    throw new Error('TikTok token does not belong to the requested account.');
  }

  const stat = await fs.stat(args.mp4Path);
  const videoSize = stat.size;
  if (videoSize <= 0) {
    throw new Error('Cannot upload an empty MP4 file.');
  }

  const chunkSize = videoSize <= SINGLE_CHUNK_MAX_BYTES ? videoSize : MULTIPART_CHUNK_BYTES;
  const totalChunkCount = Math.max(1, Math.floor(videoSize / chunkSize));

  // If last chunk would be < 5 MB when multipart, TikTok prefers merging or Math.floor chunk count
  const initResp = await fetch(TIKTOK_INBOX_INIT_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bundle.accessToken}`,
      'Content-Type': 'application/json; charset=UTF-8',
    },
    body: JSON.stringify({
      source_info: {
        source: 'FILE_UPLOAD',
        video_size: videoSize,
        chunk_size: chunkSize,
        total_chunk_count: totalChunkCount,
      },
    }),
  });

  const initJson = (await initResp.json().catch(() => ({}))) as {
    data?: { publish_id?: string; upload_url?: string };
    error?: { code?: string; message?: string; log_id?: string };
  };
  if (!initResp.ok || !initJson.data?.upload_url || !initJson.data?.publish_id) {
    const code = initJson.error?.code || '';
    const message = initJson.error?.message || '';
    const logId = initJson.error?.log_id ? ` [log_id=${initJson.error.log_id}]` : '';
    const detail = [code, message].filter(Boolean).join(': ') || `HTTP ${initResp.status}`;
    throw new Error(`TikTok Drafts/Inbox upload init failed for ${args.accountId} (${detail})${logId}`);
  }

  const uploadUrl = initJson.data.upload_url;
  const publishId = initJson.data.publish_id;
  const fileHandle = await fs.open(args.mp4Path, 'r');
  try {
    for (let i = 0; i < totalChunkCount; i++) {
      const start = i * chunkSize;
      const end = i === totalChunkCount - 1 ? videoSize - 1 : Math.min(videoSize - 1, start + chunkSize - 1);
      const length = end - start + 1;
      const buffer = Buffer.alloc(length);
      await fileHandle.read(buffer, 0, length, start);

      const putResp = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(length),
          'Content-Range': `bytes ${start}-${end}/${videoSize}`,
        },
        body: buffer,
      });
      if (!putResp.ok && putResp.status !== 201 && putResp.status !== 206) {
        const bodyText = await putResp.text().catch(() => '');
        throw new Error(`TikTok video chunk ${i + 1}/${totalChunkCount} failed (${putResp.status}): ${bodyText.slice(0, 200)}`);
      }
    }
  } finally {
    await fileHandle.close();
  }

  return {
    publishId,
    accountId: args.accountId,
    rotatedSealedToken: rotated ? sealedToken : undefined,
    bytesUploaded: videoSize,
    chunks: totalChunkCount,
  };
}

export function renderTikTokCallbackHtml(result: {
  ok: boolean;
  accountId?: ManagedTikTokAccountId;
  error?: string;
}): string {
  const payload = result.ok && result.accountId
    ? { type: 'TIKTOK_OAUTH_SUCCESS', accountId: result.accountId }
    : { type: 'TIKTOK_OAUTH_ERROR', error: result.error || 'TikTok authorization failed.' };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const title = result.ok ? 'TikTok Connected' : 'TikTok Connection Failed';
  const msg = result.ok
    ? `Account ${result.accountId || ''} connected. You can close this window.`
    : (result.error || 'Authorization did not complete. Please close this window and try again.');
  const escapedMsg = msg.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { margin: 0; font-family: system-ui, -apple-system, sans-serif; background: #0b100e; color: #f2f0e8; display: grid; place-items: center; min-height: 100vh; padding: 24px; text-align: center; }
    .card { max-width: 420px; border: 1px solid rgba(192,157,91,.35); background: #141c17; border-radius: 12px; padding: 28px; }
    h1 { font-size: 18px; margin: 0 0 10px; color: #e6cb94; }
    p { font-size: 13px; color: #c4cabe; line-height: 1.5; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${escapedMsg}</p>
  </div>
  <script>
    (function () {
      var data = ${safeJson};
      try {
        if (window.opener && !window.opener.closed) {
          window.opener.postMessage(data, window.location.origin);
          window.close();
        }
      } catch (e) {}
    })();
  </script>
</body>
</html>`;
}

export function clearTikTokStateCookie(res: Response, req: Request) {
  const opts = buildTikTokStateCookieOptions(req);
  res.clearCookie(TIKTOK_STATE_COOKIE_NAME, {
    httpOnly: opts.httpOnly,
    secure: opts.secure,
    sameSite: opts.sameSite,
    path: opts.path,
  });
}
