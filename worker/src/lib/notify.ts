import type { Context } from 'hono';
import type { AppType, Env } from '../types';

type Ctx = Context<AppType>;
type Embed = { title: string; description?: string; color: number; fields?: { name: string; value: string; inline?: boolean }[] };

const WEBHOOK_RE = /^https:\/\/(?:(?:ptb|canary)\.)?(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/;

export function isValidWebhookUrl(url: string, env: Env): boolean {
  if (WEBHOOK_RE.test(url)) return true;
  const base = env.DISCORD_WEBHOOK_BASE;
  return !!base && url.startsWith(base) && /^[\w-]+\/[\w-]+$/.test(url.slice(base.length));
}

export function maskWebhookUrl(url: string | null | undefined): string {
  if (!url) return '';
  const i = url.indexOf('/webhooks/');
  const parts = (i >= 0 ? url.slice(i + 10) : '').split('/');
  const token = parts[1] || '';
  return `…/webhooks/${parts[0] || ''}/••••${token.slice(-4)}`;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

export async function sendDiscord(url: string, embed: Embed): Promise<number> {
  // 終了後にタイマーが残らないよう AbortSignal.timeout は使わない
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        embeds: [{
          title: clip(embed.title, 256),
          description: embed.description ? clip(embed.description, 1000) : undefined,
          color: embed.color,
          timestamp: new Date().toISOString(),
          fields: (embed.fields || []).slice(0, 10).map(f => ({ name: clip(f.name, 256), value: clip(f.value || '-', 1000), inline: f.inline ?? true })),
        }],
      }),
      signal: ctrl.signal,
    });
    await res.body?.cancel();
    return res.status;
  } catch (e) {
    console.warn('discord send failed', String(e));
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

// 送信先: イベント上書き(有効かつURLあり) → 団体共通。種別トグルがOFFなら null
export async function resolveTarget(db: D1Database, orgId: string, kind: 'vehicle' | 'cp', eventId?: string | null): Promise<string | null> {
  const org = await db.prepare(
    'SELECT discord_webhook_url, notify_vehicle, notify_cp_complete FROM org_settings WHERE org_id = ?'
  ).bind(orgId).first<{ discord_webhook_url: string | null; notify_vehicle: number; notify_cp_complete: number }>();
  if (org && !(kind === 'vehicle' ? org.notify_vehicle : org.notify_cp_complete)) return null;
  if (eventId) {
    const ev = await db.prepare('SELECT discord_webhook_url, enabled FROM event_notify WHERE org_id = ? AND event_id = ?')
      .bind(orgId, eventId).first<{ discord_webhook_url: string | null; enabled: number }>();
    if (ev) {
      if (!ev.enabled) return null;
      if (ev.discord_webhook_url) return ev.discord_webhook_url;
    }
  }
  return org?.discord_webhook_url || null;
}

// 応答をブロックせず、失敗しても呼び出し元に影響させない
function background(c: Ctx, task: () => Promise<void>) {
  const p = task().catch(e => console.warn('notify failed', String(e)));
  try { c.executionCtx.waitUntil(p); } catch { /* 実行コンテキスト無し */ }
}

const jst = (iso: string) => new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
}).format(new Date(iso));

function duration(fromIso: string, toIso: string): string {
  const min = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60000));
  return min >= 60 ? `${Math.floor(min / 60)}時間${min % 60}分` : `${min}分`;
}

export function notifyVehicle(c: Ctx, p: {
  locId: string; event: '出発' | '到着'; lat: number; lng: number; operator: string;
  fromLoc: string | null; toLoc: string | null; arrivedLoc: string | null; ts: string;
}) {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  background(c, async () => {
    const url = await resolveTarget(db, orgId, 'vehicle');
    if (!url) return;

    const trip = p.event === '到着'
      ? await db.prepare(
          'SELECT from_loc, to_loc, departed_at, arrived_loc FROM vehicle_trips WHERE org_id = ? AND loc_id = ? AND arrived_at = ? ORDER BY id DESC LIMIT 1'
        ).bind(orgId, p.locId, p.ts).first<{ from_loc: string | null; to_loc: string | null; departed_at: string | null; arrived_loc: string | null }>()
      : null;
    const arrived = p.arrivedLoc || trip?.arrived_loc || trip?.to_loc || null;

    const ids = [...new Set([p.locId, p.fromLoc, p.toLoc, arrived, trip?.from_loc].filter((x): x is string => !!x))];
    const names = new Map<string, string>();
    const rows = await db.prepare(
      `SELECT id, name FROM locations WHERE org_id = ? AND id IN (${ids.map(() => '?').join(',')})`
    ).bind(orgId, ...ids).all<{ id: string; name: string }>();
    rows.results.forEach(r => names.set(r.id, r.name));
    const nm = (id: string | null) => (id ? names.get(id) || id : '');

    const map = `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lng}#map=16/${p.lat}/${p.lng}`;
    const fields: { name: string; value: string }[] = [];
    let title: string, color: number;
    if (p.event === '出発') {
      title = `🚚 ${nm(p.locId)} が出発しました`; color = 0xf59e0b;
      if (p.fromLoc || p.toLoc) fields.push({ name: '経路', value: `${nm(p.fromLoc) || '?'} → ${nm(p.toLoc) || '?'}` });
    } else {
      title = `📍 ${nm(p.locId)} が到着しました`; color = 0x22c55e;
      if (arrived) fields.push({ name: '到着地', value: nm(arrived) });
      if (trip?.from_loc) fields.push({ name: '出発地', value: nm(trip.from_loc) });
      if (trip?.departed_at) fields.push({ name: '所要時間', value: duration(trip.departed_at, p.ts) });
    }
    if (p.operator) fields.push({ name: '作業者', value: p.operator });
    fields.push({ name: '時刻', value: jst(p.ts) }, { name: '位置', value: `[地図で開く](${map})` });
    await sendDiscord(url, { title, color, fields });
  });
}

// CPの対象（機材のみ・skip_cps除外）が全件チェック済みになったら1回だけ通知する。
// 通知済みは cp_notified で記録し、未完了に戻ったら（取消・機材追加）記録を消して再通知できるようにする
export function checkCpCompletion(c: Ctx, eventId: string, cpId: string) {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  background(c, async () => {
    const url = await resolveTarget(db, orgId, 'cp', eventId);
    if (!url) return;

    const [itemRes, chkRes] = await db.batch([
      db.prepare(`SELECT id, skip_cps FROM event_items WHERE org_id = ? AND event_id = ? AND item_type = 'equipment'`).bind(orgId, eventId),
      db.prepare('SELECT event_item_id FROM check_status WHERE org_id = ? AND event_id = ? AND checkpoint_id = ? AND checked = 1').bind(orgId, eventId, cpId),
    ]);
    const checked = new Set((chkRes.results as any[]).map(r => r.event_item_id));
    let total = 0, done = 0;
    for (const i of itemRes.results as any[]) {
      let skips: string[] = [];
      try { skips = i.skip_cps ? JSON.parse(i.skip_cps) : []; } catch { skips = []; }
      if (skips.includes(cpId)) continue;
      total++;
      if (checked.has(i.id)) done++;
    }

    if (total === 0 || done < total) {
      await db.prepare('DELETE FROM cp_notified WHERE org_id = ? AND event_id = ? AND cp_id = ?').bind(orgId, eventId, cpId).run();
      return;
    }
    const mark = await db.prepare(
      'INSERT INTO cp_notified (org_id, event_id, cp_id, notified_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING'
    ).bind(orgId, eventId, cpId, new Date().toISOString()).run();
    if (!mark.meta.changes) return;

    const info = await db.prepare(`
      SELECT cp.name AS cp_name, e.name AS event_name FROM event_checkpoints cp
      LEFT JOIN events e ON e.id = cp.event_id AND e.org_id = cp.org_id
      WHERE cp.id = ? AND cp.org_id = ? AND cp.event_id = ?
    `).bind(cpId, orgId, eventId).first<{ cp_name: string; event_name: string | null }>();
    await sendDiscord(url, {
      title: `✅ ${info?.event_name || eventId}　${info?.cp_name || cpId}`,
      description: `全${total}件のチェックが完了しました`,
      color: 0x3b82f6,
    });
  });
}
