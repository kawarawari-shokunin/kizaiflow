import { Hono } from 'hono';
import type { AppType } from '../types';

export const eventsRouter = new Hono<AppType>();

function genId(results: { id: string }[], prefix: string): string {
  const max = results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  return `${prefix}-${String(max + 1).padStart(3, '0')}`;
}

// 一覧（アーカイブ含むかどうかはクエリで制御）
eventsRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const includeArchived = c.req.query('archived') === '1';

  const sql = includeArchived
    ? 'SELECT * FROM events WHERE org_id = ? ORDER BY created_at DESC'
    : 'SELECT * FROM events WHERE org_id = ? AND archived_at IS NULL ORDER BY created_at DESC';

  const rows = await c.env.DB.prepare(sql).bind(orgId).all();
  return c.json(rows.results);
});

// 運用サマリー（/:id より前に定義すること）
eventsRouter.get('/ops/summary', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;

  const [evRes, itemRes, cpRes, chkRes, recentRes, eqRes] = await db.batch([
    db.prepare('SELECT id, name, status FROM events WHERE org_id = ? AND archived_at IS NULL ORDER BY created_at DESC').bind(orgId),
    db.prepare('SELECT id, event_id, item_type, item_id, skip_cps FROM event_items WHERE org_id = ?').bind(orgId),
    db.prepare(`
      SELECT cp.id, cp.event_id, cp.name, cp.direction, s.date
      FROM event_checkpoints cp
      JOIN event_schedules s ON cp.schedule_id = s.id AND s.org_id = cp.org_id
      WHERE cp.org_id = ?
      ORDER BY s.order_num, cp.order_num
    `).bind(orgId),
    db.prepare('SELECT event_id, event_item_id, checkpoint_id FROM check_status WHERE org_id = ? AND checked = 1').bind(orgId),
    db.prepare(`
      SELECT checked_at AS ts, event_id, event_item_id, checkpoint_id, operator, checked
      FROM check_status WHERE org_id = ? AND checked_at IS NOT NULL
      ORDER BY checked_at DESC LIMIT 20
    `).bind(orgId),
    db.prepare('SELECT id, name, status, inop, current_loc FROM equipment WHERE org_id = ? AND archived_at IS NULL').bind(orgId),
  ]);

  const events = evRes.results as any[];
  const items = itemRes.results as any[];
  const cps = cpRes.results as any[];
  const eqMap = new Map((eqRes.results as any[]).map(e => [e.id, e]));
  const itemMap = new Map(items.map(i => [i.id, i]));
  const cpMap = new Map(cps.map(cp => [cp.id, cp]));
  const evMap = new Map(events.map(e => [e.id, e]));
  const checked = new Set((chkRes.results as any[]).map(r => `${r.event_item_id}|${r.checkpoint_id}`));

  const skipOf = (i: any): Set<string> => {
    try { return new Set(i.skip_cps ? JSON.parse(i.skip_cps) : []); } catch { return new Set(); }
  };

  const summary = events.map(ev => {
    const evItems = items.filter(i => i.event_id === ev.id && i.item_type === 'equipment');
    const evCps = cps.filter(cp => cp.event_id === ev.id);
    const skips = new Map(evItems.map(i => [i.id, skipOf(i)]));

    let total = 0, done = 0;
    const perCheckpoint = evCps.map(cp => {
      let t = 0, d = 0;
      for (const i of evItems) {
        if (skips.get(i.id)!.has(cp.id)) continue;
        t++;
        if (checked.has(`${i.id}|${cp.id}`)) d++;
      }
      total += t; done += d;
      return { cp_id: cp.id, name: cp.name, direction: cp.direction, date: cp.date, total: t, checked: d };
    });

    const unchecked: { item_id: string; name: string; missing: number }[] = [];
    let uncheckedCount = 0;
    for (const i of evItems) {
      const missing = evCps.filter(cp => !skips.get(i.id)!.has(cp.id) && !checked.has(`${i.id}|${cp.id}`)).length;
      if (!missing) continue;
      uncheckedCount++;
      if (unchecked.length < 50) unchecked.push({ item_id: i.item_id, name: eqMap.get(i.item_id)?.name || i.item_id, missing });
    }

    return { event: ev, total, checked: done, perCheckpoint, unchecked, uncheckedCount };
  });

  const recent = (recentRes.results as any[]).map(r => {
    const item = itemMap.get(r.event_item_id);
    return {
      ts: r.ts,
      event_id: r.event_id,
      event_name: evMap.get(r.event_id)?.name || r.event_id,
      item_name: (item && eqMap.get(item.item_id)?.name) || item?.item_id || r.event_item_id,
      cp_name: cpMap.get(r.checkpoint_id)?.name || r.checkpoint_id,
      operator: r.operator || '',
      checked: !!r.checked,
    };
  });

  const byLoc = new Map<string, number>();
  let moving = 0, inop = 0;
  for (const e of eqMap.values()) {
    if (e.status === '移動中') moving++;
    if (e.inop) inop++;
    if (e.current_loc) byLoc.set(e.current_loc, (byLoc.get(e.current_loc) || 0) + 1);
  }

  return c.json({
    events: summary,
    recent,
    stock: { moving, inop, byLoc: [...byLoc].map(([loc_id, count]) => ({ loc_id, count })) },
  });
});

// CPの進捗（機材のみ。スキップ指定のCPは分母から除外）
eventsRouter.get('/:id/progress', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('id');
  const cpId = c.req.query('cp') || '';
  if (!cpId) return c.json({ error: 'cp required' }, 400);
  const db = c.env.DB;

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
  return c.json({ total, done });
});

// 詳細（日程・チェックポイント含む）
eventsRouter.get('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const db = c.env.DB;

  const [event, schedules, checkpoints, items] = await Promise.all([
    db.prepare('SELECT * FROM events WHERE id = ? AND org_id = ?').bind(id, orgId).first(),
    db.prepare('SELECT * FROM event_schedules WHERE event_id = ? AND org_id = ? ORDER BY order_num').bind(id, orgId).all(),
    db.prepare('SELECT * FROM event_checkpoints WHERE event_id = ? AND org_id = ? ORDER BY order_num').bind(id, orgId).all(),
    db.prepare('SELECT * FROM event_items WHERE event_id = ? AND org_id = ?').bind(id, orgId).all(),
  ]);

  return c.json({ ...event, schedules: schedules.results, checkpoints: checkpoints.results, items: items.results });
});

// 作成
eventsRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM events WHERE org_id = ? AND id LIKE 'EV-%'`
  ).bind(orgId).all<{ id: string }>();
  const id = genId(rows.results, 'EV');
  const now = new Date().toISOString();

  await db.prepare(
    'INSERT INTO events (id, org_id, name, note, status, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(id, orgId, body.name, body.note || '', body.status || '準備中', now).run();

  return c.json({ id });
});

// 更新
eventsRouter.put('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const body = await c.req.json<any>();

  const fields: string[] = [];
  const values: any[] = [];
  ['name', 'note', 'status'].forEach(f => {
    if (f in body) { fields.push(`${f} = ?`); values.push(body[f]); }
  });
  if (fields.length === 0) return c.json({ ok: true });

  values.push(id, orgId);
  await c.env.DB.prepare(
    `UPDATE events SET ${fields.join(', ')} WHERE id = ? AND org_id = ?`
  ).bind(...values).run();
  return c.json({ ok: true });
});

// 論理削除
eventsRouter.delete('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  await c.env.DB.prepare(
    'UPDATE events SET archived_at = ? WHERE id = ? AND org_id = ?'
  ).bind(new Date().toISOString(), id, orgId).run();
  return c.json({ ok: true });
});

// 復元
eventsRouter.post('/:id/restore', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  await c.env.DB.prepare(
    'UPDATE events SET archived_at = NULL WHERE id = ? AND org_id = ?'
  ).bind(id, orgId).run();
  return c.json({ ok: true });
});

// 日程一覧
eventsRouter.get('/:id/schedules', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('id');
  const rows = await c.env.DB.prepare(
    'SELECT * FROM event_schedules WHERE event_id = ? AND org_id = ? ORDER BY order_num'
  ).bind(eventId, orgId).all();
  return c.json(rows.results);
});

// 日程追加
eventsRouter.post('/:id/schedules', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const cnt = await db.prepare(
    'SELECT COUNT(*) as cnt FROM event_schedules WHERE org_id = ? AND event_id = ?'
  ).bind(orgId, eventId).first<{ cnt: number }>();
  const schedId = `SCH-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;

  await db.prepare(
    'INSERT INTO event_schedules (id, org_id, event_id, date, label, order_num) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(schedId, orgId, eventId, body.date, body.label || body.date, cnt?.cnt ?? 0).run();

  // テンプレートからチェックポイント自動生成
  if (body.template_id && body.loc_a_id && body.loc_b_id) {
    const tmpl = await db.prepare(
      'SELECT steps FROM checkpoint_templates WHERE id = ? AND org_id = ?'
    ).bind(body.template_id, orgId).first<{ steps: string }>();

    if (tmpl) {
      const steps: Array<{ name: string; direction: string; loc_role: string }> = JSON.parse(tmpl.steps);
      for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        const locId = step.loc_role === 'A' ? body.loc_a_id : step.loc_role === 'B' ? body.loc_b_id : '';
        const cpId = `CP-${Date.now()}-${Math.random().toString(36).slice(2, 5)}-${i}`;
        await db.prepare(
          'INSERT INTO event_checkpoints (id, org_id, event_id, schedule_id, name, loc_id, direction, order_num) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).bind(cpId, orgId, eventId, schedId, step.name, locId, step.direction, i).run();
      }
    }
  }

  return c.json({ id: schedId });
});

// 日程名（ラベル）の修正。空なら日付に戻す
eventsRouter.put('/:id/schedules/:scheduleId', async (c) => {
  const orgId = c.get('orgId') as string;
  const { id: eventId, scheduleId } = c.req.param();
  const { label } = await c.req.json<{ label?: string }>();
  const row = await c.env.DB.prepare(
    'SELECT date FROM event_schedules WHERE id = ? AND org_id = ? AND event_id = ?'
  ).bind(scheduleId, orgId, eventId).first<{ date: string }>();
  if (!row) return c.json({ error: 'schedule not found' }, 404);
  await c.env.DB.prepare('UPDATE event_schedules SET label = ? WHERE id = ? AND org_id = ?')
    .bind(String(label ?? '').trim() || row.date, scheduleId, orgId).run();
  return c.json({ ok: true });
});

// 日程削除（配下のチェックポイントとチェック状態も削除）
eventsRouter.delete('/:id/schedules/:scheduleId', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('id');
  const scheduleId = c.req.param('scheduleId');
  const db = c.env.DB;
  await db.batch([
    db.prepare(`DELETE FROM check_status WHERE org_id = ? AND event_id = ? AND checkpoint_id IN
      (SELECT id FROM event_checkpoints WHERE org_id = ? AND event_id = ? AND schedule_id = ?)`)
      .bind(orgId, eventId, orgId, eventId, scheduleId),
    db.prepare('DELETE FROM event_checkpoints WHERE org_id = ? AND event_id = ? AND schedule_id = ?').bind(orgId, eventId, scheduleId),
    db.prepare('DELETE FROM event_schedules WHERE id = ? AND org_id = ? AND event_id = ?').bind(scheduleId, orgId, eventId),
  ]);
  return c.json({ ok: true });
});

// CSV書き出し
eventsRouter.get('/:id/export/csv', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('id');
  const db = c.env.DB;

  const [event, items, checkpoints, statuses] = await Promise.all([
    db.prepare('SELECT * FROM events WHERE id = ? AND org_id = ?').bind(eventId, orgId).first<any>(),
    db.prepare('SELECT * FROM event_items WHERE event_id = ? AND org_id = ?').bind(eventId, orgId).all<any>(),
    db.prepare('SELECT * FROM event_checkpoints WHERE event_id = ? AND org_id = ? ORDER BY order_num').bind(eventId, orgId).all<any>(),
    db.prepare('SELECT * FROM check_status WHERE event_id = ? AND org_id = ?').bind(eventId, orgId).all<any>(),
  ]);

  const cps = checkpoints.results;
  const statusMap: Record<string, Record<string, number>> = {};
  for (const s of statuses.results) {
    if (!statusMap[s.event_item_id]) statusMap[s.event_item_id] = {};
    statusMap[s.event_item_id][s.checkpoint_id] = s.checked;
  }

  const headers = ['ID', '種別', '機材ID/品名', '数量', ...cps.map((cp: any) => cp.name)];
  const rows = items.results.map((item: any) => {
    const checks = cps.map((cp: any) => statusMap[item.id]?.[cp.id] ? '✓' : '□');
    return [item.id, item.item_type, item.item_id || item.category || '', item.quantity, ...checks];
  });

  const csv = [headers, ...rows].map(r => r.join(',')).join('\n');
  return new Response('﻿' + csv, {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${event?.name || eventId}.csv"`,
    },
  });
});
