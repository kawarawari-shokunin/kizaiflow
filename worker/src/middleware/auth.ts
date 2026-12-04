import { Context, Next } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppType } from '../types';

// サブドメインからorg_idを抽出
// {org}.app.kizaiflow.dev  → org_id = "{org}"  (本番)
// {org}.dev.kizaiflow.dev  → org_id = "{org}"  (検証)
// localhost / 127.0.0.1    → org_id = "dev"    (ローカル開発のみ)
// 上記以外のホスト(app.kizaiflow.dev, workers.dev 等)は団体なし("")。団体のデータには触れない
export async function getOrgId(c: Context<AppType>, next: Next) {
  const host = (c.req.header('host') || '').toLowerCase();
  let orgId = '';

  const match = host.match(/^([^.]+)\.(app|dev)\.kizaiflow\.dev(:\d+)?$/);
  if (match) {
    orgId = match[1];
  } else if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) {
    orgId = 'dev';
  }

  c.set('orgId', orgId);
  await next();
}

// ===== パスワード・セッショントークン =====
const SESSION_MS = 1000 * 60 * 60 * 24 * 30; // 30日
const enc = new TextEncoder();

export async function hashPassword(password: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', enc.encode(password));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function hmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

function toB64url(buf: ArrayBuffer): string {
  let bin = '';
  new Uint8Array(buf).forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromB64url(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) return null;
  try {
    const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(bin, ch => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

// トークン = `${orgId}.${exp}.${sig}`、sig = HMAC-SHA256(鍵=password_hash, `${orgId}.${exp}`)
// パスワードを変えると password_hash が変わるので、既存セッションは自動で無効になる
export async function createToken(orgId: string, passwordHash: string): Promise<string> {
  const exp = Date.now() + SESSION_MS;
  const data = `${orgId}.${exp}`;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(passwordHash, 'sign'), enc.encode(data));
  return `${data}.${toB64url(sig)}`;
}

export async function verifyToken(token: string, orgId: string, passwordHash: string): Promise<boolean> {
  const i2 = token.lastIndexOf('.');
  const i1 = i2 > 0 ? token.lastIndexOf('.', i2 - 1) : -1;
  if (i1 <= 0) return false;
  const tid = token.slice(0, i1);
  const exp = Number(token.slice(i1 + 1, i2));
  const sig = fromB64url(token.slice(i2 + 1));
  if (tid !== orgId || !Number.isFinite(exp) || exp < Date.now() || !sig || sig.length === 0) return false;
  return crypto.subtle.verify('HMAC', await hmacKey(passwordHash, 'verify'), sig, enc.encode(`${tid}.${exp}`));
}

export const SESSION_COOKIE_OPTS = {
  httpOnly: true,
  secure: true,
  sameSite: 'Lax' as const,
  maxAge: SESSION_MS / 1000,
};

// ===== ログイン試行制限（団体×IPで直近10分に8回失敗でロック） =====
const MAX_FAILS = 8;
const WINDOW_MS = 10 * 60 * 1000;

export function clientIp(c: Context<AppType>): string {
  return c.req.header('CF-Connecting-IP') || 'unknown';
}

export async function isLocked(db: D1Database, orgId: string, ip: string): Promise<boolean> {
  const since = new Date(Date.now() - WINDOW_MS).toISOString();
  const row = await db.prepare(
    'SELECT COUNT(*) AS n FROM login_attempts WHERE org_id = ? AND ip = ? AND ts > ?'
  ).bind(orgId, ip, since).first<{ n: number }>();
  return (row?.n ?? 0) >= MAX_FAILS;
}

export async function recordFail(db: D1Database, orgId: string, ip: string): Promise<void> {
  await db.prepare('INSERT INTO login_attempts (org_id, ip, ts) VALUES (?, ?, ?)')
    .bind(orgId, ip, new Date().toISOString()).run();
}

export async function clearFails(db: D1Database, orgId: string, ip: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempts WHERE org_id = ? AND ip = ?').bind(orgId, ip).run();
}

export async function pruneAttempts(db: D1Database): Promise<void> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  await db.prepare('DELETE FROM login_attempts WHERE ts < ?').bind(cutoff).run();
}

// パスワード認証チェック
export async function checkPassword(c: Context<AppType>, next: Next) {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;

  // 認証不要エンドポイント
  const path = new URL(c.req.url).pathname;
  if (path === '/api/auth/login' || path === '/api/auth/status') {
    return next();
  }

  const org = await db.prepare(
    'SELECT password_hash FROM organizations WHERE org_id = ? AND archived_at IS NULL'
  ).bind(orgId).first<{ password_hash: string | null }>();

  if (!org) {
    return c.json({ error: 'organization not found' }, 404);
  }

  // パスワードなし → そのまま通す
  if (!org.password_hash) {
    return next();
  }

  const token = getCookie(c, 'session') || c.req.header('Authorization')?.replace('Bearer ', '');
  if (!token || !(await verifyToken(token, orgId, org.password_hash))) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  return next();
}
