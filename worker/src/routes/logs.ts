import { Hono } from 'hono';
import type { AppType } from '../types';

export const logsRouter = new Hono<AppType>();

logsRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const limit = parseInt(c.req.query('limit') || '100', 10);
  const rows = await c.env.DB.prepare(
    'SELECT * FROM movement_log WHERE org_id = ? AND archived = 0 ORDER BY ts DESC LIMIT ?'
  ).bind(orgId, limit).all();
  return c.json(rows.results);
});

logsRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    'INSERT INTO movement_log (org_id, ts, eq_id, action, loc, cp_id, operator, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(orgId, now, body.eq_id || '', body.action || '', body.loc || '', body.cp_id || '', body.operator || '', body.note || '').run();

  return c.json({ ok: true });
});

// 単発出納
logsRouter.get('/simple', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(
    'SELECT * FROM simple_log WHERE org_id = ? ORDER BY ts DESC LIMIT 200'
  ).bind(orgId).all();
  return c.json(rows.results);
});

logsRouter.post('/simple', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM simple_log WHERE org_id = ? AND id LIKE 'SL-%'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `SL-${String(max + 1).padStart(3, '0')}`;
  const now = new Date().toISOString();

  await db.prepare(
    'INSERT INTO simple_log (id, org_id, ts, eq_id, eq_name, operator, type, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, orgId, now, body.eq_id || '', body.eq_name || '', body.operator || '', body.type || '', body.note || '').run();

  return c.json({ id });
});
