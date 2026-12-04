import { Hono } from 'hono';
import type { AppType } from '../types';

export const operatorsRouter = new Hono<AppType>();

operatorsRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(
    'SELECT * FROM operators WHERE org_id = ? AND archived_at IS NULL ORDER BY name'
  ).bind(orgId).all();
  return c.json(rows.results);
});

operatorsRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const { name } = await c.req.json<{ name: string }>();
  if (!name?.trim()) return c.json({ error: 'name required' }, 400);

  const rows = await c.env.DB.prepare(
    `SELECT id FROM operators WHERE org_id = ? AND id LIKE 'OP-%'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `OP-${String(max + 1).padStart(3, '0')}`;

  await c.env.DB.prepare(
    'INSERT INTO operators (id, org_id, name) VALUES (?, ?, ?)'
  ).bind(id, orgId, name.trim()).run();
  return c.json({ id });
});

operatorsRouter.put('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const { name } = await c.req.json<{ name: string }>();
  if (!name?.trim()) return c.json({ error: 'name required' }, 400);
  await c.env.DB.prepare(
    'UPDATE operators SET name = ? WHERE id = ? AND org_id = ?'
  ).bind(name.trim(), c.req.param('id'), orgId).run();
  return c.json({ ok: true });
});

operatorsRouter.delete('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  await c.env.DB.prepare(
    'UPDATE operators SET archived_at = ? WHERE id = ? AND org_id = ?'
  ).bind(new Date().toISOString(), c.req.param('id'), orgId).run();
  return c.json({ ok: true });
});
