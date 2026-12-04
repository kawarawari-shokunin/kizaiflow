import { Hono } from 'hono';
import type { AppType } from '../types';

export const eventConsumablesRouter = new Hono<AppType>();

// イベントの消耗品の持ち出しと精算の状況（消耗品×持ち出し元拠点×状態ごと）
eventConsumablesRouter.get('/:eventId/consumables', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(`
    SELECT o.consumable_id, c.name, c.unit,
      COALESCE(s.usage_type, CASE WHEN c.condition_enabled = 1 THEN 'multi' ELSE 'single' END) AS usage_type,
      c.stock_enabled, o.from_loc, l.name AS from_name, o.state, o.qty_out,
      o.qty_used, o.qty_returned_new, o.qty_returned_used, o.qty_disposed, o.qty_lost
    FROM event_consumable_out o
    LEFT JOIN consumables c ON c.id = o.consumable_id AND c.org_id = o.org_id
    LEFT JOIN consumable_settings s ON s.consumable_id = o.consumable_id AND s.org_id = o.org_id
    LEFT JOIN locations l ON l.id = o.from_loc AND l.org_id = o.org_id
    WHERE o.org_id = ? AND o.event_id = ? AND o.qty_out > 0
    ORDER BY c.name, o.from_loc, o.state
  `).bind(orgId, c.req.param('eventId')).all<any>();
  return c.json(rows.results.map(r => ({
    consumable_id: r.consumable_id, name: r.name || r.consumable_id, unit: r.unit || '個', usage_type: r.usage_type,
    stock_enabled: !!r.stock_enabled, from_loc: r.from_loc, from_name: r.from_name || r.from_loc, state: r.state, qty_out: r.qty_out,
    settled: { used: r.qty_used, returned_new: r.qty_returned_new, returned_used: r.qty_returned_used, disposed: r.qty_disposed, lost: r.qty_lost },
    remaining: r.qty_out - (r.qty_used + r.qty_returned_new + r.qty_returned_used + r.qty_disposed + r.qty_lost),
  })));
});
