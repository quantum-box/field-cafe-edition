# Field Cafe Edition

Field Cafe Edition は、カフェ業務向けのデスクトップアプリケーションです。
CourseBoard と同じく、Rust API と React/Vite UI を分離し、UI を Tauri v2 で
デスクトップアプリとして配布できる構成にしています。

## 構成

- `src/`: Axum ベースの Rust API
- `desktop/src/`: React + TypeScript UI
- `desktop/src-tauri/`: Tauri v2 のネイティブシェル
- `docs/src/tasks/`: 実装タスクと設計メモ

現時点では API の `GET /healthz` と、UI からその状態を確認する最小画面だけを
実装しています。認証、永続化、業務 API、配布設定は今後追加します。

## 必要なツール

- Rust stable
- Node.js 24
- npm 11
- mise
- Tauri が要求する OS ごとのシステム依存関係

```bash
mise install
mise run setup
```

## 開発

API と Vite をそれぞれ別ターミナルで起動します。

```bash
mise run api:dev
mise run desktop:dev
```

ブラウザで `http://127.0.0.1:5173` を開くと、Vite のプロキシを通して
`http://127.0.0.1:8080/healthz` を確認します。

Tauri アプリとして起動する場合は次を実行します。

```bash
mise run tauri:dev
```

## 検証

```bash
mise run check
```

個別には `api:test`、`desktop:test`、`desktop:build`、`tauri:check` を利用できます。
