import { Hono } from 'hono';
import type { AppType } from '../types';

export const snippetsRouter = new Hono<AppType>();

const TYPES = ['equipment', 'consumable'];
const isQty = (n: any) => Number.isInteger(n) && n >= 1 && n <= 9999;

async function existingIds(db: D1Database, table: 'equipment' | 'consumables', orgId: string, ids: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (let i = 0; i < ids.length; i += 80) {
    const part = ids.slice(i, i + 80);
    const rows = await db.prepare(
      `SELECT id FROM ${table} WHERE org_id = ? AND archived_at IS NULL AND id IN (${part.map(() => '?').join(',')})`
    ).bind(orgId, ...part).all<{ id: string }>();
    rows.results.forEach(r => found.add(r.id));
  }
  return found;
}

// 明細を追加（重複・存在しない項目は skipped）。SNP-001-I001 形式で採番
async function addItems(db: D1Database, orgId: string, snippetId: string, items: any[]) {
  const have = await db.prepare(
    'SELECT item_type, item_id FROM item_snippet_items WHERE org_id = ? AND snippet_id = ?'
  ).bind(orgId, snippetId).all<{ item_type: string; item_id: string }>();
  const seen = new Set(have.results.map(r => `${r.item_type}|${r.item_id}`));

  const want = items.filter(i => i && TYPES.includes(i.item_type) && typeof i.item_id === 'string' && i.item_id);
  const [eq, cs] = await Promise.all([
    existingIds(db, 'equipment', orgId, want.filter(i => i.item_type === 'equipment').map(i => i.item_id)),
    existingIds(db, 'consumables', orgId, want.filter(i => i.item_type === 'consumable').map(i => i.item_id)),
  ]);

  const ids = await db.prepare(
    'SELECT id FROM item_snippet_items WHERE org_id = ? AND snippet_id = ? AND id GLOB ?'
  ).bind(orgId, snippetId, `${snippetId}-I*`).all<{ id: string }>();
  let max = ids.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-I')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);

  const stmts: D1PreparedStatement[] = [];
  const created: string[] = [];
  for (const it of want) {
    const key = `${it.item_type}|${it.item_id}`;
    const exists = it.item_type === 'equipment' ? eq.has(it.item_id) : cs.has(it.item_id);
    if (seen.has(key) || !exists) continue;
    seen.add(key);
    const qty = it.quantity === undefined ? 1 : it.quantity;
    if (!isQty(qty)) continue;
    const id = `${snippetId}-I${String(++max).padStart(3, '0')}`;
    created.push(id);
    stmts.push(db.prepare(
      'INSERT INTO item_snippet_items (id, org_id, snippet_id, item_type, item_id, quantity) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(id, orgId, snippetId, it.item_type, it.item_id, qty));
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return { added: created.length, skipped: items.length - created.length, ids: created };
}

// ===== スニペット一覧（機材/消耗品の件数つき） =====
snippetsRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(`
    SELECT s.*,
      (SELECT COUNT(*) FROM item_snippet_items i WHERE i.org_id = s.org_id AND i.snippet_id = s.id AND i.item_type = 'equipment')  AS equipment_count,
      (SELECT COUNT(*) FROM item_snippet_items i WHERE i.org_id = s.org_id AND i.snippet_id = s.id AND i.item_type = 'consumable') AS consumable_count
    FROM item_snippets s WHERE s.org_id = ? AND s.archived_at IS NULL ORDER BY s.name
  `).bind(orgId).all();
  return c.json(rows.results);
});

// ===== チェックポイントテンプレート（/:id より前に定義すること） =====
function cleanSteps(raw: any): { name: string; direction: string; loc_role: string }[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) return null;
  const out = [];
  for (const s of raw) {
    const name = typeof s?.name === 'string' ? s.name.trim() : '';
    if (!name || name.length > 40) return null;
    if (s.direction !== '発' && s.direction !== '着') return null;
    if (typeof s.loc_role !== 'string' || !/^[A-Z]$/.test(s.loc_role)) return null;
    out.push({ name, direction: s.direction, loc_role: s.loc_role });
  }
  return out;
}

snippetsRouter.get('/cp-templates', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(
    'SELECT * FROM checkpoint_templates WHERE org_id = ? ORDER BY name'
  ).bind(orgId).all();
  return c.json(rows.results);
});

snippetsRouter.post('/cp-templates', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<{ name: string; steps: any[] }>();
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const steps = cleanSteps(body.steps);
  if (!name) return c.json({ error: 'name required' }, 400);
  if (!steps) return c.json({ error: 'invalid steps' }, 400);
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM checkpoint_templates WHERE org_id = ? AND id GLOB 'CPT-*'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `CPT-${String(max + 1).padStart(3, '0')}`;

  await db.prepare(
    'INSERT INTO checkpoint_templates (id, org_id, name, steps) VALUES (?, ?, ?, ?)'
  ).bind(id, orgId, name, JSON.stringify(steps)).run();
  return c.json({ id });
});

snippetsRouter.put('/cp-templates/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<{ name: string; steps: any[] }>();
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const steps = cleanSteps(body.steps);
  if (!name) return c.json({ error: 'name required' }, 400);
  if (!steps) return c.json({ error: 'invalid steps' }, 400);
  const res = await c.env.DB.prepare(
    'UPDATE checkpoint_templates SET name = ?, steps = ? WHERE id = ? AND org_id = ?'
  ).bind(name, JSON.stringify(steps), c.req.param('id'), orgId).run();
  if (!res.meta.changes) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

snippetsRouter.delete('/cp-templates/:id', async (c) => {
  const res = await c.env.DB.prepare(
    'DELETE FROM checkpoint_templates WHERE id = ? AND org_id = ?'
  ).bind(c.req.param('id'), c.get('orgId') as string).run();
  if (!res.meta.changes) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

// ===== スニペット =====
snippetsRouter.get('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const [snippet, lines] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM item_snippets WHERE id = ? AND org_id = ? AND archived_at IS NULL').bind(id, orgId).first(),
    c.env.DB.prepare('SELECT id, item_type, item_id, quantity FROM item_snippet_items WHERE snippet_id = ? AND org_id = ? ORDER BY id').bind(id, orgId).all(),
  ]);
  if (!snippet) return c.json({ error: 'not found' }, 404);
  return c.json({ ...snippet, lines: lines.results });
});

snippetsRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return c.json({ error: 'name required' }, 400);
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM item_snippets WHERE org_id = ? AND id GLOB 'SNP-[0-9]*'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `SNP-${String(max + 1).padStart(3, '0')}`;

  await db.prepare(
    'INSERT INTO item_snippets (id, org_id, name, note) VALUES (?, ?, ?, ?)'
  ).bind(id, orgId, name, body.note || '').run();

  const res = Array.isArray(body.lines) ? await addItems(db, orgId, id, body.lines) : { added: 0, skipped: 0 };
  return c.json({ id, added: res.added, skipped: res.skipped });
});

snippetsRouter.put('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return c.json({ error: 'name required' }, 400);
  const res = await c.env.DB.prepare(
    'UPDATE item_snippets SET name = ?, note = ? WHERE id = ? AND org_id = ?'
  ).bind(name, body.note || '', c.req.param('id'), orgId).run();
  if (!res.meta.changes) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

// 明細追加: 単体 {item_type,item_id,quantity} か {items:[…]}（重複・不明な項目は skipped）
snippetsRouter.post('/:id/lines', async (c) => {
  const orgId = c.get('orgId') as string;
  const snippetId = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const snip = await db.prepare('SELECT id FROM item_snippets WHERE id = ? AND org_id = ?').bind(snippetId, orgId).first();
  if (!snip) return c.json({ error: 'not found' }, 404);

  const items = Array.isArray(body.items) ? body.items : [body];
  if (items.length > 500) return c.json({ error: 'too many items' }, 400);
  if (items.some((i: any) => !i || !TYPES.includes(i.item_type))) return c.json({ error: 'invalid item_type' }, 400);

  const res = await addItems(db, orgId, snippetId, items);
  if (!Array.isArray(body.items) && res.added === 0) return c.json({ error: 'duplicate or not found', ...res }, 400);
  return c.json({ ...res, id: res.ids[0] });
});

snippetsRouter.put('/:id/lines/:lineId', async (c) => {
  const { quantity } = await c.req.json<{ quantity: number }>();
  if (!isQty(quantity)) return c.json({ error: 'invalid quantity' }, 400);
  const res = await c.env.DB.prepare(
    'UPDATE item_snippet_items SET quantity = ? WHERE id = ? AND snippet_id = ? AND org_id = ?'
  ).bind(quantity, c.req.param('lineId'), c.req.param('id'), c.get('orgId') as string).run();
  if (!res.meta.changes) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

snippetsRouter.delete('/:id/lines/:lineId', async (c) => {
  const res = await c.env.DB.prepare(
    'DELETE FROM item_snippet_items WHERE id = ? AND snippet_id = ? AND org_id = ?'
  ).bind(c.req.param('lineId'), c.req.param('id'), c.get('orgId') as string).run();
  if (!res.meta.changes) return c.json({ error: 'not found' }, 404);
  return c.json({ ok: true });
});

snippetsRouter.delete('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const db = c.env.DB;
  await db.batch([
    db.prepare('DELETE FROM item_snippet_items WHERE snippet_id = ? AND org_id = ?').bind(id, orgId),
    db.prepare('DELETE FROM item_snippet_lines WHERE snippet_id = ? AND org_id = ?').bind(id, orgId),
    db.prepare('DELETE FROM item_snippets WHERE id = ? AND org_id = ?').bind(id, orgId),
  ]);
  return c.json({ ok: true });
});
