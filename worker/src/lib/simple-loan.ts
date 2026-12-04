// 単発の出（貸出）・納（返却）。出=現在地を「外部」・状態=貸出中、納=現在地を戻し先・状態=在庫。コンテナは直下の中身も動かす
export const LOAN_LOC_NAME = '外部';

type EqRow = { id: string; name: string; category: string | null; current_loc: string | null; status: string | null; archived_at: string | null };
type Loc = { id: string; name: string };

export type LoanResult = {
  already?: true;
  moved_from?: string;
  loc_id: string;
  loc_name: string;
  status: string;
};

async function findLoc(db: D1Database, orgId: string, id: string): Promise<Loc | null> {
  if (!id) return null;
  return db.prepare('SELECT id, name FROM locations WHERE id = ? AND org_id = ? AND archived_at IS NULL')
    .bind(id, orgId).first<Loc>();
}

export async function resolveReturnLoc(db: D1Database, orgId: string, id: string): Promise<Loc | null> {
  return findLoc(db, orgId, id);
}

async function nextLocId(db: D1Database, orgId: string): Promise<string> {
  const rows = await db.prepare(`SELECT id FROM locations WHERE org_id = ? AND id LIKE 'LOC-%'`).bind(orgId).all<{ id: string }>();
  const max = rows.results.reduce((m, r) => {
    const n = parseInt(r.id.split('-')[1], 10);
    return !isNaN(n) && n > m ? n : m;
  }, 0);
  return `LOC-${String(max + 1).padStart(3, '0')}`;
}

// 更新が必要なら stmts を返す（必要なければ already）。stmts には simple_log の INSERT は含めない
export async function buildLoanStatements(
  db: D1Database, orgId: string, eq: EqRow, type: '出' | '納', returnLoc: Loc | null, operator: string, now: string,
): Promise<{ stmts: D1PreparedStatement[] } & LoanResult> {
  const members: EqRow[] = [eq];
  if (eq.category === 'コンテナ') {
    const kids = await db.prepare(
      'SELECT id, name, category, current_loc, status, archived_at FROM equipment WHERE org_id = ? AND parent_id = ? AND archived_at IS NULL'
    ).bind(orgId, eq.id).all<EqRow>();
    members.push(...kids.results);
  }

  const needs = (m: EqRow) => type === '出'
    ? m.status !== '貸出中'
    : m.status === '貸出中' || m.current_loc !== returnLoc!.id;
  const targets = members.filter(needs);

  if (!targets.length) {
    const locId = eq.current_loc || '';
    const loc = type === '納' ? returnLoc! : await findLoc(db, orgId, locId);
    return { stmts: [], already: true, loc_id: locId, loc_name: loc?.name || '', status: eq.status || '' };
  }

  const stmts: D1PreparedStatement[] = [];
  let loc: Loc;
  let status: string;
  if (type === '出') {
    const found = await db.prepare(
      'SELECT id, name FROM locations WHERE org_id = ? AND name = ? AND archived_at IS NULL ORDER BY id LIMIT 1'
    ).bind(orgId, LOAN_LOC_NAME).first<Loc>();
    if (found) loc = found;
    else {
      loc = { id: await nextLocId(db, orgId), name: LOAN_LOC_NAME };
      stmts.push(db.prepare('INSERT INTO locations (id, org_id, name, type, barcode, note) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(loc.id, orgId, loc.name, 'venue', '', '貸出先（自動作成）'));
    }
    status = '貸出中';
  } else {
    loc = returnLoc!;
    status = '在庫';
  }

  const action = type === '出' ? '貸出' : '返却';
  for (const m of targets) {
    stmts.push(db.prepare('UPDATE equipment SET current_loc = ?, status = ? WHERE id = ? AND org_id = ?').bind(loc.id, status, m.id, orgId));
    stmts.push(db.prepare(
      'INSERT INTO movement_log (org_id, ts, eq_id, eq_name, action, loc, operator) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).bind(orgId, now, m.id, m.name, action, loc.name, operator));
  }

  const result: { stmts: D1PreparedStatement[] } & LoanResult = { stmts, loc_id: loc.id, loc_name: loc.name, status };
  if (type === '納' && eq.status !== '貸出中' && eq.current_loc && eq.current_loc !== loc.id) result.moved_from = eq.current_loc;
  return result;
}
