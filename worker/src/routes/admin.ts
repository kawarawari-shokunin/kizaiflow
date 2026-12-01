import { Hono } from 'hono';
import type { AppType } from '../types';

// 管理者専用ルート（ADMIN_SECRETヘッダー必須）
export const adminRouter = new Hono<AppType>();

adminRouter.use('*', async (c, next) => {
  const secret = c.req.header('X-Admin-Secret');
  if (!secret || secret !== c.env.ADMIN_SECRET) {
    return c.json({ error: 'forbidden' }, 403);
  }
  return next();
});

// 組織一覧
adminRouter.get('/orgs', async (c) => {
  const rows = await c.env.DB.prepare(
    'SELECT org_id, name, plan, created_at, archived_at FROM organizations ORDER BY created_at DESC'
  ).all();
  return c.json(rows.results);
});

// 組織作成
adminRouter.post('/orgs', async (c) => {
  const body = await c.req.json<{ org_id: string; name: string; password?: string }>();
  const db = c.env.DB;

  let passwordHash: string | null = null;
  if (body.password) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.password));
    passwordHash = Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
  }

  const now = new Date().toISOString();
  await db.prepare(
    'INSERT INTO organizations (org_id, name, password_hash, created_at) VALUES (?, ?, ?, ?)'
  ).bind(body.org_id, body.name, passwordHash, now).run();

  return c.json({ ok: true, org_id: body.org_id });
});

// 組織削除（論理削除）
adminRouter.delete('/orgs/:orgId', async (c) => {
  const orgId = c.req.param('orgId');
  const now = new Date().toISOString();
  await c.env.DB.prepare(
    'UPDATE organizations SET archived_at = ? WHERE org_id = ?'
  ).bind(now, orgId).run();
  return c.json({ ok: true });
});
