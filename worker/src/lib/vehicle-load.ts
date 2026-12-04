// 機材車への積載・降車（equipment.current_loc = 車両の拠点ID）。コンテナは中身も一緒に動かす
const CHUNK = 50;
export const VEHICLE_TYPES = ['vehicle', 'cart', '機材車', '台車'];

export type VehicleInfo = { id: string; name: string };
type EqRow = { id: string; name: string; category: string | null; current_loc: string | null; archived_at: string | null };

export async function getVehicle(db: D1Database, orgId: string, vehicleId: string): Promise<VehicleInfo | null> {
  if (!vehicleId) return null;
  const row = await db.prepare(
    `SELECT id, name, type FROM locations WHERE id = ? AND org_id = ? AND archived_at IS NULL`
  ).bind(vehicleId, orgId).first<{ id: string; name: string; type: string }>();
  return row && VEHICLE_TYPES.includes(row.type) ? { id: row.id, name: row.name } : null;
}

async function selectIn(db: D1Database, sql: (ph: string) => string, orgId: string, ids: string[]): Promise<EqRow[]> {
  const rows: EqRow[] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const res = await db.prepare(sql(part.map(() => '?').join(','))).bind(orgId, ...part).all<EqRow>();
    rows.push(...res.results);
  }
  return rows;
}

export type LoadResult = {
  loaded: { id: string; name: string }[];
  already: string[];
  skipped: { id: string; reason: 'not_found' | 'archived' }[];
};

export async function buildLoadStatements(
  db: D1Database, orgId: string, vehicle: VehicleInfo, equipmentIds: string[], operator: string, now: string,
): Promise<{ stmts: D1PreparedStatement[] } & LoadResult> {
  const ids = [...new Set(equipmentIds.filter(i => typeof i === 'string' && i))];
  const result: LoadResult = { loaded: [], already: [], skipped: [] };
  const found = await selectIn(db,
    ph => `SELECT id, name, category, current_loc, archived_at FROM equipment WHERE org_id = ? AND id IN (${ph})`, orgId, ids);
  const byId = new Map<string, EqRow>();
  for (const r of found) {
    if (r.archived_at) result.skipped.push({ id: r.id, reason: 'archived' });
    else byId.set(r.id, r);
  }
  for (const id of ids) if (!byId.has(id) && !result.skipped.some(s => s.id === id)) result.skipped.push({ id, reason: 'not_found' });

  // コンテナの中身を階層ごとにまとめて取得
  let frontier = [...byId.values()].filter(r => r.category === 'コンテナ').map(r => r.id);
  while (frontier.length) {
    const kids = await selectIn(db,
      ph => `SELECT id, name, category, current_loc, archived_at FROM equipment WHERE org_id = ? AND archived_at IS NULL AND parent_id IN (${ph})`,
      orgId, frontier);
    frontier = [];
    for (const k of kids) {
      if (byId.has(k.id)) continue;
      byId.set(k.id, k);
      if (k.category === 'コンテナ') frontier.push(k.id);
    }
  }

  const stmts: D1PreparedStatement[] = [];
  for (const eq of byId.values()) {
    if (eq.current_loc === vehicle.id) { result.already.push(eq.id); continue; }
    stmts.push(db.prepare('UPDATE equipment SET current_loc = ? WHERE id = ? AND org_id = ?').bind(vehicle.id, eq.id, orgId));
    stmts.push(db.prepare(
      'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(orgId, now, eq.id, eq.name, '積載', vehicle.name, operator));
    result.loaded.push({ id: eq.id, name: eq.name });
  }
  return { stmts, ...result };
}

export type UnloadResult = { unloaded: { id: string; name: string }[]; skipped: { id: string; reason: 'not_in_vehicle' }[] };

// equipmentIds 省略(null)なら、その車両に積載中の全機材を降ろす。降ろした機材は到着扱い（状態=在庫）
export async function buildUnloadStatements(
  db: D1Database, orgId: string, vehicle: VehicleInfo, equipmentIds: string[] | null,
  toLoc: { id: string; name: string }, operator: string, now: string,
): Promise<{ stmts: D1PreparedStatement[] } & UnloadResult> {
  const loaded = await db.prepare(
    'SELECT id, name FROM equipment WHERE org_id = ? AND current_loc = ? AND archived_at IS NULL'
  ).bind(orgId, vehicle.id).all<{ id: string; name: string }>();
  const inVehicle = new Map(loaded.results.map(r => [r.id, r.name]));
  const result: UnloadResult = { unloaded: [], skipped: [] };
  const targets = equipmentIds ? [...new Set(equipmentIds)] : [...inVehicle.keys()];
  const stmts: D1PreparedStatement[] = [];
  for (const id of targets) {
    const name = inVehicle.get(id);
    if (name === undefined) { result.skipped.push({ id, reason: 'not_in_vehicle' }); continue; }
    stmts.push(db.prepare("UPDATE equipment SET current_loc = ?, status = '在庫' WHERE id = ? AND org_id = ?").bind(toLoc.id, id, orgId));
    stmts.push(db.prepare(
      'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(orgId, now, id, name, '降車', toLoc.name, operator));
    result.unloaded.push({ id, name });
  }
  return { stmts, ...result };
}
