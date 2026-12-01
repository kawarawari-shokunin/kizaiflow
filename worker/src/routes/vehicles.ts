import { Hono } from 'hono';
import type { AppType } from '../types';

export const vehiclesRouter = new Hono<AppType>();

// 全車両のGPS位置取得（地図表示用）
vehiclesRouter.get('/gps', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(`
    SELECT g.*, l.name, l.type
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

// 車両のGPS位置をクリア（業務終了時）
vehiclesRouter.delete('/:locId/gps', async (c) => {
  const orgId = c.get('orgId') as string;
  const locId = c.req.param('locId');
  await c.env.DB.prepare(
    'DELETE FROM vehicle_gps WHERE loc_id = ? AND org_id = ?'
  ).bind(locId, orgId).run();
  return c.json({ ok: true });
});
