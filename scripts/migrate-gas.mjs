// GAS版スプレッドシートのダンプ(JSON) → kizaiflow D1 の移行SQLを生成する（データは含まない）
// 使い方: node scripts/migrate-gas.mjs <dump.json> <outDir> [--org tba] [--baseline seed.sql]
//                                      [--include EV-003,EV-004] [--exclude EV-005] [--max-bytes 38000]
// dump.json のキー: locations, equipment, operators, events, routes, checkpoints, eventItems,
//   checkStatus, movementLog, simpleLog, vehicleGps（各シートの values をそのまま。1行目はヘッダー）
// 出力: 00-optional-cleanup-test-data.sql, 01〜07-*.sql, 99-rollback.sql, summary.json
// 生成SQLは冪等。既存の行は上書きしない（移行対象イベントの name/status と、空欄の型番・メモの補完を除く）。
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const [dumpPath, outDir] = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
if (!dumpPath || !outDir) { console.error('usage: migrate-gas.mjs <dump.json> <outDir>'); process.exit(1); }
const ORG = flag('--org') || 'tba';
const baselinePath = flag('--baseline');
const forceInclude = (flag('--include') || '').split(',').filter(Boolean);
const forceExclude = (flag('--exclude') || '').split(',').filter(Boolean);
const MAX_FILE = parseInt(flag('--max-bytes') || '38000', 10);

const dump = JSON.parse(fs.readFileSync(dumpPath, 'utf8'));
fs.mkdirSync(outDir, { recursive: true });

const warn = [];
const stats = {};
const w = (m) => warn.push(m);
const cell = (r, i) => (r[i] == null ? '' : String(r[i]).trim());
const q = (s) => `'${String(s ?? '').replace(/'/g, "''")}'`;
const qn = (s) => (s === '' || s == null ? 'NULL' : q(s));
const body = (rows) => rows.slice(1).filter(r => r.some(c => String(c ?? '').trim() !== ''));
const isTrue = (v) => ['TRUE', 'true', '1', 'はい'].includes(String(v ?? '').trim());

function jstToIso(s) {
  const m = String(s ?? '').trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m;
  return new Date(Date.UTC(+y, +mo - 1, +d, +h - 9, +mi, +se)).toISOString();
}
function dayOf(s) {
  const m = String(s ?? '').match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  return m ? `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}` : '';
}
function hourOf(s) { const m = String(s ?? '').match(/(\d{1,2}):(\d{2})/); return m ? +m[1] : null; }
const tod = (h) => (h == null ? '' : h >= 5 && h < 10 ? '朝' : h >= 10 && h < 15 ? '昼' : h >= 15 && h < 18 ? '夕' : '夜');
const md = (day) => { const [, m, d] = day.split('-'); return `${+m}/${+d}`; };
const MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
const fixNote = (s) => s.replace(/[A-Z][a-z]{2} ([A-Z][a-z]{2}) (\d{1,2}) (\d{4}) \d\d:\d\d:\d\d GMT[+-]\d{4} \([^)]*\)/g,
  (_, mo, d, y) => `${y}-${String(MON[mo] || 0).padStart(2, '0')}-${String(d).padStart(2, '0')}`);

// ---------- 拠点 ----------
const LOC_TYPE = { 部室: 'permanent', 臨時: 'venue', 会場: 'venue', 外部: 'venue', 機材車: 'vehicle', 台車: 'cart', 収納: 'storage' };
const locs = [];
for (const r of body(dump.locations)) {
  const t = cell(r, 2);
  if (t && !LOC_TYPE[t]) w(`拠点 ${cell(r, 0)} の種別「${t}」は未知のため permanent にした`);
  locs.push({ id: cell(r, 0), name: cell(r, 1), type: LOC_TYPE[t] || 'permanent', barcode: cell(r, 3) || cell(r, 0), note: cell(r, 4), typeJa: t });
}
const locIds = new Set(locs.map(l => l.id));
const locByName = new Map(locs.map(l => [l.name, l]));

// ---------- 機材 ----------
const eqs = []; const eqSeen = new Set(); const eqDup = [];
for (const r of body(dump.equipment)) {
  const id = cell(r, 0), name = cell(r, 2);
  if (!id || !name) { w(`機材行をスキップ（IDまたは名前なし）: ${id || '(ID空)'}`); continue; }
  if (eqSeen.has(id)) { eqDup.push(id); continue; }
  eqSeen.add(id);
  let home = cell(r, 5), cur = cell(r, 6);
  for (const [k, v] of [['定置場所', home], ['現在地', cur]]) if (v && !locIds.has(v)) w(`機材 ${id} の${k}「${v}」は存在しない拠点IDのため空にした`);
  if (home && !locIds.has(home)) home = '';
  if (cur && !locIds.has(cur)) cur = '';
  const st = cell(r, 7);
  const parent = cell(r, 10);
  eqs.push({
    id, barcode: cell(r, 1) || id, name, category: cell(r, 3), tags: cell(r, 4), home, cur,
    status: st === '移動中' ? '移動中' : '在庫', statusRaw: st, note: fixNote(cell(r, 8)),
    created: jstToIso(cell(r, 9)) || new Date().toISOString(), parent, model: cell(r, 11), inop: isTrue(cell(r, 12)) ? 1 : 0,
  });
}
if (eqDup.length) w(`機材ID重複（先勝ち）: ${eqDup.join(', ')}`);
const eqById = new Map(eqs.map(e => [e.id, e]));
for (const e of eqs) if (e.parent && !eqById.has(e.parent)) { w(`機材 ${e.id} の親コンテナ「${e.parent}」が存在しないため空にした`); e.parent = ''; }
const badStatus = eqs.filter(e => e.statusRaw && e.statusRaw !== e.status);
if (badStatus.length) w(`状態が在庫/移動中以外の機材 ${badStatus.length} 件を在庫にした`);

// ---------- ベースライン（本番の現状に近いseed）----------
const baselineEq = new Set();
if (baselinePath) {
  const t = fs.readFileSync(baselinePath, 'utf8');
  const m = t.match(/INSERT OR IGNORE INTO equipment[\s\S]*?;\s*(?=INSERT|$)/);
  if (m) for (const x of m[0].matchAll(/\('([^']+)','/g)) baselineEq.add(x[1]);
}

// ---------- イベント ----------
const events = body(dump.events).map(r => ({
  id: cell(r, 0), name: cell(r, 1), start: cell(r, 2), end: cell(r, 3), status: cell(r, 4), note: cell(r, 5), hook: cell(r, 6),
}));

// ---------- チェックポイント（列ずれに対応）----------
const cpMap = new Map(); const cpDup = []; let cpOld = 0, cpNew = 0;
for (const r of body(dump.checkpoints)) {
  const id = cell(r, 0), ev = cell(r, 1);
  const rest = r.slice(2).map(x => String(x ?? '').trim());
  let route = '', order, date, loc, dir;
  if (rest.length >= 5) { [route, order, date, loc, dir] = rest; cpNew++; }
  else if (rest.length === 4) { [order, date, loc, dir] = rest; cpOld++; }
  else { w(`CP ${id} は列数が想定外（${r.length}列）のためスキップ`); continue; }
  if (dir !== '発' && dir !== '着') { w(`CP ${id} の方向「${dir}」が不正のためスキップ`); continue; }
  const cp = { id, ev, route, order: parseInt(order, 10) || 0, date, loc, dir };
  const prev = cpMap.get(id);
  if (prev) { cpDup.push(id); if (JSON.stringify(prev) !== JSON.stringify(cp)) w(`CP ${id} の重複行で内容が異なる（先勝ち）`); continue; }
  cpMap.set(id, cp);
}
const cps = [...cpMap.values()];

// ---------- 持ち出しリスト ----------
const rawItems = body(dump.eventItems).map(r => ({ ev: cell(r, 0), eq: cell(r, 1), spec: cell(r, 2) }));

// ---------- 移行対象イベントの選別 ----------
const sig = (e) => `${e.name}|${e.start}|${e.end}`;
const hasData = (e) => rawItems.some(i => i.ev === e.id) || cps.some(c => c.ev === e.id);
const decisions = [];
for (const e of events) {
  let keep = true, reason = '';
  if (e.status === '常設') { keep = false; reason = '常設の「日常貸出」。kizaiflow では単発出納に置き換えたため'; }
  else if (/^テスト/.test(e.name)) { keep = false; reason = '名前が「テスト」で始まる（テスト用）'; }
  else {
    const same = events.filter(o => sig(o) === sig(e));
    if (same.length > 1 && !hasData(e) && same.some(o => o !== e && hasData(o))) { keep = false; reason = '同名・同日程のイベントと重複し、持ち出しリストもCPも空'; }
  }
  if (forceInclude.includes(e.id)) { keep = true; reason = '--include で指定'; }
  if (forceExclude.includes(e.id)) { keep = false; reason = '--exclude で指定'; }
  decisions.push({ id: e.id, name: e.name, keep, reason, event: e });
}
const kept = decisions.filter(d => d.keep).map(d => d.event);
const keptIds = new Set(kept.map(e => e.id));
const excluded = decisions.filter(d => !d.keep);

// ---------- 日程・CP ----------
const routeOf = (cp) => (/^RT-/.test(cp.route) ? cp.route : '');
const schedules = []; const cpRows = []; const cpIdsByEvent = new Map();
for (const e of kept) {
  const mine = cps.filter(c => c.ev === e.id);
  const days = [...new Set(mine.map(c => dayOf(c.date)).filter(Boolean))].sort();
  if (mine.some(c => !dayOf(c.date))) w(`イベント ${e.id} に日付を解釈できないCPがある（スキップ）`);
  days.forEach((day, i) => {
    const sid = `SCH-${e.id}-${String(i + 1).padStart(2, '0')}`;
    schedules.push({ id: sid, ev: e.id, date: day, label: `${md(day)}（${i + 1}日目）`, order: i });
    mine.filter(c => dayOf(c.date) === day)
      .sort((a, b) => routeOf(a).localeCompare(routeOf(b)) || a.order - b.order)
      .forEach((c, j) => {
        const name = [md(day), tod(hourOf(c.date)), c.loc, c.dir === '発' ? '出発' : '到着'].filter(Boolean).join(' ');
        cpRows.push({ ...c, sid, name, idx: j });
      });
  });
  cpIdsByEvent.set(e.id, new Set(cpRows.filter(c => c.ev === e.id).map(c => c.id)));
}

// 新規作成する外部拠点（CPの場所名が既存拠点に無いもの）
const newVenues = [];
for (const c of cpRows) {
  if (c.loc && !locByName.has(c.loc) && !newVenues.find(v => v.name === c.loc)) newVenues.push({ name: c.loc, ev: kept.find(e => e.id === c.ev).name });
}

// ---------- 持ち出しリスト → event_items ----------
const items = []; const itemSkipped = [];
for (const it of rawItems) {
  if (!keptIds.has(it.ev)) continue;
  if (!eqById.has(it.eq)) { itemSkipped.push(it); continue; }
  if (items.find(x => x.ev === it.ev && x.eq === it.eq)) continue;
  const evCps = cpRows.filter(c => c.ev === it.ev);
  const skip = new Set(); const allowed = new Set();
  for (const tok of it.spec.split(',').map(s => s.trim()).filter(Boolean)) {
    if (/^RT-/.test(tok)) allowed.add(tok); else skip.add(tok);
  }
  if (allowed.size) for (const c of evCps) if (routeOf(c) && !allowed.has(routeOf(c))) skip.add(c.id);
  const valid = [...skip].filter(id => evCps.some(c => c.id === id));
  const bad = [...skip].filter(id => !evCps.some(c => c.id === id));
  if (bad.length) w(`持ち出し ${it.ev}/${it.eq} のスキップ指定のうち存在しないCP ${bad.length} 件を無視`);
  items.push({ ...it, skip: valid });
}

// ---------- チェック状態 ----------
const checks = new Map(); let checkSkipped = 0, checkUnchecked = 0;
for (const r of body(dump.checkStatus)) {
  const ev = cell(r, 0), eq = cell(r, 1), cp = cell(r, 2);
  if (!keptIds.has(ev)) { checkSkipped++; continue; }
  if (!items.find(i => i.ev === ev && i.eq === eq) || !(cpIdsByEvent.get(ev) || new Set()).has(cp)) { checkSkipped++; continue; }
  if (!isTrue(cell(r, 3))) { checkUnchecked++; continue; }
  const at = jstToIso(cell(r, 4));
  const key = `${ev}|${eq}|${cp}`;
  const prev = checks.get(key);
  if (!prev || (at && (!prev.at || at > prev.at))) checks.set(key, { ev, eq, cp, at, op: cell(r, 5) });
}

// ---------- ログ ----------
const mlogs = []; let mlogSkipped = 0, mlogDup = 0; const mseen = new Set();
for (const r of body(dump.movementLog)) {
  const eq = cell(r, 1);
  const ts = jstToIso(cell(r, 0));
  if (!ts || !eqById.has(eq)) { mlogSkipped++; continue; }
  const k = `${ts}|${eq}|${cell(r, 2)}`;
  if (mseen.has(k)) { mlogDup++; continue; }
  mseen.add(k);
  mlogs.push({ ts, eq, name: eqById.get(eq).name, action: cell(r, 2), loc: cell(r, 3), cp: cell(r, 4), op: cell(r, 5), note: cell(r, 6) });
}
const slogs = []; let slogSkipped = 0;
for (const r of body(dump.simpleLog)) {
  const eq = cell(r, 2); const ts = jstToIso(cell(r, 1));
  const type = cell(r, 5);
  if (!ts || !eqById.has(eq) || (type !== '出' && type !== '納')) { slogSkipped++; continue; }
  slogs.push({ id: cell(r, 0), ts, eq, name: cell(r, 3) || eqById.get(eq).name, op: cell(r, 4), type, note: cell(r, 6) });
}
const gps = [];
for (const r of body(dump.vehicleGps)) {
  const id = cell(r, 0), lat = parseFloat(cell(r, 2)), lng = parseFloat(cell(r, 3));
  if (!locIds.has(id) || !Number.isFinite(lat) || !Number.isFinite(lng)) { w(`車両GPS ${id || '(ID空)'} をスキップ`); continue; }
  gps.push({ id, lat, lng, op: cell(r, 5), mode: cell(r, 6) === '回送' ? '回送' : '積載', at: jstToIso(cell(r, 4)) || new Date().toISOString() });
}

// ---------- Webhook ----------
const hooks = [];
for (const e of kept) {
  if (!e.hook) continue;
  if (/^https:\/\/(?:[a-z]+\.)?(discord|discordapp)\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(e.hook)) hooks.push({ ev: e.id, url: e.hook });
  else w(`イベント ${e.id} のWebhook URLは形式が不正のためスキップ`);
}

// ================= SQL 出力 =================
const files = [];
const fileNotes = {}; const emptyFiles = [];
function emit(name, header, statements) {
  if (!statements.length) { emptyFiles.push(name); fileNotes[name] = `${header}（SQLなし。ファイルは作らない）`; return; }
  const parts = []; let cur = [];
  let size = 0;
  for (const s of statements) {
    if (size + s.length > MAX_FILE && cur.length) { parts.push(cur); cur = []; size = 0; }
    cur.push(s); size += s.length + 1;
  }
  if (cur.length) parts.push(cur);
  parts.forEach((p, i) => {
    const fname = parts.length > 1 ? name.replace(/\.sql$/, `-${i + 1}of${parts.length}.sql`) : name;
    fs.writeFileSync(path.join(outDir, fname), p.join('\n') + '\n');
    fileNotes[fname] = `${header}${parts.length > 1 ? `（${i + 1}/${parts.length}）` : ''}`;
    files.push(fname);
  });
}
const nextId = (table, prefix, pad, colLen) =>
  `'${prefix}' || printf('%0${pad}d', COALESCE((SELECT MAX(CAST(substr(id, ${colLen}) AS INTEGER)) FROM ${table} WHERE org_id = ${q(ORG)} AND id GLOB '${prefix}[0-9]*'), 0) + 1)`;

// 01 拠点
{
  const st = [];
  if (locs.length) st.push(`INSERT OR IGNORE INTO locations (id, org_id, name, type, barcode, note) VALUES\n${locs.map(l => `(${q(l.id)}, ${q(ORG)}, ${q(l.name)}, ${q(l.type)}, ${q(l.barcode)}, ${q(l.note)})`).join(',\n')};`);
  for (const v of newVenues) {
    st.push(`INSERT INTO locations (id, org_id, name, type, barcode, note)\nSELECT n.id, ${q(ORG)}, ${q(v.name)}, 'venue', n.id, ${q(`GAS移行（${v.ev}）`)}\nFROM (SELECT ${nextId('locations', 'LOC-', 3, 5)} AS id) n\nWHERE NOT EXISTS (SELECT 1 FROM locations WHERE org_id = ${q(ORG)} AND name = ${q(v.name)});`);
  }
  emit('01-locations.sql', `拠点 ${locs.length}件（既存はそのまま）＋ CPで使う外部拠点の新規作成 ${newVenues.length}件`, st);
}
// 02 機材
{
  const st = []; const rows = eqs.map(e => `(${q(e.id)}, ${q(ORG)}, ${q(e.barcode)}, ${q(e.name)}, ${q(e.category)}, ${q(e.tags)}, ${q(e.model)}, ${q(e.home)}, ${q(e.cur)}, ${q(e.status)}, ${q(e.note)}, ${e.inop}, ${q(e.parent)}, ${q(e.created)})`);
  for (let i = 0; i < rows.length; i += 25) st.push(`INSERT OR IGNORE INTO equipment (id, org_id, barcode, name, category, tags, model_no, home_loc, current_loc, status, note, inop, parent_id, created_at) VALUES\n${rows.slice(i, i + 25).join(',\n')};`);
  const fill = eqs.filter(e => e.model || e.note);
  if (fill.length) st.push(`WITH v(id, model_no, note) AS (VALUES\n${fill.map(e => `(${q(e.id)}, ${q(e.model)}, ${q(e.note)})`).join(',\n')})\nUPDATE equipment SET\n  model_no = CASE WHEN COALESCE(model_no, '') = '' THEN (SELECT v.model_no FROM v WHERE v.id = equipment.id) ELSE model_no END,\n  note = CASE WHEN COALESCE(note, '') = '' THEN (SELECT v.note FROM v WHERE v.id = equipment.id) ELSE note END\nWHERE org_id = ${q(ORG)} AND id IN (SELECT id FROM v);`);
  emit('02-equipment.sql', `機材 ${eqs.length}件（既存IDは変更しない。空欄の型番・メモのみ補完）`, st);
}
// 03 作業者・イベント
{
  const st = [];
  for (const r of body(dump.operators)) {
    const name = cell(r, 0); if (!name) continue;
    st.push(`INSERT INTO operators (id, org_id, name)\nSELECT ${nextId('operators', 'OP-', 3, 4)}, ${q(ORG)}, ${q(name)}\nWHERE NOT EXISTS (SELECT 1 FROM operators WHERE org_id = ${q(ORG)} AND name = ${q(name)});`);
  }
  for (const e of kept) {
    const createdAt = jstToIso(e.start) || new Date().toISOString();
    st.push(`INSERT INTO events (id, org_id, name, note, status, created_at) VALUES (${q(e.id)}, ${q(ORG)}, ${q(e.name)}, ${q(e.note)}, '進行中', ${q(createdAt)})\nON CONFLICT(id, org_id) DO UPDATE SET name = excluded.name, status = excluded.status, note = CASE WHEN excluded.note != '' THEN excluded.note ELSE events.note END;`);
  }
  for (const h of hooks) st.push(`INSERT OR IGNORE INTO event_notify (org_id, event_id, discord_webhook_url, enabled) VALUES (${q(ORG)}, ${q(h.ev)}, ${q(h.url)}, 1);`);
  emit('03-operators-events.sql', `作業者・移行対象イベント ${kept.length}件（${kept.map(e => e.id).join(', ') || 'なし'}）`, st);
}
// 04 日程・CP・持ち出しリスト
{
  const st = [];
  if (schedules.length) st.push(`INSERT OR IGNORE INTO event_schedules (id, org_id, event_id, date, label, order_num) VALUES\n${schedules.map(s => `(${q(s.id)}, ${q(ORG)}, ${q(s.ev)}, ${q(s.date)}, ${q(s.label)}, ${s.order})`).join(',\n')};`);
  const locSel = (name) => `(SELECT id FROM locations WHERE org_id = ${q(ORG)} AND name = ${q(name)} AND archived_at IS NULL ORDER BY id LIMIT 1)`;
  for (let i = 0; i < cpRows.length; i += 20) {
    st.push(`INSERT OR IGNORE INTO event_checkpoints (id, org_id, event_id, schedule_id, name, loc_id, direction, order_num) VALUES\n${cpRows.slice(i, i + 20).map(c => `(${q(c.id)}, ${q(ORG)}, ${q(c.ev)}, ${q(c.sid)}, ${q(c.name)}, ${locSel(c.loc)}, ${q(c.dir)}, ${c.idx})`).join(',\n')};`);
  }
  for (const it of items) {
    st.push(`INSERT INTO event_items (id, org_id, event_id, item_type, item_id, quantity, skip_cps)\nSELECT ${nextId('event_items', 'EI-', 4, 4)}, ${q(ORG)}, ${q(it.ev)}, 'equipment', ${q(it.eq)}, 1, ${it.skip.length ? q(JSON.stringify(it.skip)) : 'NULL'}\nWHERE EXISTS (SELECT 1 FROM equipment WHERE org_id = ${q(ORG)} AND id = ${q(it.eq)})\n  AND EXISTS (SELECT 1 FROM events WHERE org_id = ${q(ORG)} AND id = ${q(it.ev)})\n  AND NOT EXISTS (SELECT 1 FROM event_items WHERE org_id = ${q(ORG)} AND event_id = ${q(it.ev)} AND item_type = 'equipment' AND item_id = ${q(it.eq)});`);
  }
  emit('04-schedules-cps-items.sql', `日程 ${schedules.length}件・CP ${cpRows.length}件・持ち出しリスト ${items.length}件`, st);
}
// 05 チェック状態
{
  const st = [...checks.values()].map(c => `INSERT OR IGNORE INTO check_status (org_id, event_id, event_item_id, checkpoint_id, checked, checked_at, operator)\nSELECT ${q(ORG)}, ${q(c.ev)}, ei.id, ${q(c.cp)}, 1, ${qn(c.at)}, ${q(c.op)} FROM event_items ei\nWHERE ei.org_id = ${q(ORG)} AND ei.event_id = ${q(c.ev)} AND ei.item_type = 'equipment' AND ei.item_id = ${q(c.eq)}\n  AND EXISTS (SELECT 1 FROM event_checkpoints WHERE org_id = ${q(ORG)} AND id = ${q(c.cp)});`);
  emit('05-check-status.sql', `チェック状態 ${st.length}件`, st);
}
// 06 ログ
{
  const st = [];
  for (let i = 0; i < mlogs.length; i += 40) {
    st.push(`WITH v(ts, eq_id, eq_name, action, loc, cp_id, operator, note) AS (VALUES\n${mlogs.slice(i, i + 40).map(l => `(${q(l.ts)}, ${q(l.eq)}, ${q(l.name)}, ${q(l.action)}, ${q(l.loc)}, ${q(l.cp)}, ${q(l.op)}, ${q(l.note)})`).join(',\n')})\nINSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, cp_id, operator, note, archived)\nSELECT ${q(ORG)}, ts, eq_id, eq_name, action, loc, cp_id, operator, note, 0 FROM v\nWHERE EXISTS (SELECT 1 FROM equipment WHERE org_id = ${q(ORG)} AND id = v.eq_id)\n  AND NOT EXISTS (SELECT 1 FROM movement_log m WHERE m.org_id = ${q(ORG)} AND m.ts = v.ts AND m.eq_id = v.eq_id AND m.action = v.action);`);
  }
  if (slogs.length) st.push(`INSERT OR IGNORE INTO simple_log (id, org_id, ts, eq_id, eq_name, operator, type, note, archived) VALUES\n${slogs.map(l => `(${q(l.id)}, ${q(ORG)}, ${q(l.ts)}, ${q(l.eq)}, ${q(l.name)}, ${q(l.op)}, ${q(l.type)}, ${q(l.note)}, 0)`).join(',\n')};`);
  emit('06-logs.sql', `出納ログ ${mlogs.length}件・単発出納 ${slogs.length}件`, st);
}
// 07 車両
{
  const st = gps.map(g => `INSERT OR IGNORE INTO vehicle_gps (loc_id, org_id, lat, lng, operator, mode, updated_at)\nSELECT ${q(g.id)}, ${q(ORG)}, ${g.lat}, ${g.lng}, ${q(g.op)}, ${q(g.mode)}, ${q(g.at)}\nWHERE EXISTS (SELECT 1 FROM locations WHERE org_id = ${q(ORG)} AND id = ${q(g.id)});`);
  emit('07-vehicle.sql', `車両の最終位置 ${st.length}件`, st);
}
// 00 任意クリーンアップ
{
  const ids = excluded.map(d => d.id);
  const inl = ids.map(q).join(', ');
  const st = ids.length ? [
    `DELETE FROM check_status WHERE org_id = ${q(ORG)} AND event_id IN (${inl});`,
    `DELETE FROM cp_notified WHERE org_id = ${q(ORG)} AND event_id IN (${inl});`,
    `DELETE FROM event_notify WHERE org_id = ${q(ORG)} AND event_id IN (${inl});`,
    `DELETE FROM event_items WHERE org_id = ${q(ORG)} AND event_id IN (${inl});`,
    `DELETE FROM event_checkpoints WHERE org_id = ${q(ORG)} AND event_id IN (${inl});`,
    `DELETE FROM event_schedules WHERE org_id = ${q(ORG)} AND event_id IN (${inl});`,
    `DELETE FROM events WHERE org_id = ${q(ORG)} AND id IN (${inl});`,
  ] : [];
  emit('00-optional-cleanup-test-data.sql', `【任意】移行対象外のイベント(${ids.join(', ') || 'なし'})と、それに紐づく日程・CP・持ち出し・チェック状態・通知設定を削除`, st);
  if (files.includes('00-optional-cleanup-test-data.sql')) { files.splice(files.indexOf('00-optional-cleanup-test-data.sql'), 1); files.unshift('00-optional-cleanup-test-data.sql'); }
}
// 99 ロールバック
{
  const newEq = eqs.filter(e => !baselineEq.has(e.id));
  const st = [];
  if (mlogs.length) st.push(`DELETE FROM movement_log WHERE org_id = ${q(ORG)} AND (ts, eq_id, action) IN (VALUES\n${mlogs.map(l => `(${q(l.ts)}, ${q(l.eq)}, ${q(l.action)})`).join(',\n')});`);
  if (slogs.length) st.push(`DELETE FROM simple_log WHERE org_id = ${q(ORG)} AND id IN (${slogs.map(l => q(l.id)).join(', ')});`);
  for (const g of gps) st.push(`DELETE FROM vehicle_gps WHERE org_id = ${q(ORG)} AND loc_id = ${q(g.id)} AND updated_at = ${q(g.at)};`);
  for (const c of checks.values()) st.push(`DELETE FROM check_status WHERE org_id = ${q(ORG)} AND event_id = ${q(c.ev)} AND checkpoint_id = ${q(c.cp)} AND event_item_id IN (SELECT id FROM event_items WHERE org_id = ${q(ORG)} AND event_id = ${q(c.ev)} AND item_id = ${q(c.eq)});`);
  for (const it of items) st.push(`DELETE FROM event_items WHERE org_id = ${q(ORG)} AND event_id = ${q(it.ev)} AND item_type = 'equipment' AND item_id = ${q(it.eq)};`);
  if (cpRows.length) st.push(`DELETE FROM event_checkpoints WHERE org_id = ${q(ORG)} AND id IN (${[...new Set(cpRows.map(c => c.id))].map(q).join(', ')});`);
  if (schedules.length) st.push(`DELETE FROM event_schedules WHERE org_id = ${q(ORG)} AND id IN (${schedules.map(s => q(s.id)).join(', ')});`);
  if (newEq.length) st.push(`DELETE FROM equipment WHERE org_id = ${q(ORG)} AND (id, created_at) IN (VALUES\n${newEq.map(e => `(${q(e.id)}, ${q(e.created)})`).join(',\n')});`);
  st.push(`DELETE FROM locations WHERE org_id = ${q(ORG)} AND note LIKE 'GAS移行（%';`);
  emit('99-rollback.sql', '移行で追加された行だけを消す（移行前から在った行・補完された型番/メモ・更新されたイベント名は戻らない）', st);
  stats.newEquipmentVsBaseline = baselinePath ? newEq.length : null;
}

Object.assign(stats, {
  read: {
    locations: locs.length, equipment: eqs.length, events: events.length, checkpointRows: body(dump.checkpoints).length,
    eventItems: rawItems.length, checkStatus: body(dump.checkStatus).length, movementLog: body(dump.movementLog).length,
    simpleLog: body(dump.simpleLog).length, vehicleGps: body(dump.vehicleGps).length,
  },
  checkpoints: { uniqueIds: cps.length, duplicateIds: [...new Set(cpDup)].length, oldFormatRows: cpOld, newFormatRows: cpNew },
  migrate: {
    newVenues: newVenues.map(v => v.name), events: kept.map(e => e.id), schedules: schedules.length, checkpoints: cpRows.length,
    items: items.length, itemsSkippedNoEquipment: itemSkipped.length, checkStatus: checks.size, checkStatusSkipped: checkSkipped,
    checkStatusUncheckedNotMigrated: checkUnchecked, movementLog: mlogs.length, movementLogSkippedNoEquipment: mlogSkipped,
    movementLogDuplicates: mlogDup, simpleLog: slogs.length, simpleLogSkipped: slogSkipped, vehicleGps: gps.length, webhooks: hooks.length,
  },
  events: decisions.map(d => ({ id: d.id, name: d.name, keep: d.keep, reason: d.reason })),
  warnings: warn, files, fileNotes, emptyFiles,
});
fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(stats, null, 2));
console.log(JSON.stringify({ files, read: stats.read, migrate: stats.migrate, warnings: warn.length }, null, 1));
