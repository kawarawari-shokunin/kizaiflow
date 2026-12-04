import { Hono } from 'hono';
import type { AppType } from '../types';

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
  return c.json(rows.results);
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

  const ts = new Date().toISOString();
  await c.env.DB.batch([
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

  return c.json({ ok: true, ts });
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
