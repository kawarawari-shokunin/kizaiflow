import { Hono } from 'hono';
import { setCookie } from 'hono/cookie';
import {
  hashPassword, createToken, clientIp, isLocked, recordFail, clearFails, SESSION_COOKIE_OPTS,
} from '../middleware/auth';
import type { AppType } from '../types';

export const orgRouter = new Hono<AppType>();

orgRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const org = await c.env.DB.prepare(
    'SELECT org_id, name, password_hash FROM organizations WHERE org_id = ?'
  ).bind(orgId).first<{ org_id: string; name: string; password_hash: string | null }>();
  if (!org) return c.json({ error: 'organization not found' }, 404);
  return c.json({ org_id: org.org_id, name: org.name, hasPassword: !!org.password_hash });
});

orgRouter.put('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<{ name?: string }>();
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name || name.length > 100) return c.json({ error: 'invalid name' }, 400);
  await c.env.DB.prepare('UPDATE organizations SET name = ? WHERE org_id = ?').bind(name, orgId).run();
  return c.json({ ok: true, name });
});

orgRouter.put('/password', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const ip = clientIp(c);
  const body = await c.req.json<{ current_password?: string; new_password?: string; remove?: boolean }>();

  const org = await db.prepare(
    'SELECT password_hash FROM organizations WHERE org_id = ?'
  ).bind(orgId).first<{ password_hash: string | null }>();
  if (!org) return c.json({ error: 'organization not found' }, 404);

  if (org.password_hash) {
    if (await isLocked(db, orgId, ip)) return c.json({ error: 'too many attempts' }, 429);
    if (typeof body.current_password !== 'string' || !body.current_password) {
      return c.json({ error: 'current_password required' }, 400);
    }
    if ((await hashPassword(body.current_password)) !== org.password_hash) {
      await recordFail(db, orgId, ip);
      return c.json({ error: 'invalid current password' }, 403);
    }
    await clearFails(db, orgId, ip);
  }

  if (body.remove) {
    await db.prepare('UPDATE organizations SET password_hash = NULL WHERE org_id = ?').bind(orgId).run();
    return c.json({ ok: true, hasPassword: false });
  }

  if (typeof body.new_password !== 'string' || body.new_password.length < 6) {
    return c.json({ error: 'new_password must be at least 6 characters' }, 400);
  }
  const hash = await hashPassword(body.new_password);
  await db.prepare('UPDATE organizations SET password_hash = ? WHERE org_id = ?').bind(hash, orgId).run();

  // 変更した本人が締め出されないよう、新しいパスワードで署名したセッションを再発行
  setCookie(c, 'session', await createToken(orgId, hash), SESSION_COOKIE_OPTS);
  return c.json({ ok: true, hasPassword: true });
});
