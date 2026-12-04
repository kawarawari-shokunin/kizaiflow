import { Hono } from 'hono';
import type { AppType } from '../types';
import {
  USAGES, USAGE_SELECT, loadConsumable, readStock, locationExists, deltaStmt, logStmt, planStockOp, isInt, totalOf, zeroStock,
  readOut, remainingOf, nextEventItemId, syncEventItemStmts, eventOpen, conversionKind, convertStock,
  type Usage, type CState, type StockRow,
} from '../lib/consumable-stock';

export const consumablesRouter = new Hono<AppType>();

// 全角→半角正規化
function normalize(str: string): string {
  return str
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, s => String.fromCharCode(s.charCodeAt(0) - 0xFEE0))
    .replace(/　/g, ' ')
    .trim()
    .toLowerCase();
}

// 同じ名前（正規化後）の消耗品があるか（自分自身とアーカイブ済みは除く）
async function nameTaken(db: D1Database, orgId: string, name: string, exceptId = ''): Promise<boolean> {
  const row = await db.prepare(
    'SELECT id FROM consumables WHERE org_id = ? AND name_normalized = ? AND archived_at IS NULL AND id != ? LIMIT 1'
  ).bind(orgId, normalize(name), exceptId).first();
  return !!row;
}

// 一覧（既定はアーカイブ除外、?archived=1 でアーカイブ済みのみ。JANコードをカンマ区切りで付与）
consumablesRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const archived = c.req.query('archived') === '1';
  const rows = await c.env.DB.prepare(`
    SELECT c.*, (SELECT group_concat(j.jan_code, ',') FROM consumable_jan_codes j
                 WHERE j.consumable_id = c.id AND j.org_id = c.org_id) AS jan_codes,
      COALESCE(s.usage_type, CASE WHEN c.condition_enabled = 1 THEN 'multi' ELSE 'single' END) AS usage_type,
      s.min_stock AS min_stock
    FROM consumables c LEFT JOIN consumable_settings s ON s.consumable_id = c.id AND s.org_id = c.org_id
    WHERE c.org_id = ? AND c.archived_at IS ${archived ? 'NOT NULL' : 'NULL'} ORDER BY c.name
  `).bind(orgId).all();
  return c.json(rows.results);
});

// インクリメンタルサーチ
consumablesRouter.get('/search', async (c) => {
  const orgId = c.get('orgId') as string;
  const q = normalize(c.req.query('q') || '');
  if (!q) return c.json([]);

  const rows = await c.env.DB.prepare(
    `${USAGE_SELECT} WHERE c.org_id = ? AND c.archived_at IS NULL AND c.name_normalized LIKE ? ORDER BY c.name LIMIT 10`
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
    `${USAGE_SELECT} WHERE c.id = ? AND c.org_id = ? AND c.archived_at IS NULL`
  ).bind(link.consumable_id, orgId).first();

  if (!item) return c.json({ found: false });
  return c.json({ found: true, consumable: item });
});

// ===== 拠点ごとの在庫一覧 =====
// total は ?loc= があればその拠点だけ、無ければ全拠点の合計。low は常に全拠点の合計が発注点未満
consumablesRouter.get('/stock', async (c) => {
  const orgId = c.get('orgId') as string;
  const loc = c.req.query('loc') || '';
  const db = c.env.DB;
  const [items, stocks] = await db.batch([
    db.prepare(`${USAGE_SELECT} WHERE c.org_id = ? AND c.archived_at IS NULL ORDER BY c.name`).bind(orgId),
    db.prepare('SELECT * FROM consumable_stocks WHERE org_id = ?').bind(orgId),
  ]);
  const byItem = new Map<string, any[]>();
  for (const s of stocks.results as any[]) {
    if (!byItem.has(s.consumable_id)) byItem.set(s.consumable_id, []);
    byItem.get(s.consumable_id)!.push(s);
  }
  const out = (items.results as any[]).map(it => {
    const usage = it.usage_type as Usage;
    const rows = byItem.get(it.id) || [];
    const sum = (list: any[]) => list.reduce((t, r) => t + totalOf(usage, r), 0);
    const totalAll = sum(rows);
    const shown = loc ? rows.filter(r => r.loc_id === loc) : rows;
    return {
      id: it.id, name: it.name, spec: it.spec, unit: it.unit, stock_enabled: !!it.stock_enabled,
      usage_type: usage, min_stock: it.min_stock ?? null,
      total: sum(shown), total_all: totalAll,
      low: !!it.stock_enabled && it.min_stock != null && totalAll < it.min_stock,
      by_loc: shown.map(r => ({ loc_id: r.loc_id, quantity: r.quantity, qty_new: r.qty_new, qty_used: r.qty_used, qty_disposed: r.qty_disposed })),
    };
  });
  return c.json(out);
});

// ===== 在庫の履歴 =====
consumablesRouter.get('/log', async (c) => {
  const orgId = c.get('orgId') as string;
  const q = c.req.query.bind(c.req);
  const where = ['org_id = ?'], params: any[] = [orgId];
  for (const [key, col] of [['consumable_id', 'consumable_id'], ['loc', 'loc_id'], ['event_id', 'event_id'], ['action', 'action']] as const) {
    if (q(key)) { where.push(`${col} = ?`); params.push(q(key)); }
  }
  const limit = Math.min(Math.max(parseInt(q('limit') || '50', 10) || 50, 1), 200);
  const offset = Math.max(parseInt(q('offset') || '0', 10) || 0, 0);
  const db = c.env.DB;
  const [rows, cnt] = await db.batch([
    db.prepare(`SELECT * FROM consumable_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ? OFFSET ?`).bind(...params, limit, offset),
    db.prepare(`SELECT COUNT(*) AS n FROM consumable_log WHERE ${where.join(' AND ')}`).bind(...params),
  ]);
  return c.json({ rows: rows.results, total: (cnt.results[0] as any)?.n ?? 0 });
});

// ===== 性質・発注点 =====
consumablesRouter.get('/:id/settings', async (c) => {
  const info = await loadConsumable(c.env.DB, c.get('orgId') as string, c.req.param('id'));
  if (!info) return c.json({ error: 'not found' }, 404);
  return c.json({ usage_type: info.usage, min_stock: info.min_stock });
});

consumablesRouter.put('/:id/settings', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;
  const info = await loadConsumable(db, orgId, id);
  if (!info) return c.json({ error: 'not found' }, 404);

  const usage: Usage = body.usage_type === undefined ? info.usage : body.usage_type;
  if (!USAGES.includes(usage)) return c.json({ error: 'invalid usage_type' }, 400);
  let minStock = info.min_stock;
  if ('min_stock' in body) {
    if (body.min_stock !== null && body.min_stock !== '' && !isInt(body.min_stock)) return c.json({ error: 'invalid min_stock' }, 400);
    minStock = body.min_stock === null || body.min_stock === '' ? null : body.min_stock;
  }

  const kind = conversionKind(info.usage, usage);
  const stmts: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO consumable_settings (org_id, consumable_id, usage_type, min_stock) VALUES (?, ?, ?, ?)
      ON CONFLICT(org_id, consumable_id) DO UPDATE SET usage_type = excluded.usage_type, min_stock = excluded.min_stock`)
      .bind(orgId, id, usage, minStock),
    db.prepare('UPDATE consumables SET condition_enabled = ? WHERE id = ? AND org_id = ?').bind(usage === 'multi' ? 1 : 0, id, orgId),
  ];
  if (kind) {
    const rows = (await db.prepare('SELECT * FROM consumable_stocks WHERE consumable_id = ? AND org_id = ?').bind(id, orgId).all<any>()).results;
    const changing = rows.map(r => ({ loc_id: r.loc_id, before: r, after: convertStock(kind, r) }))
      .filter(x => JSON.stringify(x.before) !== JSON.stringify({ ...x.before, ...x.after }));
    if (changing.length && !body.confirm) {
      return c.json({ error: 'conversion required', conversion: { from: info.usage, to: usage, kind, rows: changing.map(x => ({
        loc_id: x.loc_id,
        before: { quantity: x.before.quantity, qty_new: x.before.qty_new, qty_used: x.before.qty_used },
        after: { quantity: x.after.quantity, qty_new: x.after.qty_new, qty_used: x.after.qty_used },
      })) } }, 409);
    }
    stmts.push(kind === 'to_multi'
      ? db.prepare('UPDATE consumable_stocks SET qty_new = qty_new + quantity, quantity = 0 WHERE consumable_id = ? AND org_id = ?').bind(id, orgId)
      : db.prepare('UPDATE consumable_stocks SET quantity = quantity + qty_new + qty_used, qty_new = 0, qty_used = 0 WHERE consumable_id = ? AND org_id = ?').bind(id, orgId));
  }
  await db.batch(stmts);
  return c.json({ ok: true, usage_type: usage, min_stock: minStock });
});

// ===== 在庫操作（入庫/使用/廃棄/棚卸/移動） =====
consumablesRouter.post('/:id/stock-op', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const info = await loadConsumable(db, orgId, id);
  if (!info) return c.json({ error: 'not found' }, 404);
  if (!info.stock_enabled) return c.json({ error: 'stock not managed' }, 400);
  if (!['in', 'use', 'dispose', 'count', 'move'].includes(body.op)) return c.json({ error: 'invalid op' }, 400);
  if (!(await locationExists(db, orgId, body.loc))) return c.json({ error: 'invalid loc' }, 400);
  if (body.op === 'move' && !(await locationExists(db, orgId, body.to_loc))) return c.json({ error: 'invalid to_loc' }, 400);

  const cur = await readStock(db, orgId, id, body.loc);
  const plan = planStockOp(db, orgId, info, body, cur, null);
  if ('error' in plan) return c.json({ error: plan.error, ...(plan.extra || {}) }, plan.status);
  await db.batch(plan.stmts);
  return c.json({ ok: true, stock: await readStock(db, orgId, id, body.loc) });
});

// ===== イベントへの持ち出し（在庫から引く） =====
consumablesRouter.post('/:id/carry-out', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const info = await loadConsumable(db, orgId, id);
  if (!info) return c.json({ error: 'not found' }, 404);
  if (!isInt(body.qty, 1)) return c.json({ error: 'qty must be a positive integer' }, 400);
  if (!(await eventOpen(db, orgId, body.event_id))) return c.json({ error: 'event not found' }, 400);
  if (!(await locationExists(db, orgId, body.from_loc))) return c.json({ error: 'invalid from_loc' }, 400);

  const state: CState = info.usage === 'multi' && body.state === 'used' ? 'used' : 'new';
  const qty: number = body.qty;
  const stmts: D1PreparedStatement[] = [];
  let taken = qty, shortage = 0;
  if (info.stock_enabled) {
    const cur = await readStock(db, orgId, id, body.from_loc);
    const avail = info.usage === 'multi' ? (state === 'used' ? cur.qty_used : cur.qty_new) : cur.quantity;
    if (qty > avail && !body.force) return c.json({ error: 'insufficient', available: avail }, 409);
    taken = Math.min(qty, avail); shortage = qty - taken;
    stmts.push(deltaStmt(db, orgId, id, body.from_loc,
      info.usage === 'multi' ? (state === 'used' ? { qty_used: -taken } : { qty_new: -taken }) : { quantity: -taken }));
  }
  stmts.push(db.prepare(`
    INSERT INTO event_consumable_out (org_id, event_id, consumable_id, from_loc, state, qty_out) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(org_id, event_id, consumable_id, from_loc, state) DO UPDATE SET qty_out = qty_out + excluded.qty_out
  `).bind(orgId, body.event_id, id, body.from_loc, state, qty));
  stmts.push(...syncEventItemStmts(db, orgId, body.event_id, id, await nextEventItemId(db, orgId)));
  stmts.push(logStmt(db, orgId, info, {
    action: '持ち出し', loc: body.from_loc, qty, state: info.usage === 'multi' ? state : null, event_id: body.event_id, operator: body.operator,
    note: shortage > 0 ? `不足${shortage}（在庫0まで引きました）` : '',
  }));
  await db.batch(stmts);
  const out = await readOut(db, orgId, body.event_id, id, body.from_loc, state);
  return c.json({ ok: true, qty_out: out?.qty_out ?? 0, remaining: out ? remainingOf(out) : 0, shortage });
});

// ===== 持ち出しの取消（未精算の残の範囲で在庫に戻す） =====
consumablesRouter.post('/:id/carry-back', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const info = await loadConsumable(db, orgId, id);
  if (!info) return c.json({ error: 'not found' }, 404);
  if (!isInt(body.qty, 1)) return c.json({ error: 'qty must be a positive integer' }, 400);
  const state: CState = info.usage === 'multi' && body.state === 'used' ? 'used' : 'new';
  const out = await readOut(db, orgId, body.event_id, id, body.from_loc, state);
  if (!out) return c.json({ error: 'no carry-out record' }, 404);
  const remaining = remainingOf(out);
  if (body.qty > remaining) return c.json({ error: 'exceeds remaining', remaining }, 400);

  const stmts: D1PreparedStatement[] = [];
  if (info.stock_enabled && await locationExists(db, orgId, body.from_loc)) {
    stmts.push(deltaStmt(db, orgId, id, body.from_loc,
      info.usage === 'multi' ? (state === 'used' ? { qty_used: body.qty } : { qty_new: body.qty }) : { quantity: body.qty }));
  }
  stmts.push(db.prepare(`UPDATE event_consumable_out SET qty_out = qty_out - ?
    WHERE org_id = ? AND event_id = ? AND consumable_id = ? AND from_loc = ? AND state = ?`).bind(body.qty, orgId, body.event_id, id, body.from_loc, state));
  stmts.push(...syncEventItemStmts(db, orgId, body.event_id, id, await nextEventItemId(db, orgId)));
  stmts.push(logStmt(db, orgId, info, {
    action: '持ち出し取消', loc: body.from_loc, qty: body.qty, state: info.usage === 'multi' ? state : null, event_id: body.event_id, operator: body.operator,
  }));
  await db.batch(stmts);
  return c.json({ ok: true, qty_out: out.qty_out - body.qty, remaining: remaining - body.qty });
});

// ===== イベント後の精算（使った/戻す/捨てた/なくした） =====
consumablesRouter.post('/:id/settle', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const info = await loadConsumable(db, orgId, id);
  if (!info) return c.json({ error: 'not found' }, 404);
  const u = info.usage;
  const n = { used: body.used ?? 0, retNew: body.returned_new ?? 0, retUsed: body.returned_used ?? 0, disposed: body.disposed ?? 0, lost: body.lost ?? 0 };
  if (!Object.values(n).every(v => isInt(v))) return c.json({ error: 'quantities must be non-negative integers' }, 400);
  const total = n.used + n.retNew + n.retUsed + n.disposed + n.lost;
  if (total <= 0) return c.json({ error: 'nothing to settle' }, 400);
  if (u !== 'single' && n.used > 0) return c.json({ error: 'used not applicable' }, 400);
  if (u !== 'multi' && n.retUsed > 0) return c.json({ error: 'returned_used not applicable' }, 400);

  const state: CState = u === 'multi' && body.state === 'used' ? 'used' : 'new';
  const out = await readOut(db, orgId, body.event_id, id, body.from_loc, state);
  if (!out) return c.json({ error: 'no carry-out record' }, 404);
  const remaining = remainingOf(out);
  if (total > remaining) return c.json({ error: 'exceeds remaining', remaining }, 400);

  const ret = n.retNew + n.retUsed;
  const returnLoc: string = body.return_loc || body.from_loc;
  if ((ret > 0 || (u === 'multi' && n.disposed > 0)) && info.stock_enabled && !(await locationExists(db, orgId, returnLoc))) {
    return c.json({ error: 'invalid return_loc' }, 400);
  }

  const stmts: D1PreparedStatement[] = [];
  const log = (action: string, qty: number, st: string | null, loc: string | null) => logStmt(db, orgId, info, {
    action, loc, qty, state: st, event_id: body.event_id, operator: body.operator, note: body.note,
  });
  if (n.retNew > 0) {
    if (info.stock_enabled) stmts.push(deltaStmt(db, orgId, id, returnLoc, u === 'multi' ? { qty_new: n.retNew } : { quantity: n.retNew }));
    stmts.push(log('精算戻し', n.retNew, u === 'multi' ? 'new' : null, returnLoc));
  }
  if (n.retUsed > 0) {
    if (info.stock_enabled) stmts.push(deltaStmt(db, orgId, id, returnLoc, { qty_used: n.retUsed }));
    stmts.push(log('精算戻し', n.retUsed, 'used', returnLoc));
  }
  if (n.used > 0) stmts.push(log('精算使用', n.used, null, body.from_loc));
  if (n.disposed > 0) {
    if (info.stock_enabled && u === 'multi') stmts.push(deltaStmt(db, orgId, id, returnLoc, { qty_disposed: n.disposed }));
    stmts.push(log('精算廃棄', n.disposed, u === 'multi' ? state : null, u === 'multi' ? returnLoc : body.from_loc));
  }
  if (n.lost > 0) stmts.push(log('精算紛失', n.lost, null, body.from_loc));
  stmts.push(db.prepare(`UPDATE event_consumable_out SET
      qty_used = qty_used + ?, qty_returned_new = qty_returned_new + ?, qty_returned_used = qty_returned_used + ?,
      qty_disposed = qty_disposed + ?, qty_lost = qty_lost + ?
    WHERE org_id = ? AND event_id = ? AND consumable_id = ? AND from_loc = ? AND state = ?`)
    .bind(n.used, n.retNew, n.retUsed, n.disposed, n.lost, orgId, body.event_id, id, body.from_loc, state));
  await db.batch(stmts);
  return c.json({ ok: true, remaining: remaining - total });
});

// 登録
consumablesRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return c.json({ error: 'name required' }, 400);
  if (await nameTaken(db, orgId, name)) return c.json({ error: 'duplicate name' }, 409);

  const rows = await db.prepare(
    `SELECT id FROM consumables WHERE org_id = ? AND id GLOB 'CSM-[0-9]*'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `CSM-${String(max + 1).padStart(3, '0')}`;

  const usage: Usage | null = USAGES.includes(body.usage_type) ? body.usage_type : null;
  if (body.usage_type !== undefined && !usage) return c.json({ error: 'invalid usage_type' }, 400);
  if (body.min_stock != null && !isInt(body.min_stock)) return c.json({ error: 'invalid min_stock' }, 400);

  const stmts = [db.prepare(`
    INSERT INTO consumables (id, org_id, name, name_normalized, spec, unit, stock_enabled, condition_enabled)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(
    id, orgId, name, normalize(name),
    body.spec || '', body.unit || '個',
    body.stock_enabled ? 1 : 0,
    usage ? (usage === 'multi' ? 1 : 0) : (body.condition_enabled ? 1 : 0)
  )];
  if (usage || body.min_stock != null) {
    stmts.push(db.prepare('INSERT INTO consumable_settings (org_id, consumable_id, usage_type, min_stock) VALUES (?, ?, ?, ?)')
      .bind(orgId, id, usage || (body.condition_enabled ? 'multi' : 'single'), body.min_stock ?? null));
  }
  await db.batch(stmts);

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
  const nums = [body.quantity, body.qty_new, body.qty_used, body.qty_disposed];
  if (nums.some(n => n !== undefined && !(Number.isInteger(n) && n >= 0 && n <= 999999))) return c.json({ error: 'invalid quantity' }, 400);

  const db = c.env.DB;
  const info = await db.prepare(`${USAGE_SELECT} WHERE c.id = ? AND c.org_id = ?`).bind(id, orgId).first<any>();
  const before = await readStock(db, orgId, id, locId);
  const next: StockRow = { quantity: body.quantity ?? 0, qty_new: body.qty_new ?? 0, qty_used: body.qty_used ?? 0, qty_disposed: body.qty_disposed ?? 0 };
  const usage: Usage = (info?.usage_type as Usage) || 'single';
  const stmts = [db.prepare(`
    INSERT INTO consumable_stocks (consumable_id, org_id, loc_id, quantity, qty_new, qty_used, qty_disposed)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(consumable_id, org_id, loc_id) DO UPDATE SET
      quantity     = excluded.quantity,
      qty_new      = excluded.qty_new,
      qty_used     = excluded.qty_used,
      qty_disposed = excluded.qty_disposed
  `).bind(id, orgId, locId, next.quantity, next.qty_new, next.qty_used, next.qty_disposed)];
  const diff = totalOf(usage, next) - totalOf(usage, before);
  if (info && diff !== 0) {
    stmts.push(logStmt(db, orgId, { id, name: info.name }, { action: '棚卸', loc: locId, qty: diff, note: '管理画面で直接編集' }));
  }
  await db.batch(stmts);

  return c.json({ ok: true });
});

// 更新
consumablesRouter.put('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const fields: string[] = [];
  const values: any[] = [];

  if ('name' in body) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return c.json({ error: 'name required' }, 400);
    if (await nameTaken(db, orgId, name, id)) return c.json({ error: 'duplicate name' }, 409);
    fields.push('name = ?', 'name_normalized = ?');
    values.push(name, normalize(name));
  }
  ['spec', 'unit'].forEach(f => {
    if (f in body) { fields.push(`${f} = ?`); values.push(f === 'unit' ? (body[f] || '個') : (body[f] || '')); }
  });
  ['stock_enabled', 'condition_enabled'].forEach(f => {
    if (f in body) { fields.push(`${f} = ?`); values.push(body[f] ? 1 : 0); }
  });

  if (fields.length === 0) return c.json({ ok: true });
  values.push(id, orgId);

  const res = await db.prepare(
    `UPDATE consumables SET ${fields.join(', ')} WHERE id = ? AND org_id = ?`
  ).bind(...values).run();
  if (!res.meta.changes) return c.json({ error: 'not found' }, 404);

  return c.json({ ok: true });
});

// JAN紐付け解除
consumablesRouter.delete('/:id/jan/:code', async (c) => {
  const res = await c.env.DB.prepare(
    'DELETE FROM consumable_jan_codes WHERE jan_code = ? AND consumable_id = ? AND org_id = ?'
  ).bind(c.req.param('code'), c.req.param('id'), c.get('orgId') as string).run();
  if (!res.meta.changes) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

// 削除（アーカイブ。JANコード・在庫は残し、復元で元に戻る）
consumablesRouter.delete('/:id', async (c) => {
  await c.env.DB.prepare(
    'UPDATE consumables SET archived_at = ? WHERE id = ? AND org_id = ?'
  ).bind(new Date().toISOString(), c.req.param('id'), c.get('orgId') as string).run();
  return c.json({ ok: true });
});
