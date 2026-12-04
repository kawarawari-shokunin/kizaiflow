import { Hono } from 'hono';
import type { AppType } from '../types';

export const locationsRouter = new Hono<AppType>();

locationsRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(
    'SELECT * FROM locations WHERE org_id = ? AND archived_at IS NULL ORDER BY name'
  ).bind(orgId).all();
  return c.json(rows.results);
});

// ===== 拠点の状況（外部拠点の一覧・詳細） =====
type CpProgress = {
  id: string; event_id: string; event_name: string; name: string; loc_id: string; direction: string;
  order_num: number; date: string; schedule_label: string | null;
  total: number; done: number; pendingItemIds: string[];
};

const CHUNK = 50;
async function inChunks<T>(ids: string[], fn: (part: string[]) => Promise<T[]>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) out.push(...await fn(ids.slice(i, i + CHUNK)));
  return out;
}

// 進行中イベントの、拠点が設定されたCPごとの進捗（skip_cps を分母から除外）
async function loadCpProgress(db: D1Database, orgId: string, locIds: Set<string> | null, eventId: string | null): Promise<CpProgress[]> {
  const evFilter = eventId ? ' AND cp.event_id = ?' : '';
  const cpRes = await db.prepare(`
    SELECT cp.id, cp.event_id, e.name AS event_name, cp.name, cp.loc_id, cp.direction, cp.order_num,
           s.date, s.label AS schedule_label
    FROM event_checkpoints cp
    JOIN events e ON e.id = cp.event_id AND e.org_id = cp.org_id AND e.archived_at IS NULL
    JOIN event_schedules s ON s.id = cp.schedule_id AND s.org_id = cp.org_id
    WHERE cp.org_id = ? AND cp.loc_id IS NOT NULL AND cp.loc_id != ''${evFilter}
  `).bind(...(eventId ? [orgId, eventId] : [orgId])).all<any>();
  const cps = cpRes.results.filter(r => !locIds || locIds.has(r.loc_id));
  if (cps.length === 0) return [];

  const evIds = new Set(cps.map(r => r.event_id as string));
  const [itemRes, chkRes] = await Promise.all([
    db.prepare(`
      SELECT id, event_id, item_id, skip_cps FROM event_items
      WHERE org_id = ? AND item_type = 'equipment' AND item_id IS NOT NULL
        AND event_id IN (SELECT id FROM events WHERE org_id = ? AND archived_at IS NULL)
    `).bind(orgId, orgId).all<{ id: string; event_id: string; item_id: string; skip_cps: string | null }>(),
    db.prepare(`
      SELECT event_id, event_item_id, checkpoint_id FROM check_status
      WHERE org_id = ? AND checked = 1
        AND event_id IN (SELECT id FROM events WHERE org_id = ? AND archived_at IS NULL)
    `).bind(orgId, orgId).all<{ event_id: string; event_item_id: string; checkpoint_id: string }>(),
  ]);

  const itemsByEvent = new Map<string, { id: string; item_id: string; skip: Set<string> }[]>();
  for (const it of itemRes.results) {
    if (!evIds.has(it.event_id)) continue;
    let skip = new Set<string>();
    if (it.skip_cps) { try { skip = new Set(JSON.parse(it.skip_cps)); } catch { /* 不正なJSONはスキップなし扱い */ } }
    const list = itemsByEvent.get(it.event_id) ?? [];
    list.push({ id: it.id, item_id: it.item_id, skip });
    itemsByEvent.set(it.event_id, list);
  }
  const checked = new Set(chkRes.results.map(r => `${r.event_item_id}|${r.checkpoint_id}`));

  return cps.map(cp => {
    const items = (itemsByEvent.get(cp.event_id) ?? []).filter(it => !it.skip.has(cp.id));
    const pending = items.filter(it => !checked.has(`${it.id}|${cp.id}`));
    return {
      id: cp.id, event_id: cp.event_id, event_name: cp.event_name, name: cp.name, loc_id: cp.loc_id,
      direction: cp.direction ?? '', order_num: cp.order_num ?? 0, date: cp.date ?? '', schedule_label: cp.schedule_label,
      total: items.length, done: items.length - pending.length, pendingItemIds: pending.map(it => it.item_id),
    };
  });
}

const byDate = (a: CpProgress, b: CpProgress) =>
  (a.date || '9999').localeCompare(b.date || '9999') || a.order_num - b.order_num;

// 外部拠点ごとの状況一覧。?type=venue（既定）/ ?ids=A,B,C（種別を問わず指定）/ ?event=EV-001（そのイベントのCPがある拠点のみ）
locationsRouter.get('/overview', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const eventId = c.req.query('event') || null;
  const ids = (c.req.query('ids') || '').split(',').map(s => s.trim()).filter(Boolean);

  const locRes = ids.length
    ? await inChunks(ids, part => db.prepare(
        `SELECT id, name, type FROM locations WHERE org_id = ? AND archived_at IS NULL AND id IN (${part.map(() => '?').join(',')})`
      ).bind(orgId, ...part).all<{ id: string; name: string; type: string }>().then(r => r.results))
    : (await db.prepare(
        'SELECT id, name, type FROM locations WHERE org_id = ? AND type = ? AND archived_at IS NULL ORDER BY name'
      ).bind(orgId, c.req.query('type') || 'venue').all<{ id: string; name: string; type: string }>()).results;
  if (ids.length) locRes.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  if (locRes.length === 0) return c.json([]);

  const locIds = new Set(locRes.map(l => l.id));
  const [stock, cps, recentRes] = await Promise.all([
    db.prepare(`
      SELECT current_loc, COUNT(*) AS total,
             SUM(CASE WHEN status = '在庫' THEN 1 ELSE 0 END) AS in_stock,
             SUM(CASE WHEN status = '移動中' THEN 1 ELSE 0 END) AS in_transit,
             SUM(CASE WHEN inop = 1 THEN 1 ELSE 0 END) AS inop
      FROM equipment WHERE org_id = ? AND archived_at IS NULL AND current_loc IS NOT NULL AND current_loc != ''
      GROUP BY current_loc
    `).bind(orgId).all<{ current_loc: string; total: number; in_stock: number; in_transit: number; inop: number }>(),
    loadCpProgress(db, orgId, locIds, eventId),
    // 拠点ごとの直近3件（出納ログの loc は拠点名または拠点ID）
    db.prepare(`
      SELECT ts, eq_id, eq_name, action, loc, operator FROM (
        SELECT ts, eq_id, eq_name, action, loc, operator,
               ROW_NUMBER() OVER (PARTITION BY loc ORDER BY ts DESC) AS rn
        FROM movement_log WHERE org_id = ? AND archived = 0 AND loc IS NOT NULL AND loc != ''
      ) WHERE rn <= 3
    `).bind(orgId).all<{ ts: string; eq_id: string; eq_name: string; action: string; loc: string; operator: string }>(),
  ]);
  const stockMap = new Map(stock.results.map(r => [r.current_loc, r]));
  const recentByLoc = new Map<string, typeof recentRes.results>();
  for (const l of locRes) {
    const rows = recentRes.results.filter(m => m.loc === l.id || m.loc === l.name);
    recentByLoc.set(l.id, rows.sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 3));
  }

  const out = locRes.map(l => {
    const st = stockMap.get(l.id);
    const mine = cps.filter(cp => cp.loc_id === l.id);
    const sum = (dir: string) => mine.filter(cp => cp.direction === dir).reduce(
      (a, cp) => ({ waiting: a.waiting + (cp.total - cp.done), done: a.done + cp.done }), { waiting: 0, done: 0 });
    const next = mine.filter(cp => cp.total > 0 && cp.done < cp.total).sort(byDate)[0];
    const events = [...new Map(mine.map(cp => [cp.event_id, { id: cp.event_id, name: cp.event_name }])).values()];
    return {
      id: l.id, name: l.name, type: l.type,
      here: { total: st?.total ?? 0, inStock: st?.in_stock ?? 0, inTransit: st?.in_transit ?? 0, inop: st?.inop ?? 0 },
      incoming: sum('着'), outgoing: sum('発'),
      nextCp: next ? {
        event_id: next.event_id, event_name: next.event_name, cp_id: next.id, name: next.name,
        direction: next.direction, date: next.date, done: next.done, total: next.total,
      } : null,
      events,
      recent: (recentByLoc.get(l.id) ?? []).map(m => ({ ts: m.ts, eq_id: m.eq_id, eq_name: m.eq_name, action: m.action, operator: m.operator })),
    };
  });
  return c.json(eventId ? out.filter(l => l.events.length > 0) : out);
});

// 拠点の詳細: ここにある機材・予定CP（進捗と未チェック）・最近の動き
locationsRouter.get('/:id/detail', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const db = c.env.DB;

  const location = await db.prepare(
    'SELECT * FROM locations WHERE id = ? AND org_id = ? AND archived_at IS NULL'
  ).bind(id, orgId).first<{ id: string; name: string; type: string }>();
  if (!location) return c.json({ error: 'not found' }, 404);

  const [eq, cps, mov] = await Promise.all([
    db.prepare(`
      SELECT id, name, category, status, inop, parent_id FROM equipment
      WHERE org_id = ? AND current_loc = ? AND archived_at IS NULL ORDER BY name
    `).bind(orgId, id).all(),
    loadCpProgress(db, orgId, new Set([id]), null),
    db.prepare(`
      SELECT ts, eq_id, eq_name, action, loc, cp_id, operator FROM movement_log
      WHERE org_id = ? AND archived = 0 AND (loc = ? OR loc = ?) ORDER BY ts DESC LIMIT 20
    `).bind(orgId, location.name, id).all(),
  ]);

  cps.sort(byDate);
  const pendingIds = [...new Set(cps.flatMap(cp => cp.pendingItemIds.slice(0, 30)))];
  const names = await inChunks(pendingIds, part => db.prepare(
    `SELECT id, name FROM equipment WHERE org_id = ? AND id IN (${part.map(() => '?').join(',')})`
  ).bind(orgId, ...part).all<{ id: string; name: string }>().then(r => r.results));
  const nameMap = new Map(names.map(n => [n.id, n.name]));

  const schedule = cps.map(cp => ({
    event_id: cp.event_id, event_name: cp.event_name, cp_id: cp.id, cp_name: cp.name, direction: cp.direction,
    date: cp.date, schedule_label: cp.schedule_label, done: cp.done, total: cp.total,
    pending: cp.pendingItemIds.slice(0, 30).map(item_id => ({ item_id, name: nameMap.get(item_id) ?? item_id })),
  }));

  return c.json({ location, equipment: eq.results, schedule, movements: mov.results });
});

// CSV取り込み（1リクエスト最大500行）
const LOC_TYPE_SET = new Set(['permanent', 'venue', 'vehicle', 'cart', 'storage']);
const LOC_TYPE_JP: Record<string, string> = {
  '部室': 'permanent', '倉庫': 'permanent', '部室・倉庫': 'permanent',
  '臨時': 'venue', '会場': 'venue', '外部': 'venue', 'ホテル': 'venue',
  '機材車': 'vehicle', '車両': 'vehicle', '台車': 'cart', '収納': 'storage', '棚': 'storage',
};

locationsRouter.post('/import', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>().catch(() => null);
  const rows: any[] = body?.rows;
  if (!Array.isArray(rows) || rows.length === 0) return c.json({ error: 'rows required' }, 400);
  if (rows.length > 500) return c.json({ error: 'too many rows (max 500)' }, 400);
  const update = body.on_duplicate === 'update';
  const db = c.env.DB;

  const idRes = await db.prepare('SELECT id FROM locations WHERE org_id = ?').bind(orgId).all<{ id: string }>();
  const existing = new Set(idRes.results.map(r => r.id));
  const used = new Set(existing);
  let seq = 0;
  for (const id of [...used, ...rows.map(r => String(r?.id ?? '').trim())]) {
    const m = /^LOC-(\d+)$/.exec(id);
    if (m && Number(m[1]) > seq) seq = Number(m[1]);
  }

  const errors: { row: number; message: string }[] = [];
  const warnings: { row: number; message: string }[] = [];
  const stmts: D1PreparedStatement[] = [];
  const seen = new Set<string>();
  let created = 0, updated = 0, skipped = 0;
  const str = (v: any) => String(v ?? '').trim();

  rows.forEach((r, i) => {
    const row = Number.isFinite(r?._row) ? Number(r._row) : i + 1;
    const name = str(r?.name);
    if (!name) { errors.push({ row, message: '拠点名がありません' }); return; }
    let id = str(r.id);
    if (id && !/^[A-Za-z0-9._-]{1,64}$/.test(id)) { errors.push({ row, message: `IDが不正です: ${id}` }); return; }

    const rawType = str(r.type);
    let type = LOC_TYPE_SET.has(rawType) ? rawType : LOC_TYPE_JP[rawType];
    if (!type) { warnings.push({ row, message: `種別「${rawType}」は不明なため部室・倉庫にしました` }); type = 'permanent'; }

    let isUpdate = false;
    if (id) {
      if (seen.has(id)) { errors.push({ row, message: `ファイル内でIDが重複しています: ${id}` }); return; }
      seen.add(id);
      if (existing.has(id)) {
        if (!update) { skipped++; return; }
        isUpdate = true;
      } else {
        used.add(id);
      }
    } else {
      do { seq++; id = `LOC-${String(seq).padStart(3, '0')}`; } while (used.has(id));
      used.add(id);
    }

    const barcode = str(r.barcode) || id;
    if (isUpdate) {
      stmts.push(db.prepare('UPDATE locations SET name = ?, type = ?, barcode = ?, note = ?, archived_at = NULL WHERE id = ? AND org_id = ?')
        .bind(name, type, barcode, str(r.note), id, orgId));
      updated++;
    } else {
      stmts.push(db.prepare('INSERT INTO locations (id, org_id, name, type, barcode, note) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(id, orgId, name, type, barcode, str(r.note)));
      created++;
    }
  });

  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  if (created + updated > 0) {
    await db.prepare(
      'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(orgId, new Date().toISOString(), '', 'CSV取り込み', '取込', '', str(body.operator), `拠点 作成${created}/更新${updated}/スキップ${skipped}`).run();
  }
  return c.json({ created, updated, skipped, errors, warnings });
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
    'UPDATE locations SET archived_at = ? WHERE id = ? AND org_id = ?'
  ).bind(new Date().toISOString(), id, orgId).run();
  return c.json({ ok: true });
});
