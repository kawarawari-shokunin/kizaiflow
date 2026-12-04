import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import {
  createToken, hashPassword, clientIp, isLocked, recordFail, clearFails, pruneAttempts, SESSION_COOKIE_OPTS,
} from '../middleware/auth';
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
  const ip = clientIp(c);

  await pruneAttempts(db);
  if (await isLocked(db, orgId, ip)) return c.json({ error: 'too many attempts' }, 429);

  const org = await db.prepare(
    'SELECT password_hash FROM organizations WHERE org_id = ? AND archived_at IS NULL'
  ).bind(orgId).first<{ password_hash: string | null }>();

  if (!org) return c.json({ error: 'organization not found' }, 404);
  if (!org.password_hash) return c.json({ error: 'no password set' }, 400);

  if (typeof password !== 'string' || (await hashPassword(password)) !== org.password_hash) {
    await recordFail(db, orgId, ip);
    return c.json({ error: 'invalid password' }, 401);
  }

  await clearFails(db, orgId, ip);
  const token = await createToken(orgId, org.password_hash);
  setCookie(c, 'session', token, SESSION_COOKIE_OPTS);

  return c.json({ ok: true, token });
});

// ログアウト
authRouter.post('/logout', (c) => {
  setCookie(c, 'session', '', { maxAge: 0 });
  return c.json({ ok: true });
});
