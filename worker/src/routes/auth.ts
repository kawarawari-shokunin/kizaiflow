import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import { createToken } from '../middleware/auth';
import type { AppType } from '../types';

export const authRouter = new Hono<AppType>();

// ログイン状態確認
authRouter.get('/status', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;

  const org = await db.prepare(
    'SELECT org_id, name, password_hash FROM organizations WHERE org_id = ?'
  ).bind(orgId).first<{ org_id: string; name: string; password_hash: string | null }>();

  if (!org) return c.json({ exists: false });

  return c.json({
    exists: true,
    name: org.name,
    requiresPassword: !!org.password_hash,
  });
});

// ログイン
authRouter.post('/login', async (c) => {
  const orgId = c.get('orgId') as string;
  const { password } = await c.req.json<{ password: string }>();
  const db = c.env.DB;

  const org = await db.prepare(
    'SELECT password_hash FROM organizations WHERE org_id = ?'
  ).bind(orgId).first<{ password_hash: string }>();

  if (!org) return c.json({ error: 'organization not found' }, 404);
  if (!org.password_hash) return c.json({ error: 'no password set' }, 400);

  // パスワード検証（bcryptの代わりにSHA-256で簡易実装）
  const hash = await hashPassword(password);
  if (hash !== org.password_hash) {
    return c.json({ error: 'invalid password' }, 401);
  }

  const token = createToken(orgId);
  setCookie(c, 'session', token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    maxAge: 60 * 60 * 24 * 30,
  });

  return c.json({ ok: true, token });
});

// ログアウト
authRouter.post('/logout', (c) => {
  setCookie(c, 'session', '', { maxAge: 0 });
  return c.json({ ok: true });
});

async function hashPassword(password: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(password));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}
