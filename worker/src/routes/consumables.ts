import { Hono } from 'hono';
import type { AppType } from '../types';

export const consumablesRouter = new Hono<AppType>();

// 全角→半角正規化
function normalize(str: string): string {
  return str
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0))
    .replace(/　/g, ' ')
    .trim()
    .toLowerCase();
}

// 一覧
consumablesRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(
    'SELECT * FROM consumables WHERE org_id = ? ORDER BY name'
  ).bind(orgId).all();
  return c.json(rows.results);
});

// インクリメンタルサーチ
consumablesRouter.get('/search', async (c) => {
  const orgId = c.get('orgId') as string;
  const q = normalize(c.req.query('q') || '');
  if (!q) return c.json([]);

  const rows = await c.env.DB.prepare(
    `SELECT * FROM consumables WHERE org_id = ? AND name_normalized LIKE ? ORDER BY name LIMIT 10`
  ).bind(orgId, `%${q}%`).all();
  return c.json(rows.results);
});

// JANコードで検索
consumablesRouter.get('/jan/:code', async (c) => {
  const orgId = c.get('orgId') as string;
  const jan = c.req.param('code');

  const link = await c.env.DB.prepare(
    'SELECT consumable_id FROM consumable_jan_codes WHERE jan_code = ? AND org_id = ?'
  ).bind(jan, orgId).first<{ consumable_id: string }>();

  if (!link) return c.json({ found: false });

  const item = await c.env.DB.prepare(
    'SELECT * FROM consumables WHERE id = ? AND org_id = ?'
  ).bind(link.consumable_id, orgId).first();

  return c.json({ found: true, consumable: item });
});

// 登録
consumablesRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM consumables WHERE org_id = ? AND id LIKE 'CON-%'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `CSM-${String(max + 1).padStart(3, '0')}`;

  await db.prepare(`
    INSERT INTO consumables (id, org_id, name, name_normalized, spec, unit, stock_enabled, condition_enabled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id, orgId, body.name, normalize(body.name),
    body.spec || '', body.unit || '個',
    body.stock_enabled ? 1 : 0,
    body.condition_enabled ? 1 : 0
  ).run();

  // JANコードがあれば紐付け
  if (body.jan_code) {
    await db.prepare(
      'INSERT OR IGNORE INTO consumable_jan_codes (jan_code, org_id, consumable_id) VALUES (?, ?, ?)'
    ).bind(body.jan_code, orgId, id).run();
  }

  return c.json({ id });
});

// JAN紐付け追加
consumablesRouter.post('/:id/jan', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const { jan_code } = await c.req.json<{ jan_code: string }>();

  await c.env.DB.prepare(
    'INSERT OR REPLACE INTO consumable_jan_codes (jan_code, org_id, consumable_id) VALUES (?, ?, ?)'
  ).bind(jan_code, orgId, id).run();

  return c.json({ ok: true });
});

// 在庫取得
consumablesRouter.get('/:id/stocks', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');

  const rows = await c.env.DB.prepare(
    'SELECT * FROM consumable_stocks WHERE consumable_id = ? AND org_id = ?'
  ).bind(id, orgId).all();
  return c.json(rows.results);
});

// 在庫更新
consumablesRouter.put('/:id/stocks/:locId', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const locId = c.req.param('locId');
  const body = await c.req.json<any>();

  await c.env.DB.prepare(`
    INSERT INTO consumable_stocks (consumable_id, org_id, loc_id, quantity, qty_new, qty_used, qty_disposed)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(consumable_id, org_id, loc_id) DO UPDATE SET
      quantity     = excluded.quantity,
      qty_new      = excluded.qty_new,
      qty_used     = excluded.qty_used,
      qty_disposed = excluded.qty_disposed
  `).bind(
    id, orgId, locId,
    body.quantity ?? 0,
    body.qty_new ?? 0,
    body.qty_used ?? 0,
    body.qty_disposed ?? 0
  ).run();

  return c.json({ ok: true });
});

// 更新
consumablesRouter.put('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();

  const fields: string[] = [];
  const values: any[] = [];

  if ('name' in body) {
    fields.push('name = ?', 'name_normalized = ?');
    values.push(body.name, normalize(body.name));
  }
  ['spec', 'unit', 'stock_enabled', 'condition_enabled'].forEach(f => {
    if (f in body) { fields.push(`${f} = ?`); values.push(body[f]); }
  });

  if (fields.length === 0) return c.json({ ok: true });
  values.push(id, orgId);

  await c.env.DB.prepare(
    `UPDATE consumables SET ${fields.join(', ')} WHERE id = ? AND org_id = ?`
  ).bind(...values).run();

  return c.json({ ok: true });
});

// 削除
consumablesRouter.delete('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const db = c.env.DB;

  await db.prepare('DELETE FROM consumables WHERE id = ? AND org_id = ?').bind(id, orgId).run();
  await db.prepare('DELETE FROM consumable_jan_codes WHERE consumable_id = ? AND org_id = ?').bind(id, orgId).run();
  await db.prepare('DELETE FROM consumable_stocks WHERE consumable_id = ? AND org_id = ?').bind(id, orgId).run();

  return c.json({ ok: true });
});
