import { Context, Next } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import type { AppType } from '../types';

// サブドメインからorg_idを抽出
// {org}.app.kizaiflow.dev  → org_id = "{org}"  (本番)
// {org}.dev.kizaiflow.dev  → org_id = "{org}"  (検証)
// localhost / 127.0.0.1    → org_id = "dev"    (ローカル開発)
export async function getOrgId(c: Context<AppType>, next: Next) {
  const host = c.req.header('host') || '';
  let orgId = 'dev';

  // {org}.app.kizaiflow.dev または {org}.dev.kizaiflow.dev
  const match = host.match(/^([^.]+)\.(app|dev)\.kizaiflow\.dev/);
  if (match) {
    orgId = match[1];
  }

  c.set('orgId', orgId);
  await next();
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

  // 組織のパスワード設定を確認
  const org = await db.prepare(
    'SELECT password_hash FROM organizations WHERE org_id = ?'
  ).bind(orgId).first<{ password_hash: string | null }>();

  // 組織が存在しない → 初回アクセスとして通す（パスワードなし扱い）
  if (!org) {
    return next();
  }

  // パスワードなし → そのまま通す
  if (!org.password_hash) {
    return next();
  }

  // セッショントークン確認
  const token = getCookie(c, 'session') || c.req.header('Authorization')?.replace('Bearer ', '');
  if (!token) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  // トークン検証（簡易: org_id:timestamp:hash）
  const valid = await verifyToken(token, orgId, c.env);
  if (!valid) {
    return c.json({ error: 'unauthorized' }, 401);
  }

  return next();
}

export async function verifyToken(token: string, orgId: string, env: any): Promise<boolean> {
  try {
    const [tid, exp, _sig] = token.split('.');
    if (tid !== orgId) return false;
    if (parseInt(exp) < Date.now()) return false;
    // 本番はHMACで署名検証を追加
    return true;
  } catch {
    return false;
  }
}

export function createToken(orgId: string): string {
  const exp = Date.now() + 1000 * 60 * 60 * 24 * 30; // 30日
  return `${orgId}.${exp}.sig`;
}
