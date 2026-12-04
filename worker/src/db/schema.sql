-- =============================================================
-- TBA Manager Database Schema
-- マルチテナント: 全テーブルに org_id を持つ
-- 削除: archived_at による論理削除（物理削除しない）
-- ログのみ: 6ヶ月アーカイブ・1年物理削除
-- =============================================================

-- ===== 組織 =====
CREATE TABLE IF NOT EXISTS organizations (
  org_id        TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  password_hash TEXT,              -- NULL = パスワードなし
  created_at    TEXT NOT NULL,
  plan          TEXT NOT NULL DEFAULT 'free',
  archived_at   TEXT               -- 論理削除
);

-- ===== 拠点 =====
-- type: permanent(部室・倉庫) / venue(会場) / vehicle(機材車) / cart(台車) / storage(棚・収納箱)
CREATE TABLE IF NOT EXISTS locations (
  id          TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL,
  parent_id   TEXT,                -- storage の親拠点ID
  barcode     TEXT,
  note        TEXT,
  archived_at TEXT,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_locations_org ON locations(org_id);

-- ===== 機材（個体管理） =====
CREATE TABLE IF NOT EXISTS equipment (
  id          TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  barcode     TEXT,
  name        TEXT NOT NULL,
  category    TEXT,
  tags        TEXT,
  model_no    TEXT,
  home_loc    TEXT,
  current_loc TEXT,
  status      TEXT DEFAULT '在庫',
  note        TEXT,
  inop        INTEGER DEFAULT 0,
  parent_id   TEXT,                -- コンテナの中にある場合
  created_at  TEXT NOT NULL,
  archived_at TEXT,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_equipment_org ON equipment(org_id);
CREATE INDEX IF NOT EXISTS idx_equipment_barcode ON equipment(org_id, barcode);

-- ===== 消耗品マスタ =====
CREATE TABLE IF NOT EXISTS consumables (
  id                TEXT NOT NULL,
  org_id            TEXT NOT NULL,
  name              TEXT NOT NULL,
  name_normalized   TEXT NOT NULL,  -- 全角→半角・小文字正規化（重複チェック用）
  spec              TEXT,           -- 規格・補足（自由記述）
  unit              TEXT NOT NULL DEFAULT '個',
  stock_enabled     INTEGER DEFAULT 0,  -- 在庫管理するか
  condition_enabled INTEGER DEFAULT 0,  -- 新品/使用済み管理するか
  archived_at       TEXT,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_consumables_org ON consumables(org_id);
CREATE INDEX IF NOT EXISTS idx_consumables_normalized ON consumables(org_id, name_normalized);

-- ===== JANコード紐付け =====
CREATE TABLE IF NOT EXISTS consumable_jan_codes (
  jan_code      TEXT NOT NULL,
  org_id        TEXT NOT NULL,
  consumable_id TEXT NOT NULL,
  PRIMARY KEY (jan_code, org_id)
);
CREATE INDEX IF NOT EXISTS idx_jan_consumable ON consumable_jan_codes(org_id, consumable_id);

-- ===== 消耗品在庫（拠点別・状態別） =====
CREATE TABLE IF NOT EXISTS consumable_stocks (
  consumable_id TEXT NOT NULL,
  org_id        TEXT NOT NULL,
  loc_id        TEXT NOT NULL,
  quantity      INTEGER DEFAULT 0,  -- condition_enabled=false の時
  qty_new       INTEGER DEFAULT 0,  -- condition_enabled=true の時
  qty_used      INTEGER DEFAULT 0,
  qty_disposed  INTEGER DEFAULT 0,
  PRIMARY KEY (consumable_id, org_id, loc_id)
);

-- ===== スニペット（ミッション別機材セット） =====
CREATE TABLE IF NOT EXISTS item_snippets (
  id          TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  name        TEXT NOT NULL,       -- 「PA基本セット」「録音セット」
  note        TEXT,
  archived_at TEXT,
  PRIMARY KEY (id, org_id)
);

-- ===== スニペット明細 =====
-- 種類/型番で指定（個体は指定しない）
CREATE TABLE IF NOT EXISTS item_snippet_lines (
  id         TEXT NOT NULL,
  org_id     TEXT NOT NULL,
  snippet_id TEXT NOT NULL,
  item_type  TEXT NOT NULL,  -- equipment / consumable
  category   TEXT,           -- 種類だけ指定（例: マイク）
  model_no   TEXT,           -- 型番指定（任意・例: SM58）
  quantity   INTEGER DEFAULT 1,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_snippet_lines ON item_snippet_lines(org_id, snippet_id);

-- ===== スニペット明細（個体指定） =====
-- item_snippet_lines には item_id 列が無く個体を持てないため、機材/消耗品を直接指す明細はこちらに持つ
CREATE TABLE IF NOT EXISTS item_snippet_items (
  id         TEXT NOT NULL,
  org_id     TEXT NOT NULL,
  snippet_id TEXT NOT NULL,
  item_type  TEXT NOT NULL,  -- equipment / consumable
  item_id    TEXT NOT NULL,
  quantity   INTEGER DEFAULT 1,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_snippet_items ON item_snippet_items(org_id, snippet_id);

-- ===== チェックポイントテンプレート =====
-- steps: JSON配列 [{name, direction, loc_role}]
-- loc_role: "A"=出発側拠点, "B"=会場側拠点
-- 例: [{name:"控室発", direction:"発", loc_role:"A"},
--      {name:"会場着", direction:"着", loc_role:"B"},
--      {name:"会場発", direction:"発", loc_role:"B"},
--      {name:"控室着", direction:"着", loc_role:"A"}]
CREATE TABLE IF NOT EXISTS checkpoint_templates (
  id     TEXT NOT NULL,
  org_id TEXT NOT NULL,
  name   TEXT NOT NULL,
  steps  TEXT NOT NULL,  -- JSON
  PRIMARY KEY (id, org_id)
);

-- ===== イベント =====
CREATE TABLE IF NOT EXISTS events (
  id          TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  name        TEXT NOT NULL,
  note        TEXT,
  status      TEXT DEFAULT '準備中',
  created_at  TEXT NOT NULL,
  archived_at TEXT,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_events_org ON events(org_id);

-- ===== 日程 =====
CREATE TABLE IF NOT EXISTS event_schedules (
  id        TEXT NOT NULL,
  org_id    TEXT NOT NULL,
  event_id  TEXT NOT NULL,
  date      TEXT NOT NULL,
  label     TEXT,          -- 「Day1」「前日仕込み」など
  order_num INTEGER DEFAULT 0,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_schedules_event ON event_schedules(org_id, event_id);

-- ===== チェックポイント =====
CREATE TABLE IF NOT EXISTS event_checkpoints (
  id          TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  event_id    TEXT NOT NULL,
  schedule_id TEXT NOT NULL,
  name        TEXT NOT NULL,  -- 「控室発」「会場着」など
  loc_id      TEXT,
  direction   TEXT,           -- 発 / 着
  order_num   INTEGER DEFAULT 0,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_event ON event_checkpoints(org_id, event_id);

-- ===== 持ち出しリスト =====
-- Stage1: item_type='requirement' category/model_no指定・個体未割当
-- Stage2: item_type='equipment'/'consumable' item_id指定・個体確定
CREATE TABLE IF NOT EXISTS event_items (
  id            TEXT NOT NULL,
  org_id        TEXT NOT NULL,
  event_id      TEXT NOT NULL,
  item_type     TEXT NOT NULL,  -- requirement / equipment / consumable
  item_id       TEXT,           -- equipment/consumableのID（Stage2で設定）
  category      TEXT,           -- Stage1: 種類
  model_no      TEXT,           -- Stage1: 型番（任意）
  quantity      INTEGER DEFAULT 1,
  skip_cps      TEXT,           -- JSON: スキップするcheckpoint idの配列
  parent_req_id TEXT,           -- Stage1のrequirement IDへの参照（Stage2アイテム）
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_event_items_event ON event_items(org_id, event_id);

-- ===== チェック状態 =====
CREATE TABLE IF NOT EXISTS check_status (
  org_id        TEXT NOT NULL,
  event_id      TEXT NOT NULL,
  event_item_id TEXT NOT NULL,
  checkpoint_id TEXT NOT NULL,
  checked       INTEGER DEFAULT 0,
  checked_at    TEXT,
  operator      TEXT,
  PRIMARY KEY (org_id, event_id, event_item_id, checkpoint_id)
);

-- ===== 出納ログ =====
-- 6ヶ月でarchived=1、1年で物理削除（Cron）
CREATE TABLE IF NOT EXISTS movement_log (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id   TEXT NOT NULL,
  ts       TEXT NOT NULL,
  eq_id    TEXT,
  eq_name  TEXT,   -- 削除された機材でも名前を参照できるようスナップショット保存
  action   TEXT,
  loc      TEXT,
  cp_id    TEXT,
  operator TEXT,
  note     TEXT,
  archived INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_movement_log_org ON movement_log(org_id, ts);

-- ===== 単発出納 =====
CREATE TABLE IF NOT EXISTS simple_log (
  id       TEXT NOT NULL,
  org_id   TEXT NOT NULL,
  ts       TEXT NOT NULL,
  eq_id    TEXT,
  eq_name  TEXT,   -- スナップショット
  operator TEXT,
  type     TEXT,
  note     TEXT,
  archived INTEGER DEFAULT 0,
  PRIMARY KEY (id, org_id)
);
CREATE INDEX IF NOT EXISTS idx_simple_log_org ON simple_log(org_id, ts);

-- ===== 作業者マスタ =====
CREATE TABLE IF NOT EXISTS operators (
  id          TEXT NOT NULL,
  org_id      TEXT NOT NULL,
  name        TEXT NOT NULL,
  archived_at TEXT,
  PRIMARY KEY (id, org_id)
);

-- ===== 車両GPS =====
-- 車両1台につき1レコード（UPDATE上書き）
CREATE TABLE IF NOT EXISTS vehicle_gps (
  loc_id     TEXT NOT NULL,
  org_id     TEXT NOT NULL,
  lat        REAL NOT NULL,
  lng        REAL NOT NULL,
  operator   TEXT,
  mode       TEXT NOT NULL DEFAULT '積載',  -- 積載 / 回送
  updated_at TEXT NOT NULL,
  PRIMARY KEY (loc_id, org_id)
);

-- ===== 車両の出発/到着イベント（ボタン押下時の1回送信） =====
CREATE TABLE IF NOT EXISTS vehicle_events (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id   TEXT NOT NULL,
  loc_id   TEXT NOT NULL,
  event    TEXT NOT NULL,   -- 出発 / 到着
  lat      REAL NOT NULL,
  lng      REAL NOT NULL,
  accuracy REAL,
  operator TEXT,
  ts       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vehicle_events_loc ON vehicle_events(org_id, loc_id, ts);

-- 機材車の移動（出発地・行き先・実際の到着地を付与）。open=移動中 / done=到着済み / aborted=到着せず次の出発で打切り
CREATE TABLE IF NOT EXISTS vehicle_trips (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id      TEXT NOT NULL,
  loc_id      TEXT NOT NULL,   -- 車両の拠点ID
  from_loc    TEXT,            -- 出発地
  to_loc      TEXT,            -- 予定の到着地（行き先）
  arrived_loc TEXT,            -- 実際の到着地
  status      TEXT NOT NULL DEFAULT 'open',
  departed_at TEXT,
  arrived_at  TEXT,
  dep_lat     REAL, dep_lng REAL,
  arr_lat     REAL, arr_lng REAL,
  operator    TEXT
);
CREATE INDEX IF NOT EXISTS idx_vehicle_trips_loc ON vehicle_trips(org_id, loc_id, id);

-- ===== ログイン試行（失敗の記録。直近10分8回でロック） =====
CREATE TABLE IF NOT EXISTS login_attempts (
  org_id TEXT NOT NULL,
  ip     TEXT NOT NULL,
  ts     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_attempts ON login_attempts(org_id, ip, ts);

-- ===== Discord通知 =====
CREATE TABLE IF NOT EXISTS org_settings (
  org_id TEXT PRIMARY KEY,
  discord_webhook_url TEXT,
  notify_vehicle INTEGER NOT NULL DEFAULT 1,     -- 出発・到着
  notify_cp_complete INTEGER NOT NULL DEFAULT 1, -- CP全件完了
  updated_at TEXT,
  last_test_at TEXT
);
CREATE TABLE IF NOT EXISTS event_notify (
  org_id TEXT NOT NULL, event_id TEXT NOT NULL,
  discord_webhook_url TEXT,            -- NULL/空なら団体共通
  enabled INTEGER NOT NULL DEFAULT 1,  -- 0でそのイベントは通知しない
  PRIMARY KEY (org_id, event_id)
);
CREATE TABLE IF NOT EXISTS cp_notified (  -- CP完了を通知済みのCP（未完了に戻ると削除）
  org_id TEXT NOT NULL, event_id TEXT NOT NULL, cp_id TEXT NOT NULL, notified_at TEXT NOT NULL,
  PRIMARY KEY (org_id, event_id, cp_id)
);

<<<<<<< HEAD
-- ===== 消耗品の性質・発注点・履歴・イベント持ち出し =====
CREATE TABLE IF NOT EXISTS consumable_settings (
  org_id TEXT NOT NULL, consumable_id TEXT NOT NULL,
  usage_type TEXT NOT NULL DEFAULT 'single',  -- single(使い切り) / multi(数回使う) / durable(長く使う)
  min_stock INTEGER,                          -- 発注点。NULLは未設定。全拠点の合計在庫がこれ未満で警告
  PRIMARY KEY (org_id, consumable_id)
);
CREATE TABLE IF NOT EXISTS consumable_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL, ts TEXT NOT NULL,
  consumable_id TEXT NOT NULL, name TEXT,
  action TEXT NOT NULL,   -- 入庫/使用/廃棄/棚卸/移動出/移動入/持ち出し/持ち出し取消/精算戻し/精算使用/精算廃棄/精算紛失
  loc_id TEXT, qty INTEGER NOT NULL DEFAULT 0, state TEXT,  -- state: new / used / NULL
  event_id TEXT, operator TEXT, note TEXT
);
CREATE INDEX IF NOT EXISTS idx_consumable_log_org ON consumable_log(org_id, ts);
CREATE INDEX IF NOT EXISTS idx_consumable_log_item ON consumable_log(org_id, consumable_id, ts);
CREATE TABLE IF NOT EXISTS event_consumable_out (   -- イベントごと・持ち出し元拠点ごとの持ち出し実績と精算
  org_id TEXT NOT NULL, event_id TEXT NOT NULL, consumable_id TEXT NOT NULL, from_loc TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'new',                -- 持ち出した在庫の状態(new/used。multi以外は 'new' 固定)
  qty_out INTEGER NOT NULL DEFAULT 0,
  qty_used INTEGER NOT NULL DEFAULT 0,              -- 精算: 使った(消費。single)
  qty_returned_new INTEGER NOT NULL DEFAULT 0,      -- 精算: 未使用で戻した
  qty_returned_used INTEGER NOT NULL DEFAULT 0,     -- 精算: 使用済みで戻した(multi)
  qty_disposed INTEGER NOT NULL DEFAULT 0, qty_lost INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, event_id, consumable_id, from_loc, state)
);
=======
-- ===== コンテナの標準の中身（照合用。本来入れる機材IDの集合） =====
CREATE TABLE IF NOT EXISTS container_standard (
  org_id TEXT NOT NULL, container_id TEXT NOT NULL, item_id TEXT NOT NULL,
  PRIMARY KEY (org_id, container_id, item_id)
);
CREATE INDEX IF NOT EXISTS idx_container_standard ON container_standard(org_id, container_id);
>>>>>>> b71f925 (feat: 梱包・開封・照合のAPIを追加（コンテナの標準の中身つき）)
