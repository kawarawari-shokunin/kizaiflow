import { Hono } from 'hono';
import type { AppType } from '../types';

export const signageRouter = new Hono<AppType>();

function parseSkip(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return raw.split(',').map(s => s.trim()).filter(Boolean);
  }
}

// サイネージ用の集計: イベント進捗（CP別）と直近のチェック履歴
signageRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventFilter = c.req.query('event');
  const db = c.env.DB;

  const [events, items, cps, checks, recent] = await db.batch([
    db.prepare(`
      SELECT id, name, status FROM events
      WHERE org_id = ? AND archived_at IS NULL AND id != 'EV-000'
        AND (status IS NULL OR status NOT IN ('終了', '完了'))
      ORDER BY created_at DESC
    `).bind(orgId),
    db.prepare('SELECT id, event_id, skip_cps FROM event_items WHERE org_id = ?').bind(orgId),
    db.prepare(`
      SELECT cp.id, cp.event_id, cp.name, cp.loc_id, cp.direction,
             s.date, s.label AS schedule_label, l.name AS loc_name
      FROM event_checkpoints cp
      JOIN event_schedules s ON s.id = cp.schedule_id AND s.org_id = cp.org_id
      LEFT JOIN locations l ON l.id = cp.loc_id AND l.org_id = cp.org_id
      WHERE cp.org_id = ?
      ORDER BY s.order_num, cp.order_num
    `).bind(orgId),
    db.prepare(`
      SELECT event_id, event_item_id, checkpoint_id FROM check_status
      WHERE org_id = ? AND checked = 1
    `).bind(orgId),
    db.prepare(`
      SELECT cs.checked_at AS ts, cs.operator, cs.event_id,
             COALESCE(eq.name, cn.name, ei.item_id) AS item_name,
             cp.name AS cp_name, cp.direction
      FROM check_status cs
      JOIN event_items ei ON ei.id = cs.event_item_id AND ei.org_id = cs.org_id
      LEFT JOIN equipment eq ON ei.item_type = 'equipment' AND eq.id = ei.item_id AND eq.org_id = ei.org_id
      LEFT JOIN consumables cn ON ei.item_type = 'consumable' AND cn.id = ei.item_id AND cn.org_id = ei.org_id
      LEFT JOIN event_checkpoints cp ON cp.id = cs.checkpoint_id AND cp.org_id = cs.org_id
      WHERE cs.org_id = ? AND cs.checked = 1 AND cs.checked_at IS NOT NULL
      ORDER BY cs.checked_at DESC
      LIMIT 15
    `).bind(orgId),
  ]);

  const itemsByEvent = new Map<string, { id: string; skip: Set<string> }[]>();
  for (const it of items.results as any[]) {
    const list = itemsByEvent.get(it.event_id) ?? [];
    list.push({ id: it.id, skip: new Set(parseSkip(it.skip_cps)) });
    itemsByEvent.set(it.event_id, list);
  }

  const doneKeys = new Set<string>();
  for (const cs of checks.results as any[]) {
    doneKeys.add(`${cs.event_id}|${cs.checkpoint_id}|${cs.event_item_id}`);
  }

  const result = (events.results as any[])
    .filter(ev => !eventFilter || ev.id === eventFilter)
    .map(ev => {
      const evItems = itemsByEvent.get(ev.id) ?? [];
      const evCps = (cps.results as any[])
        .filter(cp => cp.event_id === ev.id)
        .map(cp => {
          const targets = evItems.filter(it => !it.skip.has(cp.id));
          const done = targets.filter(it => doneKeys.has(`${ev.id}|${cp.id}|${it.id}`)).length;
          return { ...cp, total: targets.length, done };
        });
      return { id: ev.id, name: ev.name, status: ev.status, total: evItems.length, cps: evCps };
    });

  const recentRows = (recent.results as any[]).filter(r => !eventFilter || r.event_id === eventFilter);

  return c.json({ events: result, recent: recentRows });
});
