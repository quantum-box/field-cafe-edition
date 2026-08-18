# Field Cafe Edition 初期構成

## 目的

CourseBoard の構成を参考にしつつ、カフェ固有の業務実装を持ち込まず、今後の機能開発に
使える最小のデスクトップアプリと API を用意する。

## 採用構成

- ルートの Rust package を Axum API とする。
- `desktop/` を npm 管理の React/Vite アプリとする。
- `desktop/src-tauri/` を独立した Rust package とし、Tauri v2 のネイティブシェルとする。
- 開発時は Vite の `/api` proxy からローカル API に接続する。
- package 版では `VITE_FIELD_CAFE_API_BASE_URL`、未指定時は
  `http://127.0.0.1:8080` を接続先とする。

この分離により、ブラウザ UI 単体、Rust API 単体、Tauri package を独立して検証できる。

## API

初期 endpoint は `GET /healthz` のみとする。

```json
{
  "status": "ok",
  "service": "field-cafe-api"
}
```

この endpoint はプロセスの稼働確認だけを表し、外部依存関係の readiness は今後必要に
なった段階で別 endpoint として設計する。

## UI

初期画面は API の health check を実行し、接続中、接続済み、エラーの三状態を表示する。
エラー時は再接続操作を提供する。業務ナビゲーションや認証画面は追加しない。

## セキュリティと運用

- Tauri の CSP はローカル API への接続だけを許可する。
- API の CORS はローカル Vite と Tauri origin に限定する。
- secret や本番 endpoint はコードに追加しない。
- 認証と外部 API が加わる時点で threat boundary と設定方法を再設計する。

## 検証

Rust handler のレスポンステスト、React の接続成功テスト、TypeScript build、Tauri crate の
compile check を行う。UI の見た目と実際の API 接続はローカル起動後にブラウザで確認する。
