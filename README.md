# Field Cafe Edition

Field Cafe Edition は、カフェ業務向けのデスクトップアプリケーションです。
CourseBoard と同じく、Rust API と React/Vite UI を分離し、UI を Tauri v2 で
デスクトップアプリとして配布できる構成にしています。

## 構成

- `src/`: Axum ベースの Rust API
- `desktop/src/`: React + TypeScript UI
- `desktop/src-tauri/`: Tauri v2 のネイティブシェル（API を同梱して起動します）
- `tests/`: API の統合テスト
- `docs/src/tasks/`: 実装タスクと設計メモ

現時点では、来場者向けのドッグラン・セルフ受付と、スタッフ向けの顧客管理を
実装しています。受付内容は MySQL（Tachyon が払い出す TiDB）へ保存します。
認証、決済、配布設定は今後追加します。

## 必要なツール

- Rust stable
- Node.js 24
- npm 11
- mise
- Docker（ローカル開発とテスト用の MySQL に使います）
- Tauri が要求する OS ごとのシステム依存関係

```bash
mise install
mise run setup
```

## データベース

接続情報は `FIELD_CAFE_DATABASE_URL`（無ければ `DATABASE_URL`）から読みます。
`.env.example` を参考にしてください。テーブルは起動時に自動で作成されます。

ローカルでは MySQL をコンテナで起動します。`api:dev` などのタスクからも
自動的に呼ばれます。

```bash
mise run db:up
```

## 開発

API と Vite をそれぞれ別ターミナルで起動します。

```bash
mise run api:dev
mise run desktop:dev
```

ブラウザで `http://127.0.0.1:5173` を開くと、Vite のプロキシを通して
API へ接続します。ヘッダーの切り替えで「セルフ受付」と「顧客管理」を行き来できます。

Tauri アプリとして起動する場合は次を実行します。API はアプリの中で動くため、
`api:dev` を別に立ち上げる必要はありません。

```bash
mise run tauri:dev
```

## 検証

```bash
mise run check
```

個別には `api:test`、`desktop:test`、`desktop:build`、`tauri:check` を利用できます。

API の統合テストは実際の MySQL を使います。`FIELD_CAFE_TEST_DATABASE_URL` が
未設定のときはスキップするため、`mise run api:test` から実行するか、
環境変数を明示してください。

```bash
FIELD_CAFE_TEST_DATABASE_URL=mysql://root:fieldcafe@127.0.0.1:13306/field_cafe cargo test
```
