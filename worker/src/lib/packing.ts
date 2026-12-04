// コンテナへの梱包・開封（equipment.parent_id）。梱包された機材は親コンテナの現在地に合わせる
const CHUNK = 50;
const MAX_CONTAINER_DEPTH = 3;

export type Eq = { id: string; name: string; category: string | null; parent_id: string | null; current_loc: string | null; archived_at: string | null };
export type Ref = { id: string; name: string };

export async function selectIn<T>(
  db: D1Database, orgId: string, sql: (ph: string) => string, ids: string[],
): Promise<T[]> {
  const rows: T[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const res = await db.prepare(sql(part.map(() => '?').join(','))).bind(orgId, ...part).all<T>();
    rows.push(...res.results);
  }
  return rows;
}

export async function getContainer(db: D1Database, orgId: string, id: string): Promise<Eq | null> {
  if (!id) return null;
  return db.prepare(
    'SELECT id, name, category, parent_id, current_loc, archived_at FROM equipment WHERE id = ? AND org_id = ? AND archived_at IS NULL'
  ).bind(id, orgId).first<Eq>();
}

// コンテナ自身から親方向へ（自身を含む）。循環データでも止まる
async function ancestorsOf(db: D1Database, orgId: string, container: Eq): Promise<string[]> {
  const chain = [container.id];
  let parent = container.parent_id;
  while (parent && chain.length < 10 && !chain.includes(parent)) {
    chain.push(parent);
    const row = await db.prepare('SELECT parent_id FROM equipment WHERE id = ? AND org_id = ?')
      .bind(parent, orgId).first<{ parent_id: string | null }>();
    parent = row?.parent_id ?? null;
  }
  return chain;
}

// 全子孫のID（コンテナを再帰的にたどる）
export async function descendantIds(db: D1Database, orgId: string, rootIds: string[]): Promise<string[]> {
  const all: string[] = [];
  let frontier = rootIds;
  for (let depth = 0; frontier.length && depth < 10; depth++) {
    const kids = await selectIn<{ id: string; category: string | null }>(db, orgId,
      ph => `SELECT id, category FROM equipment WHERE org_id = ? AND archived_at IS NULL AND parent_id IN (${ph})`, frontier);
    const fresh = kids.filter(k => !all.includes(k.id) && !rootIds.includes(k.id));
    all.push(...fresh.map(k => k.id));
    frontier = fresh.filter(k => k.category === 'コンテナ').map(k => k.id);
  }
  return all;
}

// item の下にあるコンテナの入れ子の段数（無ければ0）
async function containerHeight(db: D1Database, orgId: string, itemId: string): Promise<number> {
  let frontier = [itemId];
  let h = 0;
  while (frontier.length && h < 10) {
    const kids = await selectIn<{ id: string }>(db, orgId,
      ph => `SELECT id FROM equipment WHERE org_id = ? AND archived_at IS NULL AND category = 'コンテナ' AND parent_id IN (${ph})`, frontier);
    if (!kids.length) break;
    h++;
    frontier = kids.map(k => k.id);
  }
  return h;
}

function locUpdate(db: D1Database, orgId: string, ids: string[], loc: string): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    stmts.push(db.prepare(`UPDATE equipment SET current_loc = ? WHERE org_id = ? AND id IN (${part.map(() => '?').join(',')})`)
      .bind(loc, orgId, ...part));
  }
  return stmts;
}

export type PackSkip = { id: string; reason: 'not_found' | 'archived' | 'self' | 'circular' | 'too_deep' };
export type PackResult = { packed: (Ref & { moved_from?: Ref })[]; already: string[]; skipped: PackSkip[] };

export async function buildPack(
  db: D1Database, orgId: string, container: Eq, itemIds: string[], operator: string, now: string, note = '',
): Promise<{ stmts: D1PreparedStatement[] } & PackResult> {
  const ids = [...new Set(itemIds.filter(i => typeof i === 'string' && i))];
  const result: PackResult = { packed: [], already: [], skipped: [] };
  const rows = await selectIn<Eq>(db, orgId,
    ph => `SELECT id, name, category, parent_id, current_loc, archived_at FROM equipment WHERE org_id = ? AND id IN (${ph})`, ids);
  const byId = new Map(rows.map(r => [r.id, r]));
  const chain = await ancestorsOf(db, orgId, container);
  const depth = chain.length;

  const oldParentIds = [...new Set(rows.map(r => r.parent_id).filter((p): p is string => !!p && p !== container.id))];
  const oldNames = new Map(
    (await selectIn<Ref>(db, orgId, ph => `SELECT id, name FROM equipment WHERE org_id = ? AND id IN (${ph})`, oldParentIds))
      .map(r => [r.id, r.name]),
  );

  const stmts: D1PreparedStatement[] = [];
  const locIds: string[] = [];
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) { result.skipped.push({ id, reason: 'not_found' }); continue; }
    if (item.archived_at) { result.skipped.push({ id, reason: 'archived' }); continue; }
    if (id === container.id) { result.skipped.push({ id, reason: 'self' }); continue; }
    if (chain.includes(id)) { result.skipped.push({ id, reason: 'circular' }); continue; }
    if (item.parent_id === container.id) { result.already.push(id); continue; }
    if (item.category === 'コンテナ' && depth + 1 + await containerHeight(db, orgId, id) > MAX_CONTAINER_DEPTH) {
      result.skipped.push({ id, reason: 'too_deep' }); continue;
    }
    const movedFrom = item.parent_id ? { id: item.parent_id, name: oldNames.get(item.parent_id) || item.parent_id } : undefined;
    stmts.push(db.prepare('UPDATE equipment SET parent_id = ?, current_loc = COALESCE(?, current_loc) WHERE id = ? AND org_id = ?')
      .bind(container.id, container.current_loc || null, id, orgId));
    stmts.push(db.prepare(
      'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(orgId, now, id, item.name, '梱包', container.name, operator,
      note || (movedFrom ? `${movedFrom.name} → ${container.name}` : `→ ${container.name}`)));
    result.packed.push({ id, name: item.name, ...(movedFrom ? { moved_from: movedFrom } : {}) });
    if (item.category === 'コンテナ' && container.current_loc) locIds.push(id);
  }
  if (container.current_loc && locIds.length) {
    const kids = await descendantIds(db, orgId, locIds);
    stmts.push(...locUpdate(db, orgId, kids, container.current_loc));
  }
  return { stmts, ...result };
}

export type UnpackSkip = { id: string; reason: 'not_found' | 'not_in_container' };
export type UnpackResult = { unpacked: (Ref & { from: Ref })[]; skipped: UnpackSkip[] };

// containerId を渡すと、そのコンテナ直下のものだけ対象。toLoc を渡すと取り出した機材（と中身）をそこへ移す
export async function buildUnpack(
  db: D1Database, orgId: string, itemIds: string[], operator: string, now: string,
  opts: { containerId?: string; toLoc?: Ref | null; note?: string } = {},
): Promise<{ stmts: D1PreparedStatement[] } & UnpackResult> {
  const ids = [...new Set(itemIds.filter(i => typeof i === 'string' && i))];
  const result: UnpackResult = { unpacked: [], skipped: [] };
  const rows = await selectIn<Eq>(db, orgId,
    ph => `SELECT id, name, category, parent_id, current_loc, archived_at FROM equipment WHERE org_id = ? AND id IN (${ph})`, ids);
  const byId = new Map(rows.map(r => [r.id, r]));
  const parentIds = [...new Set(rows.map(r => r.parent_id).filter((p): p is string => !!p))];
  const parentNames = new Map(
    (await selectIn<Ref>(db, orgId, ph => `SELECT id, name FROM equipment WHERE org_id = ? AND id IN (${ph})`, parentIds))
      .map(r => [r.id, r.name]),
  );

  const stmts: D1PreparedStatement[] = [];
  const moveIds: string[] = [];
  for (const id of ids) {
    const item = byId.get(id);
    if (!item) { result.skipped.push({ id, reason: 'not_found' }); continue; }
    if (!item.parent_id || (opts.containerId && item.parent_id !== opts.containerId)) {
      result.skipped.push({ id, reason: 'not_in_container' }); continue;
    }
    const from = { id: item.parent_id, name: parentNames.get(item.parent_id) || item.parent_id };
    stmts.push(db.prepare('UPDATE equipment SET parent_id = NULL WHERE id = ? AND org_id = ?').bind(id, orgId));
    stmts.push(db.prepare(
      'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(orgId, now, id, item.name, '開封', opts.toLoc?.name || '', operator, opts.note || `← ${from.name}`));
    result.unpacked.push({ id, name: item.name, from });
    moveIds.push(id);
  }
  if (opts.toLoc && moveIds.length) {
    const kids = await descendantIds(db, orgId, moveIds);
    stmts.push(...locUpdate(db, orgId, [...moveIds, ...kids], opts.toLoc.id));
  }
  return { stmts, ...result };
}
