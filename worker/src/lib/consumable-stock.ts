// 消耗品の在庫ロジック。拠点ごとの在庫 consumable_stocks を、性質(usage)に応じて増減する。
// 在庫の更新は相対値(MAX(0, 現在値 + 差分))の UPSERT にして、同時操作でもマイナスにならないようにする。

export type Usage = 'single' | 'multi' | 'durable';
export const USAGES: Usage[] = ['single', 'multi', 'durable'];
export type CState = 'new' | 'used';
export type StockRow = { quantity: number; qty_new: number; qty_used: number; qty_disposed: number };
export type ConsumableInfo = { id: string; name: string; usage: Usage; stock_enabled: boolean; min_stock: number | null };

export const USAGE_SELECT = `SELECT c.*,
  COALESCE(s.usage_type, CASE WHEN c.condition_enabled = 1 THEN 'multi' ELSE 'single' END) AS usage_type,
  s.min_stock AS min_stock
  FROM consumables c LEFT JOIN consumable_settings s ON s.consumable_id = c.id AND s.org_id = c.org_id`;

export const zeroStock = (): StockRow => ({ quantity: 0, qty_new: 0, qty_used: 0, qty_disposed: 0 });

export const totalOf = (usage: Usage, s: StockRow): number => (usage === 'multi' ? s.qty_new + s.qty_used : s.quantity);

export const availableOf = (usage: Usage, s: StockRow, state: CState): number =>
  usage === 'multi' ? (state === 'used' ? s.qty_used : s.qty_new) : s.quantity;

export const isInt = (n: unknown, min = 0, max = 999999): n is number => Number.isInteger(n) && (n as number) >= min && (n as number) <= max;

export async function loadConsumable(db: D1Database, orgId: string, id: string): Promise<ConsumableInfo | null> {
  const r = await db.prepare(`${USAGE_SELECT} WHERE c.id = ? AND c.org_id = ? AND c.archived_at IS NULL`).bind(id, orgId).first<any>();
  if (!r) return null;
  return { id: r.id, name: r.name, usage: r.usage_type as Usage, stock_enabled: !!r.stock_enabled, min_stock: r.min_stock ?? null };
}

export async function readStock(db: D1Database, orgId: string, id: string, loc: string): Promise<StockRow> {
  const r = await db.prepare('SELECT quantity, qty_new, qty_used, qty_disposed FROM consumable_stocks WHERE consumable_id = ? AND org_id = ? AND loc_id = ?')
    .bind(id, orgId, loc).first<StockRow>();
  return r ? { quantity: r.quantity || 0, qty_new: r.qty_new || 0, qty_used: r.qty_used || 0, qty_disposed: r.qty_disposed || 0 } : zeroStock();
}

export async function locationExists(db: D1Database, orgId: string, loc: string): Promise<boolean> {
  if (!loc) return false;
  return !!(await db.prepare('SELECT id FROM locations WHERE id = ? AND org_id = ? AND archived_at IS NULL').bind(loc, orgId).first());
}

// 拠点の在庫を相対値で増減する
export function deltaStmt(db: D1Database, orgId: string, id: string, loc: string, d: Partial<StockRow>) {
  const q = d.quantity ?? 0, n = d.qty_new ?? 0, u = d.qty_used ?? 0, x = d.qty_disposed ?? 0;
  return db.prepare(`
    INSERT INTO consumable_stocks (consumable_id, org_id, loc_id, quantity, qty_new, qty_used, qty_disposed)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(consumable_id, org_id, loc_id) DO UPDATE SET
      quantity = MAX(0, quantity + ?), qty_new = MAX(0, qty_new + ?),
      qty_used = MAX(0, qty_used + ?), qty_disposed = MAX(0, qty_disposed + ?)
  `).bind(id, orgId, loc, Math.max(0, q), Math.max(0, n), Math.max(0, u), Math.max(0, x), q, n, u, x);
}

// 実数に合わせる（棚卸）。multi は新品/使用済み、それ以外は数量だけ設定し、廃棄の累計は変えない
export function setStmt(db: D1Database, orgId: string, id: string, loc: string, usage: Usage, v: { quantity?: number; qty_new?: number; qty_used?: number }) {
  if (usage === 'multi') {
    return db.prepare(`
      INSERT INTO consumable_stocks (consumable_id, org_id, loc_id, quantity, qty_new, qty_used, qty_disposed) VALUES (?, ?, ?, 0, ?, ?, 0)
      ON CONFLICT(consumable_id, org_id, loc_id) DO UPDATE SET qty_new = excluded.qty_new, qty_used = excluded.qty_used
    `).bind(id, orgId, loc, v.qty_new ?? 0, v.qty_used ?? 0);
  }
  return db.prepare(`
    INSERT INTO consumable_stocks (consumable_id, org_id, loc_id, quantity, qty_new, qty_used, qty_disposed) VALUES (?, ?, ?, ?, 0, 0, 0)
    ON CONFLICT(consumable_id, org_id, loc_id) DO UPDATE SET quantity = excluded.quantity
  `).bind(id, orgId, loc, v.quantity ?? 0);
}

export type LogInput = { action: string; loc?: string | null; qty: number; state?: string | null; event_id?: string | null; operator?: string; note?: string };
export function logStmt(db: D1Database, orgId: string, c: { id: string; name: string }, l: LogInput) {
  return db.prepare(`
    INSERT INTO consumable_log (org_id, ts, consumable_id, name, action, loc_id, qty, state, event_id, operator, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(orgId, new Date().toISOString(), c.id, c.name, l.action, l.loc ?? null, l.qty, l.state ?? null, l.event_id ?? null, l.operator || '', l.note || '');
}

const bucketDelta = (usage: Usage, state: CState, n: number): Partial<StockRow> =>
  usage === 'multi' ? (state === 'used' ? { qty_used: n } : { qty_new: n }) : { quantity: n };

// 在庫から引く量を決める。足りなければ force でなければ不足(insufficient)を返す
function take(usage: Usage, cur: StockRow, qty: number, state: CState, force: boolean) {
  const available = availableOf(usage, cur, state);
  if (qty > available && !force) return { insufficient: true as const, available };
  const taken = Math.min(qty, available);
  return { insufficient: false as const, taken, shortage: qty - taken, available };
}

export type PlanError = { error: string; status: 400 | 409; extra?: Record<string, unknown> };
export type StockOpInput = {
  op?: string; loc?: string; to_loc?: string; qty?: number; state?: string; count?: any;
  event_id?: string; note?: string; operator?: string; force?: boolean;
};

const shortNote = (note: string | undefined, shortage: number) =>
  [note || '', shortage > 0 ? `不足${shortage}（在庫0まで引きました）` : ''].filter(Boolean).join(' / ');

// 在庫操作(入庫/使用/廃棄/棚卸/移動)の実行計画を作る。cur は loc の現在の在庫
export function planStockOp(db: D1Database, orgId: string, c: ConsumableInfo, i: StockOpInput, cur: StockRow, curTo: StockRow | null): { stmts: D1PreparedStatement[] } | PlanError {
  const op = i.op, loc = i.loc as string, force = !!i.force, u = c.usage;
  const state: CState = i.state === 'used' ? 'used' : 'new';
  const base = { event_id: i.event_id, operator: i.operator };

  if (op === 'count') {
    if (u === 'multi') {
      const n = i.count?.new ?? i.count?.qty_new, us = i.count?.used ?? i.count?.qty_used;
      if (!isInt(n) || !isInt(us)) return { error: 'count must be {new, used} integers', status: 400 };
      const diff = n + us - (cur.qty_new + cur.qty_used);
      return { stmts: [
        setStmt(db, orgId, c.id, loc, u, { qty_new: n, qty_used: us }),
        logStmt(db, orgId, c, { ...base, action: '棚卸', loc, qty: diff, note: [`新品${n}・使用済み${us}`, i.note].filter(Boolean).join(' / ') }),
      ] };
    }
    if (!isInt(i.count)) return { error: 'count must be an integer', status: 400 };
    return { stmts: [
      setStmt(db, orgId, c.id, loc, u, { quantity: i.count }),
      logStmt(db, orgId, c, { ...base, action: '棚卸', loc, qty: i.count - cur.quantity, note: [`実数${i.count}`, i.note].filter(Boolean).join(' / ') }),
    ] };
  }

  const qty = i.qty;
  if (!isInt(qty, 1)) return { error: 'qty must be a positive integer', status: 400 };

  if (op === 'in') {
    return { stmts: [
      deltaStmt(db, orgId, c.id, loc, bucketDelta(u, 'new', qty)),
      logStmt(db, orgId, c, { ...base, action: '入庫', loc, qty, state: u === 'multi' ? 'new' : null, note: i.note }),
    ] };
  }

  if (op === 'use') {
    if (u === 'durable') return { error: 'use not applicable', status: 400 };
    const t = take(u, cur, qty, 'new', force);
    if (t.insufficient) return { error: 'insufficient', status: 409, extra: { available: t.available } };
    const d: Partial<StockRow> = u === 'multi' ? { qty_new: -t.taken, qty_used: t.taken } : { quantity: -t.taken };
    return { stmts: [
      deltaStmt(db, orgId, c.id, loc, d),
      logStmt(db, orgId, c, { ...base, action: '使用', loc, qty: t.taken, state: u === 'multi' ? 'new' : null, note: shortNote(i.note, t.shortage) }),
    ] };
  }

  if (op === 'dispose') {
    const st: CState = u === 'multi' && i.state !== 'new' ? 'used' : 'new';
    const t = take(u, cur, qty, st, force);
    if (t.insufficient) return { error: 'insufficient', status: 409, extra: { available: t.available } };
    const d: Partial<StockRow> = u === 'multi'
      ? { ...bucketDelta(u, st, -t.taken), qty_disposed: t.taken }
      : { quantity: -t.taken };
    return { stmts: [
      deltaStmt(db, orgId, c.id, loc, d),
      logStmt(db, orgId, c, { ...base, action: '廃棄', loc, qty: t.taken, state: u === 'multi' ? st : null, note: shortNote(i.note, t.shortage) }),
    ] };
  }

  if (op === 'move') {
    const to = i.to_loc as string;
    if (!to || to === loc) return { error: 'to_loc must differ from loc', status: 400 };
    const t = take(u, cur, qty, state, force);
    if (t.insufficient) return { error: 'insufficient', status: 409, extra: { available: t.available } };
    const st = u === 'multi' ? state : null;
    return { stmts: [
      deltaStmt(db, orgId, c.id, loc, bucketDelta(u, state, -t.taken)),
      deltaStmt(db, orgId, c.id, to, bucketDelta(u, state, t.taken)),
      logStmt(db, orgId, c, { ...base, action: '移動出', loc, qty: t.taken, state: st, note: shortNote(i.note ? `${i.note}（→${to}）` : `→${to}`, t.shortage) }),
      logStmt(db, orgId, c, { ...base, action: '移動入', loc: to, qty: t.taken, state: st, note: i.note ? `${i.note}（←${loc}）` : `←${loc}` }),
    ] };
  }

  void curTo;
  return { error: 'invalid op', status: 400 };
}

// ===== イベントの持ち出し・精算 =====
export type OutRow = {
  qty_out: number; qty_used: number; qty_returned_new: number; qty_returned_used: number; qty_disposed: number; qty_lost: number;
};
export const settledSum = (r: OutRow) => r.qty_used + r.qty_returned_new + r.qty_returned_used + r.qty_disposed + r.qty_lost;
export const remainingOf = (r: OutRow) => r.qty_out - settledSum(r);

export async function readOut(db: D1Database, orgId: string, eventId: string, cid: string, from: string, state: string): Promise<OutRow | null> {
  return db.prepare(`SELECT qty_out, qty_used, qty_returned_new, qty_returned_used, qty_disposed, qty_lost
    FROM event_consumable_out WHERE org_id = ? AND event_id = ? AND consumable_id = ? AND from_loc = ? AND state = ?`)
    .bind(orgId, eventId, cid, from, state).first<OutRow>();
}

export async function nextEventItemId(db: D1Database, orgId: string): Promise<string> {
  const rows = await db.prepare(`SELECT id FROM event_items WHERE org_id = ? AND id GLOB 'EI-[0-9]*'`).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  return `EI-${String(max + 1).padStart(4, '0')}`;
}

// event_items の消耗品行の quantity を、そのイベントの持ち出し合計に合わせる（行が無ければ作る）
export function syncEventItemStmts(db: D1Database, orgId: string, eventId: string, cid: string, newItemId: string) {
  const sum = `(SELECT COALESCE(SUM(qty_out), 0) FROM event_consumable_out WHERE org_id = ? AND event_id = ? AND consumable_id = ?)`;
  return [
    db.prepare(`
      INSERT INTO event_items (id, org_id, event_id, item_type, item_id, quantity)
      SELECT ?, ?, ?, 'consumable', ?, ${sum}
      WHERE NOT EXISTS (SELECT 1 FROM event_items WHERE org_id = ? AND event_id = ? AND item_type = 'consumable' AND item_id = ?)
    `).bind(newItemId, orgId, eventId, cid, orgId, eventId, cid, orgId, eventId, cid),
    db.prepare(`UPDATE event_items SET quantity = ${sum} WHERE org_id = ? AND event_id = ? AND item_type = 'consumable' AND item_id = ?`)
      .bind(orgId, eventId, cid, orgId, eventId, cid),
  ];
}

export async function eventOpen(db: D1Database, orgId: string, eventId: string): Promise<boolean> {
  return !!(await db.prepare('SELECT id FROM events WHERE id = ? AND org_id = ? AND archived_at IS NULL').bind(eventId, orgId).first());
}

// 性質の変更に伴う在庫の読み替え（single/durable → multi: 数量を新品へ、multi → それ以外: 新品+使用済みを数量へ）
export function conversionKind(from: Usage, to: Usage): 'to_multi' | 'from_multi' | null {
  if (from === to) return null;
  if (to === 'multi') return 'to_multi';
  if (from === 'multi') return 'from_multi';
  return null;
}
export function convertStock(kind: 'to_multi' | 'from_multi', s: StockRow): StockRow {
  return kind === 'to_multi'
    ? { quantity: 0, qty_new: s.qty_new + s.quantity, qty_used: s.qty_used, qty_disposed: s.qty_disposed }
    : { quantity: s.quantity + s.qty_new + s.qty_used, qty_new: 0, qty_used: 0, qty_disposed: s.qty_disposed };
}
