import { Hono } from 'hono';
import type { AppType } from '../types';

export const archiveRouter = new Hono<AppType>();

// kind → テーブルと補足表示の列（テーブル名は固定の許可リストのみ使う）
const KINDS: Record<string, { table: string; sub: string }> = {
  equipment:   { table: 'equipment',   sub: 'category' },
  locations:   { table: 'locations',   sub: 'type' },
  events:      { table: 'events',      sub: 'status' },
  consumables: { table: 'consumables', sub: 'spec' },
  operators:   { table: 'operators',   sub: "''" },
};

archiveRouter.get('/:kind', async (c) => {
  const k = KINDS[c.req.param('kind')];
  if (!k) return c.json({ error: 'unknown kind' }, 404);
  const rows = await c.env.DB.prepare(
    `SELECT id, name, ${k.sub} AS sub, archived_at FROM ${k.table}
     WHERE org_id = ? AND archived_at IS NOT NULL ORDER BY archived_at DESC LIMIT 500`
  ).bind(c.get('orgId') as string).all();
  return c.json(rows.results);
});

archiveRouter.post('/:kind/:id/restore', async (c) => {
  const k = KINDS[c.req.param('kind')];
  if (!k) return c.json({ error: 'unknown kind' }, 404);
  const res = await c.env.DB.prepare(
    `UPDATE ${k.table} SET archived_at = NULL WHERE id = ? AND org_id = ? AND archived_at IS NOT NULL`
  ).bind(c.req.param('id'), c.get('orgId') as string).run();
  if (!res.meta.changes) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});
