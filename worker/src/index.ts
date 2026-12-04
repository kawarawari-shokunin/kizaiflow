import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { authRouter } from './routes/auth';
import { equipmentRouter } from './routes/equipment';
import { locationsRouter } from './routes/locations';
import { eventsRouter } from './routes/events';
import { eventItemsRouter } from './routes/event-items';
import { consumablesRouter } from './routes/consumables';
import { eventConsumablesRouter } from './routes/event-consumables';
import { USAGE_SELECT } from './lib/consumable-stock';
import { snippetsRouter } from './routes/snippets';
import { logsRouter } from './routes/logs';
import { archiveRouter } from './routes/archive';
import { adminRouter } from './routes/admin';
import { vehiclesRouter } from './routes/vehicles';
import { operatorsRouter } from './routes/operators';
import { signageRouter } from './routes/signage';
import { orgRouter } from './routes/org';
import { getOrgId, checkPassword } from './middleware/auth';
import { notifyRouter } from './routes/notify';
import type { Env, AppType } from './types';

const app = new Hono<AppType>();

// CORS（サブドメインワイルドカード許可）
app.use('*', cors({
  origin: (origin) => {
    if (!origin) return origin;
    if (origin.endsWith('.kizaiflow.pages.dev')) return origin;
    if (origin.endsWith('.kizaiflow.dev')) return origin;
    if (origin === 'http://localhost:5173') return origin;
    return null;
  },
  credentials: true,
}));

// サブドメインから org_id を抽出
app.use('*', getOrgId);

// パスワード認証チェック（/api/* に適用）
app.use('/api/*', checkPassword);

// ===== ルーティング =====
app.route('/api/auth',        authRouter);
app.route('/api/equipment',   equipmentRouter);
app.route('/api/locations',   locationsRouter);
app.route('/api/events',      eventsRouter);
app.route('/api/events',      eventItemsRouter);  // /:eventId/items など
app.route('/api/consumables', consumablesRouter);
app.route('/api/events',      eventConsumablesRouter);
app.route('/api/snippets',    snippetsRouter);
app.route('/api/logs',        logsRouter);
app.route('/api/vehicles',    vehiclesRouter);
app.route('/api/operators',   operatorsRouter);
app.route('/api/signage',     signageRouter);
app.route('/api/org',         orgRouter);
app.route('/api/archive',     archiveRouter);
app.route('/api/notify',      notifyRouter);
app.route('/admin',          adminRouter);

// ===== 初期データ一括取得 =====
app.get('/api/init', async (c) => {
  const orgId = c.get('orgId') as string;
  const db = c.env.DB;

  const [equipment, locations, consumables, events, operators, snippets, cpTemplates] = await Promise.all([
    db.prepare('SELECT * FROM equipment      WHERE org_id = ? AND archived_at IS NULL ORDER BY id').bind(orgId).all(),
    db.prepare('SELECT * FROM locations      WHERE org_id = ? AND archived_at IS NULL ORDER BY name').bind(orgId).all(),
    db.prepare(`${USAGE_SELECT} WHERE c.org_id = ? AND c.archived_at IS NULL ORDER BY c.name`).bind(orgId).all(),
    db.prepare('SELECT * FROM events         WHERE org_id = ? AND archived_at IS NULL ORDER BY created_at DESC').bind(orgId).all(),
    db.prepare('SELECT * FROM operators      WHERE org_id = ? AND archived_at IS NULL ORDER BY name').bind(orgId).all(),
    db.prepare('SELECT * FROM item_snippets  WHERE org_id = ? AND archived_at IS NULL ORDER BY name').bind(orgId).all(),
    db.prepare('SELECT * FROM checkpoint_templates WHERE org_id = ? ORDER BY name').bind(orgId).all(),
  ]);

  return c.json({
    equipment:    equipment.results,
    locations:    locations.results,
    consumables:  consumables.results,
    events:       events.results,
    operators:    operators.results,
    snippets:     snippets.results,
    cpTemplates:  cpTemplates.results,
  });
});

// ===== バーコードスキャン統合エンドポイント =====
// HIDスキャナ・カメラどちらからも同じエンドポイントで処理
app.get('/api/scan/:barcode', async (c) => {
  const orgId = c.get('orgId') as string;
  const barcode = c.req.param('barcode');
  const db = c.env.DB;

  // 機材バーコード検索
  const eq = await db.prepare(
    'SELECT * FROM equipment WHERE org_id = ? AND (barcode = ? OR id = ?) AND archived_at IS NULL'
  ).bind(orgId, barcode, barcode).first<any>();
  if (eq) {
    // コンテナ内にある場合は親コンテナ情報も返す（フロント側でunpack確認ダイアログ表示に使用）
    let container = null;
    if (eq.parent_id) {
      container = await db.prepare(
        'SELECT id, name FROM equipment WHERE id = ? AND org_id = ? AND archived_at IS NULL'
      ).bind(eq.parent_id, orgId).first<{ id: string; name: string }>();
    }
    return c.json({ type: 'equipment', data: eq, container });
  }

  // 拠点バーコード検索
  const loc = await db.prepare(
    'SELECT * FROM locations WHERE org_id = ? AND (barcode = ? OR id = ?) AND archived_at IS NULL'
  ).bind(orgId, barcode, barcode).first();
  if (loc) return c.json({ type: 'location', data: loc });

  // 消耗品JANコード検索
  const jan = await db.prepare(
    'SELECT consumable_id FROM consumable_jan_codes WHERE org_id = ? AND jan_code = ?'
  ).bind(orgId, barcode).first<{ consumable_id: string }>();
  if (jan) {
    const csm = await db.prepare(
      `${USAGE_SELECT} WHERE c.org_id = ? AND c.id = ? AND c.archived_at IS NULL`
    ).bind(orgId, jan.consumable_id).first();
    if (csm) return c.json({ type: 'consumable', data: csm });
  }

  return c.json({ type: 'unknown', data: null }, 404);
});

// ===== ページ配信 =====
import indexHtml   from '../../pages/index.html';
import mobileHtml  from '../../pages/mobile.html';
import scanHtml    from '../../pages/scan.html';
import driverHtml  from '../../pages/driver.html';
import signageHtml from '../../pages/signage.html';
import manageHtml  from '../../pages/manage.html';
import adminConsoleHtml from '../../pages/admin-console.html';
import driverSw       from '../../pages/driver-sw.js';
import driverManifest from '../../pages/driver.webmanifest';
import loginJs        from '../../pages/login.js';
import icon192        from '../../pages/icons/driver-192.png';
import icon512        from '../../pages/icons/driver-512.png';
import iconApple      from '../../pages/icons/apple-touch-icon.png';
import iconFav        from '../../pages/icons/favicon.png';

app.get('/',        (c) => c.html(indexHtml as string));
app.get('/mobile',  (c) => c.html(mobileHtml as string));
app.get('/scan',    (c) => c.html(scanHtml as string));
app.get('/driver',  (c) => c.html(driverHtml as string));
app.get('/signage', (c) => c.html(signageHtml as string));
app.get('/manage',  (c) => c.html(manageHtml as string));
app.get('/admin-console', (c) => c.html(adminConsoleHtml as string));
app.get('/driver-sw.js', (c) => c.body(driverSw, 200, {
  'Content-Type': 'application/javascript; charset=utf-8',
  'Cache-Control': 'no-cache',
}));
app.get('/login.js', (c) => c.body(loginJs, 200, {
  'Content-Type': 'application/javascript; charset=utf-8',
  'Cache-Control': 'no-cache',
}));
const pngRoutes: Record<string, ArrayBuffer> = {
  '/icons/driver-192.png': icon192,
  '/icons/driver-512.png': icon512,
  '/icons/apple-touch-icon.png': iconApple,
  '/icons/favicon.png': iconFav,
};
for (const [path, png] of Object.entries(pngRoutes)) {
  app.get(path, (c) => c.body(png, 200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }));
}
app.get('/driver.webmanifest', (c) => c.body(driverManifest, 200, {
  'Content-Type': 'application/manifest+json; charset=utf-8',
}));

// ===== Cron: アーカイブ・削除処理 =====
export default {
  fetch: app.fetch,

  async scheduled(_event: ScheduledEvent, env: Env, _ctx: ExecutionContext) {
    const now = new Date();

    const sixMonthsAgo = new Date(now);
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

    const oneYearAgo = new Date(now);
    oneYearAgo.setFullYear(oneYearAgo.getFullYear() - 1);

    // 出納ログ: 6ヶ月超をアーカイブ
    await env.DB.prepare(
      'UPDATE movement_log SET archived = 1 WHERE ts < ? AND archived = 0'
    ).bind(sixMonthsAgo.toISOString()).run();

    await env.DB.prepare(
      'UPDATE simple_log SET archived = 1 WHERE ts < ? AND archived = 0'
    ).bind(sixMonthsAgo.toISOString()).run();

    // 出納ログ: 1年超を物理削除
    await env.DB.prepare(
      'DELETE FROM movement_log WHERE ts < ? AND archived = 1'
    ).bind(oneYearAgo.toISOString()).run();

    await env.DB.prepare(
      'DELETE FROM simple_log WHERE ts < ? AND archived = 1'
    ).bind(oneYearAgo.toISOString()).run();
  },
};
