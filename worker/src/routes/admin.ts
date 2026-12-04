import { Hono } from 'hono';
import type { AppType } from '../types';
import { hashPassword, clientIp, isLocked, recordFail, clearFails } from '../middleware/auth';

// 運営専用ルート（X-Admin-Secret ヘッダー必須）
export const adminRouter = new Hono<AppType>();

const ADMIN_BUCKET = '__admin__';
const ORG_ID_RE = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;
const RESERVED = new Set(['www', 'app', 'admin', 'api', 'mail', 'staging', 'preview', 'console', 'login', 'manage', 'signage', 'ns1', 'ns2']);
const enc = new TextEncoder();

async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([a, b].map(async s => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))));
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

function randomPassword(len = 16): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const limit = 256 - (256 % alphabet.length);
  let out = '';
  while (out.length < len) {
    for (const b of crypto.getRandomValues(new Uint8Array(len * 2))) {
      if (b < limit && out.length < len) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

const bad = (c: any, error: string, message: string, status = 400) => c.json({ error, message }, status);

adminRouter.use('*', async (c, next) => {
  const expected = c.env.ADMIN_SECRET;
  if (!expected) return c.json({ error: 'not_configured', message: 'ADMIN_SECRET not configured' }, 503);

  const db = c.env.DB;
  const ip = clientIp(c);
  if (await isLocked(db, ADMIN_BUCKET, ip)) return c.json({ error: 'too_many_attempts', message: 'too many attempts' }, 429);

  const given = c.req.header('X-Admin-Secret') || '';
  if (!given || !(await safeEqual(given, expected))) {
    await recordFail(db, ADMIN_BUCKET, ip);
    return c.json({ error: 'forbidden', message: 'forbidden' }, 403);
  }
  await clearFails(db, ADMIN_BUCKET, ip);
  return next();
});

// パスワード指定（password / generate_password / 省略=なし）を解決する
async function resolvePassword(body: any): Promise<{ hash: string | null; generated?: string } | { error: string }> {
  if (body.generate_password && (body.password === undefined || body.password === '')) {
    const generated = randomPassword();
    return { hash: await hashPassword(generated), generated };
  }
  if (body.password !== undefined && body.password !== null && body.password !== '') {
    if (typeof body.password !== 'string' || body.password.length < 6 || body.password.length > 128) {
      return { error: 'パスワードは6〜128文字にしてください' };
    }
    return { hash: await hashPassword(body.password) };
  }
  return { hash: null };
}

async function orgExists(db: D1Database, orgId: string): Promise<boolean> {
  return !!(await db.prepare('SELECT 1 AS x FROM organizations WHERE org_id = ?').bind(orgId).first());
}

// 団体一覧（機材数・イベント数・最終操作つき）
adminRouter.get('/orgs', async (c) => {
  const rows = await c.env.DB.prepare(`
    SELECT o.org_id, o.name, o.plan, o.created_at, o.archived_at,
           (o.password_hash IS NOT NULL AND o.password_hash != '') AS has_password,
           (SELECT COUNT(*) FROM equipment e WHERE e.org_id = o.org_id AND e.archived_at IS NULL) AS equipment_count,
           (SELECT COUNT(*) FROM events ev WHERE ev.org_id = o.org_id AND ev.archived_at IS NULL) AS event_count,
           (SELECT MAX(m.ts) FROM movement_log m WHERE m.org_id = o.org_id) AS last_activity
    FROM organizations o ORDER BY o.created_at DESC
  `).all<any>();
  return c.json(rows.results.map(r => ({ ...r, has_password: !!r.has_password })));
});

// 団体作成
adminRouter.post('/orgs', async (c) => {
  const body = await c.req.json<any>().catch(() => ({}));
  const db = c.env.DB;
  const orgId = String(body.org_id || '').trim();
  const name = String(body.name || '').trim();

  if (!ORG_ID_RE.test(orgId)) return bad(c, 'invalid_org_id', 'IDは3〜30文字の小文字英数字とハイフンで、先頭と末尾は英数字にしてください');
  if (RESERVED.has(orgId)) return bad(c, 'reserved_org_id', `「${orgId}」は予約語のため使えません`);
  if (!name || name.length > 100) return bad(c, 'invalid_name', '団体名は1〜100文字で入力してください');
  if (await orgExists(db, orgId)) return bad(c, 'duplicate', `「${orgId}」はすでに使われています`, 409);

  const pw = await resolvePassword(body);
  if ('error' in pw) return bad(c, 'invalid_password', pw.error);

  try {
    await db.prepare('INSERT INTO organizations (org_id, name, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .bind(orgId, name, pw.hash, new Date().toISOString()).run();
  } catch (e: any) {
    if (String(e?.message || e).includes('UNIQUE')) return bad(c, 'duplicate', `「${orgId}」はすでに使われています`, 409);
    throw e;
  }
  return c.json({ ok: true, org_id: orgId, ...(pw.generated ? { password: pw.generated } : {}) });
});

// 団体名の変更
adminRouter.put('/orgs/:orgId', async (c) => {
  const orgId = c.req.param('orgId');
  const body = await c.req.json<any>().catch(() => ({}));
  const name = String(body.name || '').trim();
  if (!name || name.length > 100) return bad(c, 'invalid_name', '団体名は1〜100文字で入力してください');
  if (!(await orgExists(c.env.DB, orgId))) return bad(c, 'not_found', '団体が見つかりません', 404);
  await c.env.DB.prepare('UPDATE organizations SET name = ? WHERE org_id = ?').bind(name, orgId).run();
  return c.json({ ok: true });
});

// 停止（論理削除）
adminRouter.delete('/orgs/:orgId', async (c) => {
  const orgId = c.req.param('orgId');
  if (!(await orgExists(c.env.DB, orgId))) return bad(c, 'not_found', '団体が見つかりません', 404);
  await c.env.DB.prepare('UPDATE organizations SET archived_at = ? WHERE org_id = ?').bind(new Date().toISOString(), orgId).run();
  return c.json({ ok: true });
});

// 復活
adminRouter.post('/orgs/:orgId/restore', async (c) => {
  const orgId = c.req.param('orgId');
  if (!(await orgExists(c.env.DB, orgId))) return bad(c, 'not_found', '団体が見つかりません', 404);
  await c.env.DB.prepare('UPDATE organizations SET archived_at = NULL WHERE org_id = ?').bind(orgId).run();
  return c.json({ ok: true });
});

// パスワードの再発行・解除（ハッシュが変わるので既存セッションは無効になる）
adminRouter.post('/orgs/:orgId/password', async (c) => {
  const orgId = c.req.param('orgId');
  const body = await c.req.json<any>().catch(() => ({}));
  if (!(await orgExists(c.env.DB, orgId))) return bad(c, 'not_found', '団体が見つかりません', 404);

  let hash: string | null = null;
  let generated: string | undefined;
  if (!body.remove) {
    const pw = await resolvePassword(body);
    if ('error' in pw) return bad(c, 'invalid_password', pw.error);
    if (!pw.hash) return bad(c, 'invalid_password', 'パスワードを指定するか、生成または解除を選んでください');
    hash = pw.hash; generated = pw.generated;
  }
  await c.env.DB.prepare('UPDATE organizations SET password_hash = ? WHERE org_id = ?').bind(hash, orgId).run();
  return c.json({ ok: true, ...(generated ? { password: generated } : {}) });
});

// 検証用団体向けのサンプルデータ投入（空の団体にだけ入れる。投入済みなら何もしない）
adminRouter.post('/orgs/:orgId/sample-data', async (c) => {
  const orgId = c.req.param('orgId');
  const db = c.env.DB;
  if (!(await orgExists(db, orgId))) return bad(c, 'not_found', '団体が見つかりません', 404);

  const marker = await db.prepare(`SELECT 1 AS x FROM locations WHERE org_id = ? AND id = 'LOC-001' AND note = 'サンプルデータ'`).bind(orgId).first();
  if (marker) return c.json({ ok: true, already: true });

  const counts = await db.batch([
    db.prepare('SELECT COUNT(*) AS n FROM locations WHERE org_id = ?').bind(orgId),
    db.prepare('SELECT COUNT(*) AS n FROM equipment WHERE org_id = ?').bind(orgId),
    db.prepare('SELECT COUNT(*) AS n FROM events WHERE org_id = ?').bind(orgId),
    db.prepare('SELECT COUNT(*) AS n FROM consumables WHERE org_id = ?').bind(orgId),
    db.prepare('SELECT COUNT(*) AS n FROM operators WHERE org_id = ?').bind(orgId),
  ]);
  if (counts.some(r => ((r.results[0] as any)?.n ?? 0) > 0)) {
    return bad(c, 'has_data', 'すでにデータがある団体にはサンプルデータを入れられません', 409);
  }

  const now = new Date().toISOString();
  const day = new Date(Date.now() + 9 * 3600e3 + 7 * 86400e3);
  const date = day.toISOString().slice(0, 10);
  const md = `${day.getUTCMonth() + 1}/${day.getUTCDate()}`;
  const NOTE = 'サンプルデータ';

  const loc = (id: string, name: string, type: string) =>
    db.prepare('INSERT OR IGNORE INTO locations (id, org_id, name, type, barcode, note) VALUES (?, ?, ?, ?, ?, ?)').bind(id, orgId, name, type, id, NOTE);
  const eq = (id: string, name: string, category: string, parent = '') =>
    db.prepare(`INSERT OR IGNORE INTO equipment (id, org_id, barcode, name, category, tags, model_no, home_loc, current_loc, status, note, inop, parent_id, created_at)
                VALUES (?, ?, ?, ?, ?, '', '', 'LOC-001', 'LOC-001', '在庫', ?, 0, ?, ?)`).bind(id, orgId, id, name, category, NOTE, parent, now);
  const cp = (n: number, name: string, locId: string, dir: string) =>
    db.prepare('INSERT OR IGNORE INTO event_checkpoints (id, org_id, event_id, schedule_id, name, loc_id, direction, order_num) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(`CP-SMP-0${n + 1}`, orgId, 'EV-001', 'SCH-001', name, locId, dir, n);
  const item = (n: number, equipmentId: string) =>
    db.prepare(`INSERT OR IGNORE INTO event_items (id, org_id, event_id, item_type, item_id, quantity) VALUES (?, ?, 'EV-001', 'equipment', ?, 1)`)
      .bind(`EI-SMP-${String(n).padStart(2, '0')}`, orgId, equipmentId);
  const csm = (id: string, name: string, spec: string, unit: string, cond: number) =>
    db.prepare(`INSERT OR IGNORE INTO consumables (id, org_id, name, name_normalized, spec, unit, stock_enabled, condition_enabled) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`)
      .bind(id, orgId, name, name.normalize('NFKC').toLowerCase(), spec, unit, cond);

  const equipment: [string, string, string, string?][] = [
    ['MXR-001', 'サンプルミキサー', 'ミキサー'], ['AMP-001', 'サンプルアンプ', 'アンプ'],
    ['SPK-001', 'サンプルスピーカーA', 'スピーカー'], ['SPK-002', 'サンプルスピーカーB', 'スピーカー'],
    ['MIC-001', 'サンプルマイクA', 'マイク'], ['MIC-002', 'サンプルマイクB', 'マイク'],
    ['CON-001', 'サンプルケーブルケース', 'コンテナ'],
    ['XX3-001', 'XLRケーブル 3m（1）', 'ケーブル', 'CON-001'], ['XX3-002', 'XLRケーブル 3m（2）', 'ケーブル', 'CON-001'],
    ['STD-001', 'サンプルスタンド', 'スタンド'],
  ];
  const listed = ['MXR-001', 'AMP-001', 'SPK-001', 'SPK-002', 'MIC-001', 'MIC-002', 'CON-001', 'STD-001'];

  await db.batch([
    loc('LOC-001', '部室', 'permanent'), loc('LOC-002', '会場', 'venue'), loc('LOC-003', '機材車①', 'vehicle'),
    ...equipment.map(([id, name, cat, parent]) => eq(id, name, cat, parent || '')),
    db.prepare('INSERT OR IGNORE INTO operators (id, org_id, name) VALUES (?, ?, ?)').bind('OP-001', orgId, 'サンプル作業者A'),
    db.prepare('INSERT OR IGNORE INTO operators (id, org_id, name) VALUES (?, ?, ?)').bind('OP-002', orgId, 'サンプル作業者B'),
    db.prepare(`INSERT OR IGNORE INTO events (id, org_id, name, note, status, created_at) VALUES ('EV-001', ?, 'サンプルイベント', ?, '準備中', ?)`).bind(orgId, NOTE, now),
    db.prepare(`INSERT OR IGNORE INTO event_schedules (id, org_id, event_id, date, label, order_num) VALUES ('SCH-001', ?, 'EV-001', ?, ?, 0)`).bind(orgId, date, `${md}（1日目）`),
    cp(0, `${md} 朝 部室 出発`, 'LOC-001', '発'), cp(1, `${md} 朝 会場 到着`, 'LOC-002', '着'),
    cp(2, `${md} 夕 会場 出発`, 'LOC-002', '発'), cp(3, `${md} 夕 部室 到着`, 'LOC-001', '着'),
    ...listed.map((id, i) => item(i + 1, id)),
    csm('CSM-001', 'ガムテープ', '白 50mm', '個', 0), csm('CSM-002', '単3電池', 'アルカリ', '本', 1),
    db.prepare(`INSERT OR IGNORE INTO consumable_stocks (consumable_id, org_id, loc_id, quantity, qty_new, qty_used, qty_disposed) VALUES ('CSM-001', ?, 'LOC-001', 5, 0, 0, 0)`).bind(orgId),
    db.prepare(`INSERT OR IGNORE INTO consumable_stocks (consumable_id, org_id, loc_id, quantity, qty_new, qty_used, qty_disposed) VALUES ('CSM-002', ?, 'LOC-001', 0, 8, 2, 0)`).bind(orgId),
  ]);
  return c.json({ ok: true, inserted: { locations: 3, equipment: equipment.length, operators: 2, events: 1, checkpoints: 4, consumables: 2 } });
});
