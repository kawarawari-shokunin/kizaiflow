import { Hono } from 'hono';
import type { AppType } from '../types';
import { notifyVehicle } from '../lib/notify';
import { getVehicle, buildLoadStatements, buildUnloadStatements } from '../lib/vehicle-load';

export const vehiclesRouter = new Hono<AppType>();

// 全車両のGPS位置取得（地図表示用）
vehiclesRouter.get('/gps', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(`
    SELECT g.*, l.name, l.type,
      (SELECT e.event FROM vehicle_events e
        WHERE e.org_id = g.org_id AND e.loc_id = g.loc_id
        ORDER BY e.ts DESC, e.id DESC LIMIT 1) AS last_event,
      (SELECT e.ts FROM vehicle_events e
        WHERE e.org_id = g.org_id AND e.loc_id = g.loc_id
        ORDER BY e.ts DESC, e.id DESC LIMIT 1) AS last_event_at
    FROM vehicle_gps g
    JOIN locations l ON g.loc_id = l.id AND g.org_id = l.org_id
    WHERE g.org_id = ? AND l.archived_at IS NULL
    ORDER BY g.updated_at DESC
  `).bind(orgId).all();

  const [open, done] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, loc_id, from_loc, to_loc, departed_at FROM vehicle_trips
       WHERE org_id = ? AND status = 'open' ORDER BY id`
    ).bind(orgId).all<{ id: number; loc_id: string; from_loc: string | null; to_loc: string | null; departed_at: string | null }>(),
    c.env.DB.prepare(
      `SELECT t.loc_id, t.arrived_loc, t.arrived_at FROM vehicle_trips t
       WHERE t.org_id = ? AND t.status = 'done'
         AND t.id = (SELECT MAX(x.id) FROM vehicle_trips x
                     WHERE x.org_id = t.org_id AND x.loc_id = t.loc_id AND x.status = 'done')`
    ).bind(orgId).all<{ loc_id: string; arrived_loc: string | null; arrived_at: string | null }>(),
  ]);
  const openBy = new Map(open.results.map(t => [t.loc_id, t]));  // id昇順なので最新のopenが残る
  const doneBy = new Map(done.results.map(t => [t.loc_id, t]));

  return c.json(rows.results.map((r: any) => {
    const t = openBy.get(r.loc_id);
    const d = doneBy.get(r.loc_id);
    return {
      ...r,
      trip: t ? { id: t.id, from_loc: t.from_loc, to_loc: t.to_loc, departed_at: t.departed_at } : null,
      last_arrived_loc: d?.arrived_loc ?? null,
      last_arrived_at: d?.arrived_at ?? null,
    };
  }));
});

const VEHICLE_TYPE_SQL = `('vehicle','cart','機材車','台車')`;

const tripView = (t: any, nm: Map<string, string>) => t && ({
  id: t.id, from_loc: t.from_loc, from_name: nm.get(t.from_loc) ?? null,
  to_loc: t.to_loc, to_name: nm.get(t.to_loc) ?? null, departed_at: t.departed_at,
});

// 機材車の一覧（位置・移動・積載数）
vehiclesRouter.get('/overview', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const [vehRes, gpsRes, openRes, doneRes, loadRes, nameRes] = await db.batch([
    db.prepare(`SELECT id, name, type FROM locations WHERE org_id = ? AND archived_at IS NULL AND type IN ${VEHICLE_TYPE_SQL} ORDER BY name`).bind(orgId),
    db.prepare('SELECT loc_id, lat, lng, mode, operator, updated_at FROM vehicle_gps WHERE org_id = ?').bind(orgId),
    db.prepare(`SELECT id, loc_id, from_loc, to_loc, departed_at FROM vehicle_trips WHERE org_id = ? AND status = 'open' ORDER BY id`).bind(orgId),
    db.prepare(`
      SELECT t.loc_id, t.arrived_loc, t.arrived_at FROM vehicle_trips t
      WHERE t.org_id = ? AND t.status = 'done'
        AND t.id = (SELECT MAX(x.id) FROM vehicle_trips x WHERE x.org_id = t.org_id AND x.loc_id = t.loc_id AND x.status = 'done')
    `).bind(orgId),
    db.prepare(`
      SELECT current_loc AS loc_id, COUNT(*) AS total, SUM(CASE WHEN inop = 1 THEN 1 ELSE 0 END) AS inop
      FROM equipment
      WHERE org_id = ? AND archived_at IS NULL
        AND current_loc IN (SELECT id FROM locations WHERE org_id = ? AND archived_at IS NULL AND type IN ${VEHICLE_TYPE_SQL})
      GROUP BY current_loc
    `).bind(orgId, orgId),
    db.prepare('SELECT id, name FROM locations WHERE org_id = ?').bind(orgId),
  ]);
  const nm = new Map((nameRes.results as any[]).map(l => [l.id, l.name]));
  const gps = new Map((gpsRes.results as any[]).map(g => [g.loc_id, g]));
  const open = new Map((openRes.results as any[]).map(t => [t.loc_id, t]));  // id昇順なので最新のopenが残る
  const done = new Map((doneRes.results as any[]).map(t => [t.loc_id, t]));
  const load = new Map((loadRes.results as any[]).map(l => [l.loc_id, l]));

  return c.json((vehRes.results as any[]).map(v => {
    const g = gps.get(v.id), d: any = done.get(v.id), l: any = load.get(v.id);
    return {
      id: v.id, name: v.name, type: v.type,
      gps: g ? { lat: g.lat, lng: g.lng, mode: g.mode, operator: g.operator || '', updated_at: g.updated_at } : null,
      trip: tripView(open.get(v.id), nm) || null,
      last_arrived_loc: d?.arrived_loc ?? null,
      last_arrived_name: d?.arrived_loc ? nm.get(d.arrived_loc) ?? null : null,
      last_arrived_at: d?.arrived_at ?? null,
      loaded: { total: l?.total ?? 0, inop: l?.inop ?? 0 },
    };
  }));
});

// 機材車の詳細（位置・移動履歴・位置の履歴点・積載機材）
vehiclesRouter.get('/:locId/detail', async (c) => {
  const orgId = c.get('orgId') as string;
  const locId = c.req.param('locId');
  const db = c.env.DB;
  const [locRes, gpsRes, openRes, doneRes, tripsRes, ptsRes, eqRes, nameRes] = await db.batch([
    db.prepare('SELECT id, name, type FROM locations WHERE id = ? AND org_id = ?').bind(locId, orgId),
    db.prepare('SELECT lat, lng, mode, operator, updated_at FROM vehicle_gps WHERE org_id = ? AND loc_id = ?').bind(orgId, locId),
    db.prepare(`SELECT id, from_loc, to_loc, departed_at FROM vehicle_trips WHERE org_id = ? AND loc_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1`).bind(orgId, locId),
    db.prepare(`SELECT arrived_loc, arrived_at FROM vehicle_trips WHERE org_id = ? AND loc_id = ? AND status = 'done' ORDER BY id DESC LIMIT 1`).bind(orgId, locId),
    db.prepare(`
      SELECT t.id, t.from_loc, lf.name AS from_name, t.to_loc, lt.name AS to_name,
             t.arrived_loc, la.name AS arrived_name, t.status, t.departed_at, t.arrived_at, t.operator
      FROM vehicle_trips t
      LEFT JOIN locations lf ON lf.id = t.from_loc    AND lf.org_id = t.org_id
      LEFT JOIN locations lt ON lt.id = t.to_loc      AND lt.org_id = t.org_id
      LEFT JOIN locations la ON la.id = t.arrived_loc AND la.org_id = t.org_id
      WHERE t.org_id = ? AND t.loc_id = ?
      ORDER BY t.id DESC LIMIT 20
    `).bind(orgId, locId),
    db.prepare('SELECT event, lat, lng, ts, operator FROM vehicle_events WHERE org_id = ? AND loc_id = ? ORDER BY ts DESC, id DESC LIMIT 30').bind(orgId, locId),
    db.prepare('SELECT id, name, category, status, inop FROM equipment WHERE org_id = ? AND current_loc = ? AND archived_at IS NULL ORDER BY name').bind(orgId, locId),
    db.prepare('SELECT id, name FROM locations WHERE org_id = ?').bind(orgId),
  ]);
  const location = locRes.results[0] as any;
  if (!location) return c.json({ error: 'not found' }, 404);
  const nm = new Map((nameRes.results as any[]).map(l => [l.id, l.name]));
  const d: any = doneRes.results[0];
  return c.json({
    location,
    gps: gpsRes.results[0] ? { ...(gpsRes.results[0] as any), operator: (gpsRes.results[0] as any).operator || '' } : null,
    trip: tripView(openRes.results[0], nm) || null,
    last_arrived_loc: d?.arrived_loc ?? null,
    last_arrived_name: d?.arrived_loc ? nm.get(d.arrived_loc) ?? null : null,
    last_arrived_at: d?.arrived_at ?? null,
    trips: tripsRes.results,
    points: (ptsRes.results as any[]).slice().reverse(),
    equipment: (eqRes.results as any[]).map(e => ({ ...e, inop: !!e.inop })),
  });
});

// 車両のGPS位置を更新（Driverページから）
vehiclesRouter.put('/:locId/gps', async (c) => {
  const orgId = c.get('orgId') as string;
  const locId = c.req.param('locId');
  const { lat, lng, operator, mode } = await c.req.json<{
    lat: number; lng: number; operator?: string; mode?: string;
  }>();

  if (!lat || !lng) return c.json({ error: 'lat/lng required' }, 400);

  await c.env.DB.prepare(`
    INSERT INTO vehicle_gps (loc_id, org_id, lat, lng, operator, mode, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(loc_id, org_id) DO UPDATE SET
      lat = excluded.lat,
      lng = excluded.lng,
      operator = excluded.operator,
      mode = excluded.mode,
      updated_at = excluded.updated_at
  `).bind(locId, orgId, lat, lng, operator || '', mode || '積載', new Date().toISOString()).run();

  return c.json({ ok: true });
});

// 出発/到着ボタン: 押下時の位置を1回だけ記録し、最新位置も更新する
vehiclesRouter.post('/:locId/events', async (c) => {
  const orgId = c.get('orgId') as string;
  const locId = c.req.param('locId');
  const body = await c.req.json<{
    event?: string; lat?: unknown; lng?: unknown; accuracy?: unknown; operator?: string; mode?: string;
    from_loc?: unknown; to_loc?: unknown; arrived_loc?: unknown;
  }>().catch(() => null);
  if (!body) return c.json({ error: 'invalid body' }, 400);

  if (body.event !== '出発' && body.event !== '到着') {
    return c.json({ error: 'event must be 出発 or 到着' }, 400);
  }
  const lat = body.lat, lng = body.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number' ||
      !Number.isFinite(lat) || !Number.isFinite(lng) ||
      lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return c.json({ error: 'valid lat/lng required' }, 400);
  }
  const accuracy = typeof body.accuracy === 'number' && Number.isFinite(body.accuracy) ? body.accuracy : null;
  const operator = typeof body.operator === 'string' ? body.operator.slice(0, 100) : '';
  const createMode = body.mode === '回送' ? '回送' : '積載';

  const loc = await c.env.DB.prepare(
    'SELECT 1 FROM locations WHERE id = ? AND org_id = ? AND archived_at IS NULL'
  ).bind(locId, orgId).first();
  if (!loc) return c.json({ error: 'vehicle not found' }, 404);

  // 出発地・行き先・到着地（任意）。空は未指定扱い、指定する場合は存在する拠点のみ
  const pickLoc = (v: unknown): string | null | undefined =>
    v === undefined || v === null || v === '' ? null : typeof v === 'string' ? v : undefined;
  const fromLoc = pickLoc(body.from_loc), toLoc = pickLoc(body.to_loc), arrivedLoc = pickLoc(body.arrived_loc);
  if (fromLoc === undefined || toLoc === undefined || arrivedLoc === undefined) {
    return c.json({ error: 'invalid location id' }, 400);
  }
  const refIds = [...new Set([fromLoc, toLoc, arrivedLoc].filter((x): x is string => !!x))];
  if (refIds.length) {
    const found = await c.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM locations WHERE org_id = ? AND archived_at IS NULL AND id IN (${refIds.map(() => '?').join(',')})`
    ).bind(orgId, ...refIds).first<{ n: number }>();
    if ((found?.n ?? 0) !== refIds.length) return c.json({ error: 'unknown location' }, 400);
  }

  const ts = new Date().toISOString();
  const tripStmts: D1PreparedStatement[] = [];
  if (body.event === '出発') {
    tripStmts.push(
      c.env.DB.prepare(`UPDATE vehicle_trips SET status = 'aborted' WHERE org_id = ? AND loc_id = ? AND status = 'open'`)
        .bind(orgId, locId),
      c.env.DB.prepare(`
        INSERT INTO vehicle_trips (org_id, loc_id, from_loc, to_loc, status, departed_at, dep_lat, dep_lng, operator)
        VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?)
      `).bind(orgId, locId, fromLoc, toLoc, ts, lat, lng, operator),
    );
  } else {
    const open = await c.env.DB.prepare(
      `SELECT id, to_loc FROM vehicle_trips WHERE org_id = ? AND loc_id = ? AND status = 'open' ORDER BY id DESC LIMIT 1`
    ).bind(orgId, locId).first<{ id: number; to_loc: string | null }>();
    if (open) {
      tripStmts.push(c.env.DB.prepare(`
        UPDATE vehicle_trips SET status = 'done', arrived_loc = ?, arrived_at = ?, arr_lat = ?, arr_lng = ?
        WHERE id = ? AND org_id = ?
      `).bind(arrivedLoc ?? open.to_loc, ts, lat, lng, open.id, orgId));
    } else {
      tripStmts.push(c.env.DB.prepare(`
        INSERT INTO vehicle_trips (org_id, loc_id, arrived_loc, status, arrived_at, arr_lat, arr_lng, operator)
        VALUES (?, ?, ?, 'done', ?, ?, ?, ?)
      `).bind(orgId, locId, arrivedLoc, ts, lat, lng, operator));
    }
  }

  await c.env.DB.batch([
    ...tripStmts,
    c.env.DB.prepare(`
      INSERT INTO vehicle_events (org_id, loc_id, event, lat, lng, accuracy, operator, ts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(orgId, locId, body.event, lat, lng, accuracy, operator, ts),
    c.env.DB.prepare(`
      INSERT INTO vehicle_gps (loc_id, org_id, lat, lng, operator, mode, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(loc_id, org_id) DO UPDATE SET
        lat = excluded.lat,
        lng = excluded.lng,
        operator = excluded.operator,
        updated_at = excluded.updated_at
    `).bind(locId, orgId, lat, lng, operator, createMode, ts),
  ]);

  notifyVehicle(c, { locId, event: body.event, lat, lng, operator, fromLoc, toLoc, arrivedLoc, ts });
  return c.json({ ok: true, ts });
});

// 車両の移動履歴（新しい順、拠点名付き）
vehiclesRouter.get('/:locId/trips', async (c) => {
  const orgId = c.get('orgId') as string;
  const locId = c.req.param('locId');
  const n = Number(c.req.query('limit'));
  const limit = Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 100) : 20;
  const rows = await c.env.DB.prepare(`
    SELECT t.id, t.from_loc, lf.name AS from_name, t.to_loc, lt.name AS to_name,
           t.arrived_loc, la.name AS arrived_name, t.status, t.departed_at, t.arrived_at, t.operator
    FROM vehicle_trips t
    LEFT JOIN locations lf ON lf.id = t.from_loc    AND lf.org_id = t.org_id
    LEFT JOIN locations lt ON lt.id = t.to_loc      AND lt.org_id = t.org_id
    LEFT JOIN locations la ON la.id = t.arrived_loc AND la.org_id = t.org_id
    WHERE t.org_id = ? AND t.loc_id = ?
    ORDER BY t.id DESC LIMIT ?
  `).bind(orgId, locId, limit).all();
  return c.json(rows.results);
});

// 積載（CPなしの単発用）。コンテナは中身も一緒に積む
vehiclesRouter.post('/:locId/load', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const body = await c.req.json<{ equipment_ids?: unknown; operator?: string }>().catch(() => ({} as any));
  const ids = body.equipment_ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 200 || ids.some(i => typeof i !== 'string')) {
    return c.json({ error: 'equipment_ids must be 1-200 strings' }, 400);
  }
  const vehicle = await getVehicle(db, orgId, c.req.param('locId'));
  if (!vehicle) return c.json({ error: 'invalid vehicle' }, 400);

  const r = await buildLoadStatements(db, orgId, vehicle, ids as string[], body.operator || '', new Date().toISOString());
  if (r.stmts.length) await db.batch(r.stmts);
  return c.json({ ok: true, loaded: r.loaded, already: r.already, skipped: r.skipped });
});

// 降車: 積載中の機材を指定の拠点へ降ろす（equipment_ids 省略で全部）
vehiclesRouter.post('/:locId/unload', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const body = await c.req.json<{ equipment_ids?: unknown; to_loc?: string; operator?: string }>().catch(() => ({} as any));
  const ids = body.equipment_ids;
  if (ids !== undefined && (!Array.isArray(ids) || ids.length > 500 || ids.some(i => typeof i !== 'string'))) {
    return c.json({ error: 'equipment_ids must be an array of strings' }, 400);
  }
  const vehicle = await getVehicle(db, orgId, c.req.param('locId'));
  if (!vehicle) return c.json({ error: 'invalid vehicle' }, 400);
  const to = body.to_loc
    ? await db.prepare('SELECT id, name FROM locations WHERE id = ? AND org_id = ? AND archived_at IS NULL')
        .bind(body.to_loc, orgId).first<{ id: string; name: string }>()
    : null;
  if (!to || to.id === vehicle.id) return c.json({ error: 'invalid to_loc' }, 400);

  const r = await buildUnloadStatements(db, orgId, vehicle, (ids as string[] | undefined) ?? null, to, body.operator || '', new Date().toISOString());
  if (r.stmts.length) await db.batch(r.stmts);
  return c.json({ ok: true, unloaded: r.unloaded, skipped: r.skipped });
});

// 車両のGPS位置をクリア（業務終了時）
vehiclesRouter.delete('/:locId/gps', async (c) => {
  const orgId = c.get('orgId') as string;
  const locId = c.req.param('locId');
  await c.env.DB.prepare(
    'DELETE FROM vehicle_gps WHERE loc_id = ? AND org_id = ?'
  ).bind(locId, orgId).run();
  return c.json({ ok: true });
});
