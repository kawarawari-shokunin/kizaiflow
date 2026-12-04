import { Hono } from 'hono';
import type { AppType } from '../types';

export const snippetsRouter = new Hono<AppType>();

// スニペット一覧
snippetsRouter.get('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(
    'SELECT * FROM item_snippets WHERE org_id = ? ORDER BY name'
  ).bind(orgId).all();
  return c.json(rows.results);
});

// ※ /cp-templates は /:id より前に定義すること（/:id に捕捉されるため）
// チェックポイントテンプレート一覧
snippetsRouter.get('/cp-templates', async (c) => {
  const orgId = c.get('orgId') as string;
  const rows = await c.env.DB.prepare(
    'SELECT * FROM checkpoint_templates WHERE org_id = ? ORDER BY name'
  ).bind(orgId).all();
  return c.json(rows.results);
});

// チェックポイントテンプレート作成
snippetsRouter.post('/cp-templates', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<{ name: string; steps: any[] }>();
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM checkpoint_templates WHERE org_id = ? AND id LIKE 'CPT-%'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `CPT-${String(max + 1).padStart(3, '0')}`;

  await db.prepare(
    'INSERT INTO checkpoint_templates (id, org_id, name, steps) VALUES (?, ?, ?, ?)'
  ).bind(id, orgId, body.name, JSON.stringify(body.steps)).run();

  return c.json({ id });
});

// スニペット詳細（明細含む）
snippetsRouter.get('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');

  const [snippet, lines] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM item_snippets WHERE id = ? AND org_id = ?').bind(id, orgId).first(),
    c.env.DB.prepare('SELECT * FROM item_snippet_lines WHERE snippet_id = ? AND org_id = ?').bind(id, orgId).all(),
  ]);

  return c.json({ ...snippet, lines: lines.results });
});

// スニペット作成
snippetsRouter.post('/', async (c) => {
  const orgId = c.get('orgId') as string;
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM item_snippets WHERE org_id = ? AND id LIKE 'SNP-%'`
  ).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `SNP-${String(max + 1).padStart(3, '0')}`;

  await db.prepare(
    'INSERT INTO item_snippets (id, org_id, name, note) VALUES (?, ?, ?, ?)'
  ).bind(id, orgId, body.name, body.note || '').run();

  // 明細も一緒に登録
  if (body.lines && Array.isArray(body.lines)) {
    for (let i = 0; i < body.lines.length; i++) {
      const line = body.lines[i];
      const lineId = `SNP-${String(max + 1).padStart(3, '0')}-L${String(i + 1).padStart(3, '0')}`;
      await db.prepare(`
        INSERT INTO item_snippet_lines (id, org_id, snippet_id, item_type, item_id, quantity)
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(lineId, orgId, id, line.item_type, line.item_id, line.quantity ?? 1).run();
    }
  }

  return c.json({ id });
});

// 明細追加
snippetsRouter.post('/:id/lines', async (c) => {
  const orgId = c.get('orgId') as string;
  const snippetId = c.req.param('id');
  const body = await c.req.json<any>();
  const db = c.env.DB;

  const rows = await db.prepare(
    `SELECT id FROM item_snippet_lines WHERE org_id = ? AND id LIKE ?`
  ).bind(orgId, `${snippetId}-L%`).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-L')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  const id = `${snippetId}-L${String(max + 1).padStart(3, '0')}`;

  await db.prepare(`
    INSERT INTO item_snippet_lines (id, org_id, snippet_id, item_type, item_id, quantity)
    VALUES (?, ?, ?, ?, ?, ?)
  `).bind(id, orgId, snippetId, body.item_type, body.item_id, body.quantity ?? 1).run();

  return c.json({ id });
});

// スニペット削除
snippetsRouter.delete('/:id', async (c) => {
  const orgId = c.get('orgId') as string;
  const id = c.req.param('id');
  const db = c.env.DB;

  await db.prepare('DELETE FROM item_snippets WHERE id = ? AND org_id = ?').bind(id, orgId).run();
  await db.prepare('DELETE FROM item_snippet_lines WHERE snippet_id = ? AND org_id = ?').bind(id, orgId).run();

  return c.json({ ok: true });
});
