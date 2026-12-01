import { Hono } from 'hono';
import type { AppType } from '../types';

export const locationsRouter = new Hono<AppType>();

locationsRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(
    'SELECT * FROM locations WHERE org_id = ? ORDER BY name'
  ).bind(orgId).all();
  return c.json(rows.results);
});

locationsRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM locations WHERE org_id = ? AND id LIKE 'LOC-%'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `LOC-${String(max + 1).padStart(3, '0')}`;

  await db.prepare(
    'INSERT INTO locations (id, org_id, name, type, barcode, note) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(id, orgId, body.name, body.type || '', body.barcode || '', body.note || '').run();

  return c.json({ id });
});

locationsRouter.put('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();

  const fields: string[] = [];
  const values: any[] = [];
  ['name', 'type', 'barcode', 'note'].forEach(f => {
    if (f in body) { fields.push(`${f} = ?`); values.push(body[f]); }
  });
  if (fields.length === 0) return c.json({ ok: true });

  values.push(id, orgId);
  await c.env.DB.prepare(
    `UPDATE locations SET ${fields.join(', ')} WHERE id = ? AND org_id = ?`
  ).bind(...values).run();
  return c.json({ ok: true });
});

locationsRouter.delete('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  await c.env.DB.prepare(
    'DELETE FROM locations WHERE id = ? AND org_id = ?'
  ).bind(id, orgId).run();
  return c.json({ ok: true });
});
