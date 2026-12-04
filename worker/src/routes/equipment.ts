import { Hono, type Context } from 'hono';
import type { AppType } from '../types';
import { loadCp, buildMoveStatements } from '../lib/cp-effects';
import { checkCpCompletion } from '../lib/notify';
import { getVehicle, buildLoadStatements, type LoadResult } from '../lib/vehicle-load';
import { getContainer, selectIn, buildPack, buildUnpack, type Eq, type Ref } from '../lib/packing';

export const equipmentRouter = new Hono<AppType>();

const CATEGORY_PREFIX: Record<string, string> = {
  'マイク': 'MIC', 'ケーブル': 'CAB', 'アンプ': 'AMP',
  'スピーカー': 'SPK', 'ミキサー': 'MXR', 'プレーヤー': 'PLY',
  'レコーダー': 'REC', 'カメラ': 'CAM', 'ライト': 'LGT',
  'スタンド': 'STD', 'コンテナ': 'CON', '機材': 'EQP',
};

function eqPrefix(category?: string, connA?: string, connB?: string, length?: string): string {
  if (category === 'ケーブル' && connA && connB && length) return connA + connB + length;
  return CATEGORY_PREFIX[category || ''] || 'EQP';
}

async function genEqId(db: D1Database, orgId: string, category: string, connA?: string, connB?: string, length?: string): Promise<string> {
  const prefix = eqPrefix(category, connA, connB, length);
  const rows = await db.prepare(
    `SELECT id FROM equipment WHERE org_id = ? AND id GLOB ?`
  ).bind(orgId, prefix + '-*').all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  return `${prefix}-${String(max + 1).padStart(3, '0')}`;
}

// 一覧
equipmentRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const includeArchived = c.req.query('archived') === '1';
  const search = c.req.query('q') || '';

  let sql = `SELECT * FROM equipment WHERE org_id = ?`;
  const params: any[] = [orgId];

  if (!includeArchived) { sql += ` AND archived_at IS NULL`; }
  if (search) { sql += ` AND (name LIKE ? OR id LIKE ? OR model_no LIKE ?)`; params.push(`%${search}%`, `%${search}%`, `%${search}%`); }
  sql += ` ORDER BY id`;

  const rows = await c.env.DB.prepare(sql).bind(...params).all();
  return c.json(rows.results);
});

// 登録
equipmentRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const db = c.env.DB;

  if (!body.name || !String(body.name).trim()) return c.json({ error: 'name required' }, 400);
  const { cable_conn_a: ca, cable_conn_b: cb, cable_length: cl } = body;
  if (body.category === 'ケーブル' && ca && cb && cl &&
      !(/^[A-Za-z]$/.test(ca) && /^[A-Za-z]$/.test(cb) && /^[0-9A-F]$/.test(cl))) {
    return c.json({ error: 'invalid cable code' }, 400);
  }

  const now = new Date().toISOString();
  const homeLoc = body.home_loc || body.current_loc || '';
  let id = '';
  for (let attempt = 0; ; attempt++) {
    id = await genEqId(db, orgId, body.category, ca, cb, cl);
    try {
      await db.prepare(`
        INSERT INTO equipment (id, org_id, barcode, name, category, tags, model_no, home_loc, current_loc, status, note, inop, parent_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        id, orgId, body.barcode || id, body.name, body.category || '',
        body.tags || '', body.model_no || '',
        homeLoc, body.current_loc || homeLoc,
        '在庫', body.note || '', body.inop ? 1 : 0, body.parent_id || '', now
      ).run();
      break;
    } catch (e: any) {
      // 同時登録で番号が重なったら採番し直す
      if (attempt >= 2 || !String(e?.message || e).includes('UNIQUE')) throw e;
    }
  }

  // 出納ログ
  await db.prepare(
    'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).bind(orgId, now, id, body.name, '登録', homeLoc, body.operator || '').run();

  return c.json({ id });
});

// CSV取り込み（1リクエスト最大500行。クライアントが分割して送る）
const MAX_IMPORT_ROWS = 500;
const ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const str0 = (v: any) => String(v ?? '').trim();
const isTrue = (v: any) => v === true || v === 1 || ['1', 'true', 'yes', 'はい', '○'].includes(String(v ?? '').trim().toLowerCase());

equipmentRouter.post('/import', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>().catch(() => null);
  const rows: any[] = body?.rows;
  if (!Array.isArray(rows) || rows.length === 0) return c.json({ error: 'rows required' }, 400);
  if (rows.length > MAX_IMPORT_ROWS) return c.json({ error: `too many rows (max ${MAX_IMPORT_ROWS})` }, 400);
  const keepIds = body.keep_ids !== false;
  const update = body.on_duplicate === 'update';
  const db = c.env.DB;

  const [idRes, locRes] = await db.batch([
    db.prepare('SELECT id FROM equipment WHERE org_id = ?').bind(orgId),
    db.prepare('SELECT id FROM locations WHERE org_id = ?').bind(orgId),
  ]);
  const existing = new Set((idRes.results as any[]).map(r => r.id as string));
  const locs = new Set((locRes.results as any[]).map(r => r.id as string));
  const fileIds = new Set(rows.map(r => String(r?.id ?? '').trim()).filter(Boolean));

  const used = new Set(existing);
  const seqMax = new Map<string, number>();
  const nextId = (prefix: string): string => {
    if (!seqMax.has(prefix)) {
      let max = 0;
      for (const id of used) {
        if (!id.startsWith(prefix + '-')) continue;
        const n = parseInt(id.slice(prefix.length + 1), 10);
        if (!isNaN(n) && n > max) max = n;
      }
      seqMax.set(prefix, max);
    }
    const n = seqMax.get(prefix)! + 1;
    seqMax.set(prefix, n);
    const id = `${prefix}-${String(n).padStart(3, '0')}`;
    used.add(id);
    return id;
  };

  const errors: { row: number; message: string }[] = [];
  const warnings: { row: number; message: string }[] = [];
  const stmts: D1PreparedStatement[] = [];
  const seen = new Set<string>();
  let created = 0, updated = 0, skipped = 0;
  const now = new Date().toISOString();

  rows.forEach((r, i) => {
    const row = Number.isFinite(r?._row) ? Number(r._row) : i + 1;
    const fail = (message: string) => { errors.push({ row, message }); };
    const str = (v: any) => String(v ?? '').trim();

    const name = str(r?.name);
    if (!name) return fail('機材名がありません');
    let id = keepIds ? str(r.id) : '';
    if (id && !ID_RE.test(id)) return fail(`IDが不正です: ${id}`);
    const home = str(r.home_loc), cur = str(r.current_loc);
    if (home && !locs.has(home)) return fail(`存在しない拠点ID（定置場所）: ${home}`);
    if (cur && !locs.has(cur)) return fail(`存在しない拠点ID（現在地）: ${cur}`);

    let isUpdate = false;
    if (id) {
      if (seen.has(id)) return fail(`ファイル内でIDが重複しています: ${id}`);
      seen.add(id);
      if (existing.has(id)) {
        if (!update) { skipped++; return; }
        isUpdate = true;
      } else {
        used.add(id);
      }
    } else {
      id = nextId(eqPrefix(str(r.category)));
    }

    let parent = str(r.parent_id);
    if (parent && !existing.has(parent) && !fileIds.has(parent)) {
      warnings.push({ row, message: `親コンテナID ${parent} が見つからないため空にしました` });
      parent = '';
    }
    const t = Date.parse(str(r.created_at));
    const createdAt = Number.isNaN(t) ? null : new Date(t).toISOString();
    const status = ['移動中', '貸出中'].includes(str(r.status)) ? str(r.status) : '在庫';
    const vals = [
      str(r.barcode) || id, name, str(r.category), str(r.tags), str(r.model_no),
      home, cur, status, str(r.note), isTrue(r.inop) ? 1 : 0, parent,
    ];

    if (isUpdate) {
      stmts.push(db.prepare(`
        UPDATE equipment SET barcode = ?, name = ?, category = ?, tags = ?, model_no = ?, home_loc = ?, current_loc = ?,
          status = ?, note = ?, inop = ?, parent_id = ?, created_at = COALESCE(?, created_at), archived_at = NULL
        WHERE id = ? AND org_id = ?
      `).bind(...vals, createdAt, id, orgId));
      updated++;
    } else {
      stmts.push(db.prepare(`
        INSERT INTO equipment (id, org_id, barcode, name, category, tags, model_no, home_loc, current_loc, status, note, inop, parent_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(id, orgId, ...vals, createdAt || now));
      created++;
    }
  });

  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  if (created + updated > 0) {
    await db.prepare(
      'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(orgId, now, '', 'CSV取り込み', '取込', '', str0(body.operator), `機材 作成${created}/更新${updated}/スキップ${skipped}`).run();
  }
  return c.json({ created, updated, skipped, errors, warnings });
});

// 更新
equipmentRouter.put('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const fields: string[] = [];
  const values: any[] = [];
  const updatable = ['name', 'category', 'tags', 'model_no', 'home_loc', 'current_loc', 'status', 'note', 'inop', 'parent_id', 'barcode'];
  updatable.forEach(f => {
    if (f in body) { fields.push(`${f} = ?`); values.push(f === 'inop' ? (body[f] ? 1 : 0) : body[f]); }
  });
  if (fields.length === 0) return c.json({ ok: true });

  values.push(id, orgId);
  await db.prepare(`UPDATE equipment SET ${fields.join(', ')} WHERE id = ? AND org_id = ?`).bind(...values).run();

  // 現在地が変わった場合はログ記録
  if ('current_loc' in body) {
    const eq = await db.prepare('SELECT name FROM equipment WHERE id = ? AND org_id = ?').bind(id, orgId).first<{ name: string }>();
    await db.prepare(
      'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(orgId, new Date().toISOString(), id, eq?.name || '', '移動', body.current_loc, body.operator || '', body.note || '').run();
  }

  return c.json({ ok: true });
});

// 論理削除
equipmentRouter.delete('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  await c.env.DB.prepare(
    'UPDATE equipment SET archived_at = ? WHERE id = ? AND org_id = ?'
  ).bind(new Date().toISOString(), id, orgId).run();
  return c.json({ ok: true });
});

// 復元
equipmentRouter.post('/:id/restore', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  await c.env.DB.prepare(
    'UPDATE equipment SET archived_at = NULL WHERE id = ? AND org_id = ?'
  ).bind(id, orgId).run();
  return c.json({ ok: true });
});

// ===== 梱包・開封・照合（lib/packing.ts） =====
const PACK_ERRORS: Record<string, [string, 400 | 404]> = {
  not_found: ['not found', 404],
  archived: ['not found', 404],
  self: ['cannot pack into itself', 400],
  circular: ['circular reference', 400],
  too_deep: ['container nesting too deep', 400],
};

type ContainerCtx = Context<AppType>;
async function loadContainer(c: ContainerCtx, id: string): Promise<{ container: Eq } | { res: Response }> {
  const container = await getContainer(c.env.DB, c.get('orgId') as string, id);
  if (!container) return { res: c.json({ error: 'container not found' }, 404) };
  if (container.category !== 'コンテナ') return { res: c.json({ error: 'not a container' }, 400) };
  return { container };
}
const readBody = async (c: ContainerCtx): Promise<any> => c.req.json().catch(() => ({}));
const EQ_COLS = 'id, name, category, model_no, status, inop, note, barcode, parent_id';

// コンテナに入れる
equipmentRouter.post('/:id/pack', async (c) => {
  const orgId = c.get('orgId') as string;
  const itemId = c.req.param('id');
  const { container_id, operator } = await readBody(c);
  const r = await loadContainer(c, container_id);
  if ('res' in r) return r.res;

  const { stmts, packed, already, skipped } = await buildPack(c.env.DB, orgId, r.container, [itemId], operator || '', new Date().toISOString());
  if (skipped.length) {
    const [msg, status] = PACK_ERRORS[skipped[0].reason];
    return c.json({ error: msg, reason: skipped[0].reason }, status);
  }
  if (stmts.length) await c.env.DB.batch(stmts);
  return c.json({ ok: true, ...(already.length ? { already: true } : {}), ...(packed[0]?.moved_from ? { moved_from: packed[0].moved_from } : {}) });
});

// コンテナから取り出す
equipmentRouter.post('/:id/unpack', async (c) => {
  const orgId = c.get('orgId') as string;
  const itemId = c.req.param('id');
  const { operator } = await readBody(c);

  const { stmts, unpacked, skipped } = await buildUnpack(c.env.DB, orgId, [itemId], operator || '', new Date().toISOString());
  if (skipped.length) {
    return skipped[0].reason === 'not_found' ? c.json({ error: 'not found' }, 404) : c.json({ error: 'not in a container' }, 400);
  }
  await c.env.DB.batch(stmts);
  return c.json({ ok: true, from: unpacked[0].from });
});

// コンテナ直下の中身をすべて取り出す
equipmentRouter.post('/:id/unpack-all', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const { to_loc, operator } = await readBody(c);
  const r = await loadContainer(c, c.req.param('id'));
  if ('res' in r) return r.res;

  let toLoc: Ref | null = null;
  if (to_loc) {
    toLoc = await db.prepare('SELECT id, name FROM locations WHERE id = ? AND org_id = ? AND archived_at IS NULL')
      .bind(to_loc, orgId).first<Ref>();
    if (!toLoc) return c.json({ error: 'invalid to_loc' }, 400);
  }
  const kids = await db.prepare('SELECT id FROM equipment WHERE org_id = ? AND parent_id = ? AND archived_at IS NULL ORDER BY id')
    .bind(orgId, r.container.id).all<{ id: string }>();
  if (!kids.results.length) return c.json({ ok: true, count: 0, items: [] });

  const { stmts, unpacked } = await buildUnpack(db, orgId, kids.results.map(k => k.id), operator || '', new Date().toISOString(),
    { containerId: r.container.id, toLoc });
  if (stmts.length) await db.batch(stmts);
  return c.json({ ok: true, count: unpacked.length, items: unpacked });
});

// コンテナごとの件数サマリー（管理画面の一覧用。/:id より前に定義）
equipmentRouter.get('/containers/summary', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const [conts, kids, std] = await db.batch([
    db.prepare(`SELECT id, name, current_loc FROM equipment WHERE org_id = ? AND category = 'コンテナ' AND archived_at IS NULL ORDER BY id`).bind(orgId),
    db.prepare(`SELECT parent_id, id FROM equipment WHERE org_id = ? AND archived_at IS NULL AND parent_id IS NOT NULL AND parent_id <> ''`).bind(orgId),
    db.prepare('SELECT container_id, item_id FROM container_standard WHERE org_id = ?').bind(orgId),
  ]);
  const contents = new Map<string, Set<string>>();
  for (const k of kids.results as any[]) (contents.get(k.parent_id) ?? contents.set(k.parent_id, new Set()).get(k.parent_id)!).add(k.id);
  const standard = new Map<string, Set<string>>();
  for (const k of std.results as any[]) (standard.get(k.container_id) ?? standard.set(k.container_id, new Set()).get(k.container_id)!).add(k.item_id);

  return c.json((conts.results as any[]).map(ct => {
    const have = contents.get(ct.id) ?? new Set<string>();
    const want = standard.get(ct.id);
    return {
      id: ct.id, name: ct.name, current_loc: ct.current_loc, items: have.size,
      has_standard: !!want?.size, standard_count: want?.size ?? 0,
      missing: want ? [...want].filter(i => !have.has(i)).length : 0,
      extra: want?.size ? [...have].filter(i => !want.has(i)).length : 0,
    };
  }));
});

// コンテナの中身（直下。?deep=1 で子孫を階層順に平坦化して depth・path を付ける）
equipmentRouter.get('/:id/contents', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const container = await db.prepare(
    'SELECT id, name, category, current_loc FROM equipment WHERE id = ? AND org_id = ? AND archived_at IS NULL'
  ).bind(c.req.param('id'), orgId).first<Ref & { category: string; current_loc: string | null }>();
  if (!container) return c.json({ error: 'not found' }, 404);

  const deep = c.req.query('deep') === '1';
  type Row = Ref & { category: string | null; parent_id: string };
  const children = new Map<string, Row[]>();
  const all: Row[] = [];
  let frontier = [container.id];
  for (let level = 0; frontier.length && level < (deep ? 10 : 1); level++) {
    const kids = await selectIn<Row>(db, orgId,
      ph => `SELECT ${EQ_COLS} FROM equipment WHERE org_id = ? AND archived_at IS NULL AND parent_id IN (${ph}) ORDER BY id`, frontier);
    const fresh = kids.filter(k => k.id !== container.id && !all.some(a => a.id === k.id));
    for (const k of fresh) (children.get(k.parent_id) ?? children.set(k.parent_id, []).get(k.parent_id)!).push(k);
    all.push(...fresh);
    frontier = fresh.filter(k => k.category === 'コンテナ').map(k => k.id);
  }
  const counts = new Map(
    (await selectIn<{ parent_id: string; n: number }>(db, orgId,
      ph => `SELECT parent_id, COUNT(*) AS n FROM equipment WHERE org_id = ? AND archived_at IS NULL AND parent_id IN (${ph}) GROUP BY parent_id`,
      all.map(a => a.id))).map(r => [r.parent_id, r.n]),
  );

  const items: any[] = [];
  const walk = (parentId: string, depth: number, path: string[]) => {
    for (const k of children.get(parentId) ?? []) {
      items.push({ ...k, children_count: counts.get(k.id) ?? 0, ...(deep ? { depth, path } : {}) });
      if (deep) walk(k.id, depth + 1, [...path, k.name]);
    }
  };
  walk(container.id, 1, []);
  return c.json({ container, items });
});

// 標準の中身（そのコンテナに本来入れる機材の集合）
equipmentRouter.get('/:id/standard', async (c) => {
  const orgId = c.get('orgId') as string;
  const r = await loadContainer(c, c.req.param('id'));
  if ('res' in r) return r.res;
  const rows = await c.env.DB.prepare(`
    SELECT cs.item_id AS id, e.name AS name, (e.id IS NOT NULL AND e.archived_at IS NULL) AS ex
    FROM container_standard cs LEFT JOIN equipment e ON e.id = cs.item_id AND e.org_id = cs.org_id
    WHERE cs.org_id = ? AND cs.container_id = ? ORDER BY cs.item_id
  `).bind(orgId, r.container.id).all<{ id: string; name: string | null; ex: number }>();
  return c.json({ has_standard: rows.results.length > 0, items: rows.results.map(x => ({ id: x.id, name: x.name || '', exists: !!x.ex })) });
});

equipmentRouter.put('/:id/standard', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const { item_ids } = await readBody(c);
  const r = await loadContainer(c, c.req.param('id'));
  if ('res' in r) return r.res;
  if (!Array.isArray(item_ids) || item_ids.length > 500) return c.json({ error: 'item_ids must be an array (max 500)' }, 400);

  const wanted = [...new Set(item_ids.filter((i: unknown): i is string => typeof i === 'string' && !!i && i !== r.container.id))];
  const found = new Set((await selectIn<{ id: string }>(db, orgId,
    ph => `SELECT id FROM equipment WHERE org_id = ? AND archived_at IS NULL AND id IN (${ph})`, wanted)).map(x => x.id));
  const ids = wanted.filter(i => found.has(i));
  await db.batch([
    db.prepare('DELETE FROM container_standard WHERE org_id = ? AND container_id = ?').bind(orgId, r.container.id),
    ...ids.map(i => db.prepare('INSERT OR IGNORE INTO container_standard (org_id, container_id, item_id) VALUES (?, ?, ?)').bind(orgId, r.container.id, i)),
  ]);
  return c.json({ ok: true, count: ids.length, ignored: wanted.filter(i => !found.has(i)) });
});

equipmentRouter.post('/:id/standard/from-current', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const r = await loadContainer(c, c.req.param('id'));
  if ('res' in r) return r.res;
  const [, , cnt] = await db.batch([
    db.prepare('DELETE FROM container_standard WHERE org_id = ? AND container_id = ?').bind(orgId, r.container.id),
    db.prepare(`INSERT INTO container_standard (org_id, container_id, item_id)
                SELECT org_id, ?, id FROM equipment WHERE org_id = ? AND parent_id = ? AND archived_at IS NULL`).bind(r.container.id, orgId, r.container.id),
    db.prepare('SELECT COUNT(*) AS n FROM container_standard WHERE org_id = ? AND container_id = ?').bind(orgId, r.container.id),
  ]);
  return c.json({ ok: true, count: (cnt.results[0] as any)?.n ?? 0 });
});

// 記録上の中身と標準の差
equipmentRouter.get('/:id/verify', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const r = await loadContainer(c, c.req.param('id'));
  if ('res' in r) return r.res;
  const [contentsRes, stdRes] = await db.batch([
    db.prepare(`SELECT ${EQ_COLS} FROM equipment WHERE org_id = ? AND parent_id = ? AND archived_at IS NULL ORDER BY id`).bind(orgId, r.container.id),
    db.prepare(`
      SELECT cs.item_id AS id, e.name AS name, e.category AS category, e.model_no AS model_no,
             (e.id IS NOT NULL AND e.archived_at IS NULL) AS ex
      FROM container_standard cs LEFT JOIN equipment e ON e.id = cs.item_id AND e.org_id = cs.org_id
      WHERE cs.org_id = ? AND cs.container_id = ? ORDER BY cs.item_id`).bind(orgId, r.container.id),
  ]);
  const contents = contentsRes.results as any[];
  const standard = (stdRes.results as any[]).map(x => ({ id: x.id, name: x.name || '', category: x.category, model_no: x.model_no, exists: !!x.ex }));
  const hasStd = standard.length > 0;
  const have = new Set(contents.map(x => x.id));
  const want = new Set(standard.map(x => x.id));
  return c.json({
    container: { id: r.container.id, name: r.container.name, current_loc: r.container.current_loc },
    has_standard: hasStd,
    contents,
    standard: hasStd ? standard : null,
    missing: hasStd ? standard.filter(x => !have.has(x.id)) : [],
    extra: hasStd ? contents.filter(x => !want.has(x.id)) : [],
  });
});

// 照合結果の適用（add=梱包、remove=開封）
equipmentRouter.post('/:id/reconcile', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const body = await readBody(c);
  const r = await loadContainer(c, c.req.param('id'));
  if ('res' in r) return r.res;
  const add: string[] = Array.isArray(body.add) ? body.add : [];
  const remove: string[] = Array.isArray(body.remove) ? body.remove : [];
  if (add.length > 200 || remove.length > 200) return c.json({ error: 'too many ids (max 200 each)' }, 400);

  const now = new Date().toISOString();
  const operator = body.operator || '';
  const note = '照合で修正';
  const conflict = new Set(add.filter(i => remove.includes(i)));
  const un = await buildUnpack(db, orgId, remove.filter(i => !conflict.has(i)), operator, now, { containerId: r.container.id, note });
  const pk = await buildPack(db, orgId, r.container, add.filter(i => !conflict.has(i)), operator, now, note);
  const stmts = [...un.stmts, ...pk.stmts];
  if (stmts.length) await db.batch(stmts);
  return c.json({
    ok: true, added: pk.packed.length, removed: un.unpacked.length,
    packed: pk.packed, unpacked: un.unpacked, already: pk.already,
    skipped: [...pk.skipped, ...un.skipped, ...[...conflict].map(id => ({ id, reason: 'conflict' }))],
  });
});

// コンテナスキャン: イベントの持ち出しリスト内機材を一括チェック
equipmentRouter.post('/:id/container-check', async (c) => {
  const orgId = c.get('orgId') as string;
  const containerId = c.req.param('id');
  const { event_id, checkpoint_id, operator, vehicle_id } = await c.req.json<{
    event_id: string; checkpoint_id: string; operator?: string; vehicle_id?: string;
  }>();
  const db = c.env.DB;

  const vehicle = vehicle_id ? await getVehicle(db, orgId, vehicle_id) : null;
  if (vehicle_id && !vehicle) return c.json({ error: 'invalid vehicle' }, 400);

  const container = await db.prepare(
    'SELECT name, category FROM equipment WHERE id = ? AND org_id = ? AND archived_at IS NULL'
  ).bind(containerId, orgId).first<{ name: string; category: string }>();
  if (!container) return c.json({ error: 'not found' }, 404);
  if (container.category !== 'コンテナ') return c.json({ error: 'not a container' }, 400);

  // 中身を再帰的に収集
  async function getAllDescendantIds(parentId: string): Promise<string[]> {
    const rows = await db.prepare(
      'SELECT id, category FROM equipment WHERE org_id = ? AND parent_id = ? AND archived_at IS NULL'
    ).bind(orgId, parentId).all<{ id: string; category: string }>();
    const ids: string[] = [];
    for (const r of rows.results) {
      ids.push(r.id);
      if (r.category === 'コンテナ') ids.push(...await getAllDescendantIds(r.id));
    }
    return ids;
  }

  const allIds = [containerId, ...await getAllDescendantIds(containerId)];

  const eventItems = await db.prepare(
    'SELECT id, item_id FROM event_items WHERE org_id = ? AND event_id = ? AND item_type = ?'
  ).bind(orgId, event_id, 'equipment').all<{ id: string; item_id: string }>();

  const targets = eventItems.results.filter(ei => allIds.includes(ei.item_id ?? ''));
  const now = new Date().toISOString();
  const cp = await loadCp(db, orgId, event_id, checkpoint_id);

  // 積載先の車両が指定されていれば、発(または方向なし)のCPのときだけコンテナと中身を積載する
  let loadStmts: D1PreparedStatement[] = [];
  let loadInfo: LoadResult | undefined;
  let loadSkipped: string | undefined;
  if (vehicle && cp) {
    if (cp.direction === '着') loadSkipped = 'arrival_cp';
    else {
      const { stmts, ...info } = await buildLoadStatements(db, orgId, vehicle, [containerId], operator || '', now);
      loadStmts = stmts;
      loadInfo = info;
    }
  }
  const loadExtra = { ...(loadInfo ? { loaded: loadInfo } : {}), ...(loadSkipped ? { load_skipped: loadSkipped } : {}) };

  if (targets.length === 0) {
    if (loadStmts.length) await db.batch(loadStmts);
    return c.json({ ok: true, checked: 0, container: container.name, ...loadExtra });
  }

  const sql = `
    INSERT INTO check_status (org_id, event_id, event_item_id, checkpoint_id, checked, checked_at, operator)
    VALUES (?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(org_id, event_id, event_item_id, checkpoint_id) DO UPDATE SET
      checked = 1, checked_at = excluded.checked_at, operator = excluded.operator
  `;
  const effects = await buildMoveStatements(db, orgId, cp, allIds, operator || '', now);
  await db.batch([
    ...targets.map(ei => db.prepare(sql).bind(orgId, event_id, ei.id, checkpoint_id, now, operator || '')),
    ...effects,
    ...loadStmts,
  ]);
  checkCpCompletion(c, event_id, checkpoint_id);

  return c.json({ ok: true, checked: targets.length, container: container.name, ...loadExtra });
});

// 一括現在地変更（棚卸）
equipmentRouter.post('/bulk-move', async (c) => {
  const orgId = c.get('orgId') as string;
  const { ids, current_loc, operator } = await c.req.json<{ ids: string[]; current_loc: string; operator?: string }>();
  const db = c.env.DB;
  const now = new Date().toISOString();

  // 対象機材の名前を一括取得
  const placeholders = ids.map(() => '?').join(',');
  const eqRows = await db.prepare(
    `SELECT id, name FROM equipment WHERE org_id = ? AND id IN (${placeholders})`
  ).bind(orgId, ...ids).all<{ id: string; name: string }>();
  const nameMap = Object.fromEntries(eqRows.results.map(r => [r.id, r.name]));

  await db.batch([
    ...ids.map(id =>
      db.prepare('UPDATE equipment SET current_loc = ? WHERE id = ? AND org_id = ? AND archived_at IS NULL')
        .bind(current_loc, id, orgId)
    ),
    ...ids.map(id =>
      db.prepare('INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(orgId, now, id, nameMap[id] || '', '棚卸移動', current_loc, operator || '')
    ),
  ]);

  return c.json({ ok: true, moved: ids.length });
});

// CSV書き出し
equipmentRouter.get('/export/csv', async (c) => {
  const orgId = c.get('orgId') as string;
  const includeArchived = c.req.query('archived') === '1';

  const sql = includeArchived
    ? 'SELECT * FROM equipment WHERE org_id = ? ORDER BY id'
    : 'SELECT * FROM equipment WHERE org_id = ? AND archived_at IS NULL ORDER BY id';

  const rows = await c.env.DB.prepare(sql).bind(orgId).all<any>();
  const headers = ['ID', 'バーコード', '名前', 'カテゴリ', '型番', 'タグ', '定置場所', '現在地', '状態', 'メモ', '登録日', 'アーカイブ日'];
  const csv = [headers, ...rows.results.map((r: any) => [
    r.id, r.barcode, r.name, r.category, r.model_no, r.tags,
    r.home_loc, r.current_loc, r.status, r.note, r.created_at, r.archived_at || ''
  ])].map(r => r.join(',')).join('\n');

  return new Response('﻿' + csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="equipment.csv"',
    },
  });
});
