# プロジェクトスキャフォールド

## 概要

Field Cafe Edition の開発を開始できるように、CourseBoard で実績のある Rust API と
React/Vite UI の分離構成を採用し、Tauri v2 のデスクトップシェルを追加する。
最初の段階では業務機能を実装せず、API と UI がそれぞれ起動し、UI から API の
稼働状態を確認できるところまでを対象とする。

## スコープ

1. ルートに Axum API を作成し、`GET /healthz` を提供する。
2. `desktop/` に React、TypeScript、Vite の UI を作成する。
3. `desktop/src-tauri/` に Tauri v2 のネイティブシェルを作成する。
4. mise にセットアップ、起動、検証タスクを定義する。
5. API と UI の最小テストを追加する。

認証、データベース、Tachyon Field 連携、Cloud App 配布、アプリ署名、自動更新は
本タスクでは扱わない。

## 設計

- [設計文書](design.md)
- Linear issue: 未作成
- ADR: 不要。Tauri + React と Rust API の採用は依頼時点で指定済みであり、
  今回は新たな長期アーキテクチャ判断を行わない。

## 実装フェーズ

1. 完了: リポジトリと CourseBoard の構成調査
2. 完了: Rust API のスキャフォールド
3. 完了: React/Vite と Tauri のスキャフォールド
4. 完了: ローカル検証とドキュメント整備

## 検証計画

- `cargo fmt`、`cargo clippy`、`cargo test`
- React の型検査、単体テスト、production build
- Tauri Rust crate の `cargo check`
- Rust API を起動し、`GET /healthz` の実レスポンスを確認
- Vite を起動し、Playwright が利用可能なら画面から API 接続表示を確認

## 完了条件

- 新規 clone から依存関係を導入できる。
- API と React UI がローカルで起動できる。
- Tauri crate がコンパイル可能である。
- 軽量な検証コマンドが成功する。

## リスクと後続作業

- Tauri の配布 bundle は OS ごとの依存関係、署名、アイコン設計が必要になる。
- API の認証・CORS・デプロイ先は業務 API の追加時に改めて設計する。
- 追加した基本 CI の実環境確認とリリース workflow は、デプロイ方式を決めた後に行う。

## 検証結果

- `mise run check`: 成功。Rust format、Clippy、Rust test、TypeScript 型検査、
  Vitest、Vite build、Tauri crate check を実行した。
- `cargo test`: `GET /healthz` のレスポンステスト 1 件が成功した。
- `npm run test`: API 接続成功時の React 表示テスト 1 件が成功した。
- `npm run tauri:build -- --debug`: macOS `.app` と arm64 `.dmg` の生成に成功した。
- 実 API: `http://127.0.0.1:8080/healthz` が HTTP 200 と
  `{"status":"ok","service":"field-cafe-api"}` を返すことを確認した。
- Playwright: 1200px と 390px 幅で表示を確認した。API 接続成功、停止時の
  エラー表示、API 再起動後の再接続操作が成功した。

### スキップした確認と理由

- Docker: コンテナ構成を追加しておらず、host-side の確認で対象範囲を満たすため。
- CI: workflow は追加したが、commit / push / PR 作成の依頼がないため未実行。
- 署名済み配布と実機インストール: 証明書と配布方式が本タスクの対象外であるため。
