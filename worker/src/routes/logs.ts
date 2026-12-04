import { Hono } from 'hono';
import type { AppType } from '../types';
import { buildLoanStatements, resolveReturnLoc } from '../lib/simple-loan';

export const logsRouter = new Hono<AppType>();

logsRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const limit = parseInt(c.req.query('limit') || '100', 10);
  const rows = await c.env.DB.prepare(
    'SELECT * FROM movement_log WHERE org_id = ? AND archived = 0 ORDER BY ts DESC LIMIT ?'
  ).bind(orgId, limit).all();
  return c.json(rows.results);
});

logsRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const now = new Date().toISOString();

  await c.env.DB.prepare(
    'INSERT INTO movement_log (org_id, ts, eq_id, action, loc, cp_id, operator, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(orgId, now, body.eq_id || '', body.action || '', body.loc || '', body.cp_id || '', body.operator || '', body.note || '').run();

  return c.json({ ok: true });
});

// 単発出納
logsRouter.get('/simple', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(
    'SELECT * FROM simple_log WHERE org_id = ? ORDER BY ts DESC LIMIT 200'
  ).bind(orgId).all();
  return c.json(rows.results);
});

logsRouter.post('/simple', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const type = body.type;
  if (type !== '出' && type !== '納') return c.json({ error: 'invalid type' }, 400);
  const operator = body.operator || '';
  const now = new Date().toISOString();

  const eq = body.eq_id
    ? await db.prepare('SELECT id, name, category, current_loc, status, archived_at FROM equipment WHERE id = ? AND org_id = ?')
        .bind(body.eq_id, orgId).first<any>()
    : null;
  const registered = !!eq && !eq.archived_at;

  let returnLoc = null;
  if (registered && type === '納') {
    if (!body.return_loc) return c.json({ error: 'return_loc required' }, 400);
    returnLoc = await resolveReturnLoc(db, orgId, body.return_loc);
    if (!returnLoc) return c.json({ error: 'invalid return_loc' }, 400);
  }

  let loan: Awaited<ReturnType<typeof buildLoanStatements>> | null = null;
  if (registered) {
    loan = await buildLoanStatements(db, orgId, eq, type, returnLoc, operator, now);
    if (loan.already) return c.json({ already: true, loc_id: loan.loc_id, loc_name: loan.loc_name, status: loan.status });
  }

  const rows = await db.prepare(
    `SELECT id FROM simple_log WHERE org_id = ? AND id LIKE 'SL-%'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `SL-${String(max + 1).padStart(3, '0')}`;

  const insertLog = db.prepare(
    'INSERT INTO simple_log (id, org_id, ts, eq_id, eq_name, operator, type, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(id, orgId, now, body.eq_id || '', registered ? eq.name : (body.eq_name || ''), operator, type, body.note || '');
  await db.batch([...(loan?.stmts ?? []), insertLog]);

  if (!loan) return c.json({ id, unregistered: true, loc_id: '', loc_name: '', status: '' });
  const res: any = { id, loc_id: loan.loc_id, loc_name: loan.loc_name, status: loan.status };
  if (loan.moved_from) res.moved_from = loan.moved_from;
  return c.json(res);
});

// ===== 検索（期間・機材・アクション・作業者で絞り込み、件数つき）=====
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const likeOf = (q: string) => `%${q.replace(/[\\%_]/g, m => '\\' + m)}%`;

// 日付(JST)の範囲を ISO(UTC) に。to はその日の終わり（翌日0時JST未満）
function jstRange(from: string, to: string): [string | null, string | null] | null {
  if ((from && !DATE_RE.test(from)) || (to && !DATE_RE.test(to))) return null;
  const start = from ? new Date(`${from}T00:00:00+09:00`).toISOString() : null;
  const end = to ? new Date(new Date(`${to}T00:00:00+09:00`).getTime() + 86400000).toISOString() : null;
  return [start, end];
}

function paging(c: any) {
  const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '50', 10) || 50, 1), 5000);
  const offset = Math.max(parseInt(c.req.query('offset') || '0', 10) || 0, 0);
  return { limit, offset };
}

logsRouter.get('/search', async (c) => {
  const orgId = c.get('orgId') as string;
  const range = jstRange(c.req.query('from') || '', c.req.query('to') || '');
  if (!range) return c.json({ error: 'invalid date' }, 400);
  const { limit, offset } = paging(c);
  const q = (c.req.query('q') || '').trim();
  const action = c.req.query('action') || '';
  const operator = (c.req.query('operator') || '').trim();
  const nameExpr = "COALESCE(NULLIF(m.eq_name, ''), e.name, '')";

  const where = ['m.org_id = ?'];
  const args: any[] = [orgId];
  if (c.req.query('archived') !== '1') where.push('m.archived = 0');
  if (range[0]) { where.push('m.ts >= ?'); args.push(range[0]); }
  if (range[1]) { where.push('m.ts < ?'); args.push(range[1]); }
  if (q) { where.push(`(m.eq_id LIKE ? ESCAPE '\\' OR ${nameExpr} LIKE ? ESCAPE '\\')`); args.push(likeOf(q), likeOf(q)); }
  if (action) { where.push('m.action = ?'); args.push(action); }
  if (operator) { where.push(`m.operator LIKE ? ESCAPE '\\'`); args.push(likeOf(operator)); }

  const from = 'FROM movement_log m LEFT JOIN equipment e ON e.id = m.eq_id AND e.org_id = m.org_id';
  const db = c.env.DB;
  const [rows, count, actions] = await db.batch([
    db.prepare(`SELECT m.id, m.ts, m.eq_id, ${nameExpr} AS eq_name, m.action, m.loc, m.cp_id, m.operator, m.note, m.archived
                ${from} WHERE ${where.join(' AND ')} ORDER BY m.ts DESC, m.id DESC LIMIT ? OFFSET ?`).bind(...args, limit, offset),
    db.prepare(`SELECT COUNT(*) AS n ${from} WHERE ${where.join(' AND ')}`).bind(...args),
    db.prepare(`SELECT DISTINCT action FROM movement_log WHERE org_id = ? AND action IS NOT NULL AND action != '' ORDER BY action`).bind(orgId),
  ]);
  return c.json({
    rows: rows.results,
    total: (count.results[0] as any)?.n ?? 0,
    actions: (actions.results as any[]).map(r => r.action),
  });
});

// 貸出中の機材（状態が '貸出中'）。since は単発出納で最後に「出」した日時
logsRouter.get('/simple/out', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;
  const out = `SELECT id FROM equipment WHERE org_id = ? AND status = '貸出中' AND archived_at IS NULL`;
  const [eqRes, logRes] = await db.batch([
    db.prepare(`SELECT id, name, category FROM equipment WHERE org_id = ? AND status = '貸出中' AND archived_at IS NULL`).bind(orgId),
    db.prepare(`SELECT eq_id, ts, operator FROM simple_log WHERE org_id = ? AND type = '出' AND archived = 0 AND eq_id IN (${out}) ORDER BY ts DESC`).bind(orgId, orgId),
  ]);
  const last = new Map<string, { ts: string; operator: string }>();
  for (const r of logRes.results as any[]) if (!last.has(r.eq_id)) last.set(r.eq_id, { ts: r.ts, operator: r.operator || '' });

  const jstDay = (t: number) => Math.floor((t + 9 * 3600000) / 86400000);
  const today = jstDay(Date.now());
  const rows = (eqRes.results as any[]).map(e => {
    const l = last.get(e.id);
    return {
      eq_id: e.id, name: e.name, category: e.category || '',
      since: l?.ts ?? null, operator: l?.operator ?? '',
      days: l ? Math.max(0, today - jstDay(new Date(l.ts).getTime())) : null,
    };
  });
  rows.sort((a, b) => (a.since === null ? 1 : 0) - (b.since === null ? 1 : 0) || (a.since || '').localeCompare(b.since || '') || a.eq_id.localeCompare(b.eq_id));
  return c.json(rows);
});

logsRouter.get('/simple/search', async (c) => {
  const orgId = c.get('orgId') as string;
  const range = jstRange(c.req.query('from') || '', c.req.query('to') || '');
  if (!range) return c.json({ error: 'invalid date' }, 400);
  const { limit, offset } = paging(c);
  const q = (c.req.query('q') || '').trim();
  const action = c.req.query('action') || '';
  const operator = (c.req.query('operator') || '').trim();
  const nameExpr = "COALESCE(NULLIF(s.eq_name, ''), e.name, '')";

  const where = ['s.org_id = ?'];
  const args: any[] = [orgId];
  if (c.req.query('archived') !== '1') where.push('s.archived = 0');
  if (range[0]) { where.push('s.ts >= ?'); args.push(range[0]); }
  if (range[1]) { where.push('s.ts < ?'); args.push(range[1]); }
  if (q) { where.push(`(s.eq_id LIKE ? ESCAPE '\\' OR ${nameExpr} LIKE ? ESCAPE '\\')`); args.push(likeOf(q), likeOf(q)); }
  if (action) { where.push('s.type = ?'); args.push(action); }
  if (operator) { where.push(`s.operator LIKE ? ESCAPE '\\'`); args.push(likeOf(operator)); }

  const from = 'FROM simple_log s LEFT JOIN equipment e ON e.id = s.eq_id AND e.org_id = s.org_id';
  const db = c.env.DB;
  const [rows, count, actions] = await db.batch([
    db.prepare(`SELECT s.id, s.ts, s.eq_id, ${nameExpr} AS eq_name, s.type AS action, s.operator, s.note, s.archived
                ${from} WHERE ${where.join(' AND ')} ORDER BY s.ts DESC, s.id DESC LIMIT ? OFFSET ?`).bind(...args, limit, offset),
    db.prepare(`SELECT COUNT(*) AS n ${from} WHERE ${where.join(' AND ')}`).bind(...args),
    db.prepare(`SELECT DISTINCT type FROM simple_log WHERE org_id = ? AND type IS NOT NULL AND type != '' ORDER BY type`).bind(orgId),
  ]);
  return c.json({
    rows: rows.results,
    total: (count.results[0] as any)?.n ?? 0,
    actions: (actions.results as any[]).map(r => r.type),
  });
});
