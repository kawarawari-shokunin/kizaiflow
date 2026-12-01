# kizaiflow

学祭・文化祭向けの機材管理システム。Cloudflare Workers + D1 で動作します。

## 機能

- **機材管理**: バーコードスキャンによる出入庫、コンテナ（親子関係）対応
- **イベント管理**: チェックポイント・チェックリスト機能
- **GPS追跡**: 機材車の位置情報リアルタイム表示
- **スキャン**: HIDスキャナ・カメラどちらにも対応
- **PWA**: Android でのアプリ化対応

## 技術スタック

- **バックエンド**: Cloudflare Workers + Hono (TypeScript)
- **データベース**: Cloudflare D1 (SQLite)
- **フロントエンド**: 静的 HTML / Cloudflare Pages
- **認証**: サブドメイン（org_id）+ パスワード

## セットアップ

### 1. D1 データベース作成

```bash
wrangler d1 create kizaiflow-db
```

取得した `database_id` を `worker/wrangler.toml` に設定する。

### 2. スキーマ適用

```bash
wrangler d1 execute kizaiflow-db --file=worker/src/db/schema.sql
```

### 3. Worker デプロイ

```bash
cd worker
npm install
wrangler deploy
```

### 4. Pages デプロイ

`pages/` ディレクトリを Cloudflare Pages にデプロイ。

## ディレクトリ構成

```
worker/          Cloudflare Workers (API サーバー)
  src/
    routes/      各エンドポイント
    middleware/  認証・org_id抽出
    db/          スキーマ
pages/           フロントエンド (HTML)
```

## マルチテナント

サブドメインで組織を識別します（例: `myorg.kizaiflow.pages.dev`）。  
全テーブルは `org_id` カラムで分離されています。
