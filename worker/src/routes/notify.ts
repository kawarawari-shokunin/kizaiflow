import { Hono } from 'hono';
import type { AppType } from '../types';
import { isValidWebhookUrl, maskWebhookUrl, sendDiscord } from '../lib/notify';

export const notifyRouter = new Hono<AppType>();

type Settings = { discord_webhook_url: string | null; notify_vehicle: number; notify_cp_complete: number };
const flag = (v: unknown, fallback: number) => (v === undefined ? fallback : v ? 1 : 0);

// 文字列=設定（検証あり）、''=解除、省略=変更なし。不正は null を返す
function pickUrl(v: unknown, current: string | null, env: AppType['Bindings']): string | null | false {
  if (v === undefined) return current;
  if (v === '' || v === null) return null;
  if (typeof v !== 'string' || !isValidWebhookUrl(v.trim(), env)) return false;
  return v.trim();
}

notifyRouter.get('/settings', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const [org, evs] = await Promise.all([
    db.prepare('SELECT discord_webhook_url, notify_vehicle, notify_cp_complete FROM org_settings WHERE org_id = ?').bind(orgId).first<Settings>(),
    db.prepare(`
      SELECT en.event_id, e.name AS event_name, en.discord_webhook_url, en.enabled
      FROM event_notify en LEFT JOIN events e ON e.id = en.event_id AND e.org_id = en.org_id
      WHERE en.org_id = ? ORDER BY e.name
    `).bind(orgId).all<{ event_id: string; event_name: string | null; discord_webhook_url: string | null; enabled: number }>(),
  ]);
  return c.json({
    has_url: !!org?.discord_webhook_url,
    url_masked: maskWebhookUrl(org?.discord_webhook_url),
    notify_vehicle: org ? !!org.notify_vehicle : true,
    notify_cp_complete: org ? !!org.notify_cp_complete : true,
    events: evs.results.map(e => ({
      event_id: e.event_id, event_name: e.event_name || e.event_id,
      has_url: !!e.discord_webhook_url, url_masked: maskWebhookUrl(e.discord_webhook_url), enabled: !!e.enabled,
    })),
  });
});

notifyRouter.put('/settings', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>().catch(() => null);
  if (!body) return c.json({ error: 'invalid body' }, 400);
  const cur = await c.env.DB.prepare(
    'SELECT discord_webhook_url, notify_vehicle, notify_cp_complete FROM org_settings WHERE org_id = ?'
  ).bind(orgId).first<Settings>();

  const url = pickUrl(body.discord_webhook_url, cur?.discord_webhook_url ?? null, c.env);
  if (url === false) return c.json({ error: 'invalid webhook url' }, 400);

  await c.env.DB.prepare(`
    INSERT INTO org_settings (org_id, discord_webhook_url, notify_vehicle, notify_cp_complete, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(org_id) DO UPDATE SET
      discord_webhook_url = excluded.discord_webhook_url,
      notify_vehicle = excluded.notify_vehicle,
      notify_cp_complete = excluded.notify_cp_complete,
      updated_at = excluded.updated_at
  `).bind(orgId, url, flag(body.notify_vehicle, cur?.notify_vehicle ?? 1), flag(body.notify_cp_complete, cur?.notify_cp_complete ?? 1), new Date().toISOString()).run();
  return c.json({ ok: true });
});

notifyRouter.put('/events/:eventId', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');
  const body = await c.req.json<any>().catch(() => null);
  if (!body) return c.json({ error: 'invalid body' }, 400);
  const ev = await c.env.DB.prepare('SELECT 1 FROM events WHERE id = ? AND org_id = ?').bind(eventId, orgId).first();
  if (!ev) return c.json({ error: 'event not found' }, 404);

  const cur = await c.env.DB.prepare('SELECT discord_webhook_url, enabled FROM event_notify WHERE org_id = ? AND event_id = ?')
    .bind(orgId, eventId).first<{ discord_webhook_url: string | null; enabled: number }>();
  const url = pickUrl(body.discord_webhook_url, cur?.discord_webhook_url ?? null, c.env);
  if (url === false) return c.json({ error: 'invalid webhook url' }, 400);

  await c.env.DB.prepare(`
    INSERT INTO event_notify (org_id, event_id, discord_webhook_url, enabled) VALUES (?, ?, ?, ?)
    ON CONFLICT(org_id, event_id) DO UPDATE SET discord_webhook_url = excluded.discord_webhook_url, enabled = excluded.enabled
  `).bind(orgId, eventId, url, flag(body.enabled, cur?.enabled ?? 1)).run();
  return c.json({ ok: true });
});

notifyRouter.delete('/events/:eventId', async (c) => {
  const orgId = c.get('orgId') as string;
  await c.env.DB.prepare('DELETE FROM event_notify WHERE org_id = ? AND event_id = ?').bind(orgId, c.req.param('eventId')).run();
  return c.json({ ok: true });
});

// テスト送信: 団体ごとに10秒に1回まで
notifyRouter.post('/test', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const body = await c.req.json<{ event_id?: string }>().catch(() => ({} as { event_id?: string }));

  const org = await db.prepare('SELECT discord_webhook_url, last_test_at FROM org_settings WHERE org_id = ?')
    .bind(orgId).first<{ discord_webhook_url: string | null; last_test_at: string | null }>();
  if (org?.last_test_at && Date.now() - Date.parse(org.last_test_at) < 10_000) {
    return c.json({ error: 'too many requests' }, 429);
  }

  let url = org?.discord_webhook_url || null;
  if (body.event_id) {
    const ev = await db.prepare('SELECT discord_webhook_url FROM event_notify WHERE org_id = ? AND event_id = ?')
      .bind(orgId, body.event_id).first<{ discord_webhook_url: string | null }>();
    if (ev?.discord_webhook_url) url = ev.discord_webhook_url;
  }
  if (!url) return c.json({ error: 'webhook not set' }, 400);

  await db.prepare(`
    INSERT INTO org_settings (org_id, last_test_at) VALUES (?, ?)
    ON CONFLICT(org_id) DO UPDATE SET last_test_at = excluded.last_test_at
  `).bind(orgId, new Date().toISOString()).run();

  const orgRow = await db.prepare('SELECT name FROM organizations WHERE org_id = ?').bind(orgId).first<{ name: string }>();
  const status = await sendDiscord(url, {
    title: '🔔 テスト通知',
    description: `${orgRow?.name || orgId} からの接続テストです`,
    color: 0x64748b,
  });
  return c.json({ ok: status >= 200 && status < 300, status });
});
