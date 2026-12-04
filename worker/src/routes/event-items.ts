import { Hono } from 'hono';
import type { AppType } from '../types';
import { loadCp, buildMoveStatements } from '../lib/cp-effects';
import { checkCpCompletion } from '../lib/notify';
import { getVehicle, buildLoadStatements, type LoadResult } from '../lib/vehicle-load';

export const eventItemsRouter = new Hono<AppType>();

// CP名の自動命名: `M/D 時間帯 拠点名 出発|到着`（pages/index.html の cpAutoName と同じルール）
export function cpAutoName(p: { date?: string; tod?: string; locName?: string; direction?: string }): string {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(p.date || '');
  const tod = ['朝', '昼', '夕', '夜'].includes(p.tod || '') ? p.tod : '';
  const dir = p.direction === '発' ? '出発' : p.direction === '着' ? '到着' : '';
  return [m ? `${+m[2]}/${+m[3]}` : '', tod, p.locName || '', dir].filter(Boolean).join(' ');
}

// イベントの持ち出しリスト取得
eventItemsRouter.get('/:eventId/items', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');

  const rows = await c.env.DB.prepare(
    'SELECT * FROM event_items WHERE org_id = ? AND event_id = ? ORDER BY id'
  ).bind(orgId, eventId).all();
  return c.json(rows.results);
});

// 機材・消耗品を追加
eventItemsRouter.post('/:eventId/items', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM event_items WHERE org_id = ? AND id LIKE 'EI-%'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `EI-${String(max + 1).padStart(4, '0')}`;

  await db.prepare(`
    INSERT INTO event_items (id, org_id, event_id, item_type, item_id, quantity, skip_cps)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).bind(id, orgId, eventId, body.item_type, body.item_id, body.quantity ?? 1, body.skip_cps ? JSON.stringify(body.skip_cps) : null).run();

  return c.json({ id });
});

// スニペットから一括追加（既に入っている項目・削除済みの項目は追加しない）
eventItemsRouter.post('/:eventId/items/from-snippet', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');
  const { snippet_id } = await c.req.json<{ snippet_id: string }>();
  const db = c.env.DB;

  const [snip, lines, present, eqs, csms, nums] = await db.batch([
    db.prepare('SELECT id FROM item_snippets WHERE id = ? AND org_id = ?').bind(snippet_id, orgId),
    db.prepare('SELECT item_type, item_id, quantity FROM item_snippet_items WHERE snippet_id = ? AND org_id = ? ORDER BY id').bind(snippet_id, orgId),
    db.prepare('SELECT item_type, item_id FROM event_items WHERE org_id = ? AND event_id = ?').bind(orgId, eventId),
    db.prepare('SELECT id FROM equipment WHERE org_id = ? AND archived_at IS NULL').bind(orgId),
    db.prepare('SELECT id FROM consumables WHERE org_id = ? AND archived_at IS NULL').bind(orgId),
    db.prepare(`SELECT id FROM event_items WHERE org_id = ? AND id LIKE 'EI-%'`).bind(orgId),
  ]);
  if (!snip.results.length) return c.json({ error: 'snippet not found' }, 404);

  const have = new Set((present.results as any[]).map(r => `${r.item_type}|${r.item_id}`));
  const live = {
    equipment: new Set((eqs.results as any[]).map(r => r.id)),
    consumable: new Set((csms.results as any[]).map(r => r.id)),
  } as Record<string, Set<string>>;
  let max = (nums.results as any[]).reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);

  const stmts: D1PreparedStatement[] = [];
  for (const line of lines.results as any[]) {
    const key = `${line.item_type}|${line.item_id}`;
    if (have.has(key) || !live[line.item_type]?.has(line.item_id)) continue;
    have.add(key);
    const id = `EI-${String(++max).padStart(4, '0')}`;
    stmts.push(db.prepare(
      'INSERT INTO event_items (id, org_id, event_id, item_type, item_id, quantity) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(id, orgId, eventId, line.item_type, line.item_id, line.quantity || 1));
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));

  return c.json({ ok: true, added: stmts.length, skipped: lines.results.length - stmts.length });
});

// 過去イベントからコピー
eventItemsRouter.post('/:eventId/items/from-event', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');
  const { source_event_id, copy_schedules, copy_checkpoints } = await c.req.json<any>();
  const db = c.env.DB;

  // 機材リストをコピー
  const srcItems = await db.prepare(
    'SELECT * FROM event_items WHERE org_id = ? AND event_id = ?'
  ).bind(orgId, source_event_id).all<any>();

  const rows = await db.prepare(
    `SELECT id FROM event_items WHERE org_id = ? AND id LIKE 'EI-%'`
  ).bind(orgId).all<{ id: string }>();
  let max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);

  for (const item of srcItems.results) {
    max++;
    const id = `EI-${String(max).padStart(4, '0')}`;
    await db.prepare(`
      INSERT INTO event_items (id, org_id, event_id, item_type, item_id, quantity, skip_cps)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).bind(id, orgId, eventId, item.item_type, item.item_id, item.quantity, item.skip_cps).run();
  }

  // 日程・チェックポイントもコピー（オプション）
  if (copy_schedules) {
    const srcSchedules = await db.prepare(
      'SELECT * FROM event_schedules WHERE org_id = ? AND event_id = ? ORDER BY order_num'
    ).bind(orgId, source_event_id).all<any>();

    for (const s of srcSchedules.results) {
      const newSchedId = `SCH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      await db.prepare(`
        INSERT INTO event_schedules (id, org_id, event_id, date, label, order_num)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(newSchedId, orgId, eventId, s.date, s.label, s.order_num).run();

      if (copy_checkpoints) {
        const srcCps = await db.prepare(
          'SELECT * FROM event_checkpoints WHERE org_id = ? AND schedule_id = ? ORDER BY order_num'
        ).bind(orgId, s.id).all<any>();

        for (const cp of srcCps.results) {
          const newCpId = `CP-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
          await db.prepare(`
            INSERT INTO event_checkpoints (id, org_id, event_id, schedule_id, name, loc_id, direction, order_num)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(newCpId, orgId, eventId, newSchedId, cp.name, cp.loc_id, cp.direction, cp.order_num).run();
        }
      }
    }
  }

  return c.json({ ok: true });
});

// チェックポイント一覧
eventItemsRouter.get('/:eventId/checkpoints', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');

  const rows = await c.env.DB.prepare(`
    SELECT cp.*, s.date, s.label as schedule_label
    FROM event_checkpoints cp
    JOIN event_schedules s ON cp.schedule_id = s.id AND s.org_id = cp.org_id
    WHERE cp.org_id = ? AND cp.event_id = ?
    ORDER BY s.order_num, cp.order_num
  `).bind(orgId, eventId).all();
  return c.json(rows.results);
});

// チェックポイント追加
eventItemsRouter.post('/:eventId/checkpoints', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const id = `CP-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  await db.prepare(`
    INSERT INTO event_checkpoints (id, org_id, event_id, schedule_id, name, loc_id, direction, order_num)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).bind(id, orgId, eventId, body.schedule_id, body.name, body.loc_id || '', body.direction || '', body.order_num ?? 0).run();

  return c.json({ id });
});

// テンプレートから日程+チェックポイント生成
eventItemsRouter.post('/:eventId/schedules/from-template', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');
  const { template_id, date, loc_a_id, loc_b_id, label, locs, name_mode, tods } = await c.req.json<any>();
  const db = c.env.DB;

  const tmpl = await db.prepare(
    'SELECT * FROM checkpoint_templates WHERE id = ? AND org_id = ?'
  ).bind(template_id, orgId).first<any>();
  if (!tmpl) return c.json({ error: 'template not found' }, 404);

  const steps: Array<{ name: string; direction: string; loc_role: string }> = JSON.parse(tmpl.steps);

  // 日程作成
  const schedId = `SCH-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const rows = await db.prepare(
    'SELECT COUNT(*) as cnt FROM event_schedules WHERE org_id = ? AND event_id = ?'
  ).bind(orgId, eventId).first<{ cnt: number }>();
  const orderNum = (rows?.cnt ?? 0);

  await db.prepare(`
    INSERT INTO event_schedules (id, org_id, event_id, date, label, order_num)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(schedId, orgId, eventId, date, label || date, orderNum).run();

  // CP名を自動命名する場合のみ拠点名を一括取得
  const locNames = new Map<string, string>();
  if (name_mode === 'auto') {
    const locRows = await db.prepare('SELECT id, name FROM locations WHERE org_id = ?').bind(orgId).all<{ id: string; name: string }>();
    locRows.results.forEach(l => locNames.set(l.id, l.name));
  }

  // チェックポイント生成
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const roleLocs: Record<string, string> = { ...(loc_a_id ? { A: loc_a_id } : {}), ...(loc_b_id ? { B: loc_b_id } : {}), ...(locs || {}) };
    const locId = (typeof roleLocs[step.loc_role] === 'string' ? roleLocs[step.loc_role] : '') || '';
    const name = name_mode === 'auto'
      ? (cpAutoName({ date, tod: Array.isArray(tods) ? tods[i] : '', locName: locNames.get(locId), direction: step.direction }) || step.name)
      : step.name;
    const cpId = `CP-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${i}`;
    await db.prepare(`
      INSERT INTO event_checkpoints (id, org_id, event_id, schedule_id, name, loc_id, direction, order_num)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).bind(cpId, orgId, eventId, schedId, name, locId, step.direction, i).run();
  }

  return c.json({ ok: true, schedule_id: schedId });
});

// 持ち出しリスト項目の更新
eventItemsRouter.put('/:eventId/items/:itemId', async (c) => {
  const orgId = c.get('orgId') as string;
  const { eventId, itemId } = c.req.param();
  const body = await c.req.json<any>();
  const fields: string[] = [];
  const values: any[] = [];
  if ('quantity' in body) { fields.push('quantity = ?'); values.push(body.quantity); }
  if ('skip_cps' in body) { fields.push('skip_cps = ?'); values.push(body.skip_cps ? JSON.stringify(body.skip_cps) : null); }
  if (fields.length === 0) return c.json({ ok: true });
  values.push(itemId, orgId, eventId);
  await c.env.DB.prepare(
    `UPDATE event_items SET ${fields.join(', ')} WHERE id = ? AND org_id = ? AND event_id = ?`
  ).bind(...values).run();
  return c.json({ ok: true });
});

// 持ち出しリスト項目の削除（チェック状態も削除）
eventItemsRouter.delete('/:eventId/items/:itemId', async (c) => {
  const orgId = c.get('orgId') as string;
  const { eventId, itemId } = c.req.param();
  const db = c.env.DB;
  await db.batch([
    db.prepare('DELETE FROM check_status WHERE org_id = ? AND event_id = ? AND event_item_id = ?').bind(orgId, eventId, itemId),
    db.prepare('DELETE FROM event_items WHERE id = ? AND org_id = ? AND event_id = ?').bind(itemId, orgId, eventId),
  ]);
  return c.json({ ok: true });
});

// チェックポイント削除（チェック状態も削除）
eventItemsRouter.delete('/:eventId/checkpoints/:cpId', async (c) => {
  const orgId = c.get('orgId') as string;
  const { eventId, cpId } = c.req.param();
  const db = c.env.DB;
  await db.batch([
    db.prepare('DELETE FROM check_status WHERE org_id = ? AND event_id = ? AND checkpoint_id = ?').bind(orgId, eventId, cpId),
    db.prepare('DELETE FROM event_checkpoints WHERE id = ? AND org_id = ? AND event_id = ?').bind(cpId, orgId, eventId),
  ]);
  return c.json({ ok: true });
});

// チェック状態の更新
eventItemsRouter.put('/:eventId/check', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');
  const { event_item_id, checkpoint_id, checked, operator, vehicle_id } = await c.req.json<any>();
  const db = c.env.DB;
  const now = new Date().toISOString();

  const vehicle = vehicle_id ? await getVehicle(db, orgId, vehicle_id) : null;
  if (vehicle_id && !vehicle) return c.json({ error: 'invalid vehicle' }, 400);

  const upsert = db.prepare(`
    INSERT INTO check_status (org_id, event_id, event_item_id, checkpoint_id, checked, checked_at, operator)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(org_id, event_id, event_item_id, checkpoint_id) DO UPDATE SET
      checked = excluded.checked,
      checked_at = excluded.checked_at,
      operator = excluded.operator
  `).bind(orgId, eventId, event_item_id, checkpoint_id, checked ? 1 : 0, now, operator || '');

  // 取消(checked=false)では機材の現在地・状態を戻さない（以降の移動履歴と整合しなくなるため）
  if (!checked) {
    await upsert.run();
    checkCpCompletion(c, eventId, checkpoint_id);
    return c.json({ ok: true, ...(vehicle ? { load_skipped: 'uncheck' } : {}) });
  }

  const item = await db.prepare(
    'SELECT item_type, item_id FROM event_items WHERE id = ? AND org_id = ? AND event_id = ?'
  ).bind(event_item_id, orgId, eventId).first<{ item_type: string; item_id: string | null }>();
  const cp = item?.item_type === 'equipment' && item.item_id
    ? await loadCp(db, orgId, eventId, checkpoint_id) : null;
  const effects = cp && item?.item_id
    ? await buildMoveStatements(db, orgId, cp, [item.item_id], operator || '', now) : [];

  // 積載先の車両が指定されていれば、発(または方向なし)のCPのときだけ同じ往復で積載する
  let loadStmts: D1PreparedStatement[] = [];
  let loadInfo: LoadResult | undefined;
  let loadSkipped: string | undefined;
  if (vehicle && cp && item?.item_id) {
    if (cp.direction === '着') loadSkipped = 'arrival_cp';
    else {
      const { stmts, ...info } = await buildLoadStatements(db, orgId, vehicle, [item.item_id], operator || '', now);
      loadStmts = stmts;
      loadInfo = info;
    }
  }
  await db.batch([upsert, ...effects, ...loadStmts]);
  checkCpCompletion(c, eventId, checkpoint_id);

  return c.json({ ok: true, ...(loadInfo ? { loaded: loadInfo } : {}), ...(loadSkipped ? { load_skipped: loadSkipped } : {}) });
});

// チェック状態一覧
eventItemsRouter.get('/:eventId/check', async (c) => {
  const orgId = c.get('orgId') as string;
  const eventId = c.req.param('eventId');

  const rows = await c.env.DB.prepare(
    'SELECT * FROM check_status WHERE org_id = ? AND event_id = ?'
  ).bind(orgId, eventId).all();
  return c.json(rows.results);
});
