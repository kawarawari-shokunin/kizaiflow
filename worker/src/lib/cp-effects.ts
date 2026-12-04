// CPのチェックに伴う機材状態の更新（発=移動中、着=現在地更新+在庫）と出納ログ記録
const CHUNK = 50;

export type CpInfo = { id: string; direction: string; loc_id: string | null; locName: string };

export async function loadCp(db: D1Database, orgId: string, eventId: string, cpId: string): Promise<CpInfo | null> {
  const row = await db.prepare(`
    SELECT cp.id, cp.direction, cp.loc_id, l.name AS loc_name
    FROM event_checkpoints cp
    LEFT JOIN locations l ON l.id = cp.loc_id AND l.org_id = cp.org_id
    WHERE cp.id = ? AND cp.org_id = ? AND cp.event_id = ?
  `).bind(cpId, orgId, eventId).first<{ id: string; direction: string | null; loc_id: string | null; loc_name: string | null }>();
  if (!row) return null;
  return { id: row.id, direction: row.direction ?? '', loc_id: row.loc_id || null, locName: row.loc_name ?? '' };
}

// 状態が実際に変わる機材だけ更新・記録する（同じCPの再スキャンで二重記録しない）
export async function buildMoveStatements(
  db: D1Database, orgId: string, cp: CpInfo | null, eqIds: string[], operator: string, now: string,
): Promise<D1PreparedStatement[]> {
  if (!cp || eqIds.length === 0) return [];
  const arrival = cp.direction === '着';
  if (!arrival && cp.direction !== '発') return [];
  if (arrival && !cp.loc_id) return [];

  const rows: { id: string; name: string; current_loc: string | null; status: string | null }[] = [];
  for (let i = 0; i < eqIds.length; i += CHUNK) {
    const part = eqIds.slice(i, i + CHUNK);
    const res = await db.prepare(
      `SELECT id, name, current_loc, status FROM equipment
       WHERE org_id = ? AND archived_at IS NULL AND id IN (${part.map(() => '?').join(',')})`
    ).bind(orgId, ...part).all<{ id: string; name: string; current_loc: string | null; status: string | null }>();
    rows.push(...res.results);
  }

  const stmts: D1PreparedStatement[] = [];
  for (const eq of rows) {
    if (arrival) {
      if (eq.current_loc === cp.loc_id && eq.status === '在庫') continue;
      stmts.push(db.prepare("UPDATE equipment SET current_loc = ?, status = '在庫' WHERE id = ? AND org_id = ?")
        .bind(cp.loc_id, eq.id, orgId));
    } else {
      if (eq.status === '移動中') continue;
      stmts.push(db.prepare("UPDATE equipment SET status = '移動中' WHERE id = ? AND org_id = ?")
        .bind(eq.id, orgId));
    }
    stmts.push(db.prepare(
      'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, cp_id, operator) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(orgId, now, eq.id, eq.name, arrival ? '到着' : '出発', cp.locName, cp.id, operator));
  }
  return stmts;
}
