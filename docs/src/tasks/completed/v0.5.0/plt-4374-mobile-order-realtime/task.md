# モバイルオーダーの複数人同時注文とリアルタイム同期

## 目的

複数人がモバイルオーダーを同時に利用できるようにする。
Linear: 実装 [PLT-4374](https://linear.app/issue/PLT-4374)、設計 [PLT-4352](https://linear.app/issue/PLT-4352)。
設計は [design.md](design.md)、既存の責務境界は
[ADR-0001](../../../../architecture/decisions/ADR-0001-public-order-cloudflare-tanstack-start.md) を参照する。

## 着手前の調査結果

- `OrderFlow` のカートは端末内の React state にあり、他端末への同期はない。
- QR 読み込み時に端末ごとの Field session を開始し、同じ QR では cookie を再利用する。
- `useOrderStatus` は自分の注文を15秒ごとに取得する。通知チャネルはない。
- Field API は session の `active/submitting/placed/unknown` 状態と session 単位の冪等性記録を持つ。
- 現在の BFF は `current/order` で単一注文を取得する。グループ注文一覧の契約はない。
- `tachyon.yml` は control plane 生成の Wrangler config を使用する。ローカル用生成スクリプトは既存の配備設定を上書きしない。

## 実装段階

1. 独立したCloud App WorkerへのBFF分離を [ADR-0006](../../../../architecture/decisions/ADR-0006-public-order-bff-worker.md) に記録する。
2. [PLT-4353](https://linear.app/issue/PLT-4353) でCloud AppのDurable Objects宣言対応を整備する。
3. Rust（workers-rs / Wasm）でBFFとDurable Objectを実装し、既存セッションの移管・互換性を確認する。
4. 共有方式、来店グループの参加・終了、注文確定の責任範囲を確定し、同期APIとUIを実装する。
5. 複数ブラウザで同時操作、再接続、重複送信、別グループ分離を確認する。

## 完了条件

- 対象方式に沿って複数端末から注文でき、更新が他端末へ反映される。
- 同時操作で変更を失わず、意図しない注文重複が発生しない。
- 一時切断後に正しい状態へ復帰する。
- 別店舗・別来店グループ・期限切れセッションへ情報が漏れない。
- ローカルテスト、ブラウザ確認、配備後確認を区別して記録する。

## 2026-09-11の実装

- [x] PLT-4374を作成しIn Progressへ移行。ADR-only PR #41のマージ後に実装開始。
- [x] Rust Worker BFF、SQLite Durable Object、Hibernation WebSocketを実装。
- [x] 既存KV sessionの互換読取、招待・参加・退出、Origin検証とグループ分離を実装。
- [x] 数量差分、備考競合、操作IDによる再送排除、永続化した注文確定を実装。
- [x] 公開UIの同一origin中継、共有カート、再接続、注文状況通知を実装。
- [x] Cloud App宣言、ローカルWrangler生成、Rust BFF専用CIを追加。
- [x] Rust unit tests、Wasm lint/build、workerd結合テストを実行。
- [x] 独立ブラウザ2つ＋架空Field fixtureで招待・参加・数量・日本語備考を共有。
- [x] 両端末から確定して同じ注文番号、reloadで復元、片方の追加注文で他方の注文を保持。
Ready PRへ実装を提出する。公開注文UIは `origin/main` の0.4.1から0.5.0へminor更新し、新規Rust BFFは0.1.0とする。
GitHub CI・マージはPRで追跡する。本番配備と実環境での検証は
[配備フォローアップ](../../../todo/plt-4374-order-bff-production/task.md) に分離した。

### 検証の境界

ローカルのFieldは架空データのfixtureであり、本番注文は作っていない。
Rust BFFの結合テストはmock Workerではなく、コンパイル済みWasmを実workerdで実行する。
2接続の同期、操作競合、1回の上流送信、Field状態変更の配信、退出後のstale KV拒否、
再起動後の永続化と不明結果の同じキーによる回収を確認する。
UIは390px幅で表示を確認した。BFFの `wrangler deploy --dry-run` は通過したが、
Cloud App登録・配備やcontrol planeのDO設定反映を証明するものではない。

### 残る外部前提

着手時点のtachyon-apps PR #9496は未マージ、Cloud App一覧に `fieldcafe-order-bff` は未登録。
本タスクでは前提PRのマージや本番環境への適用は行わない。手順は
[design.md](design.md) と `web/apps/order-bff/README.md` に記録した。

### 最終ローカルチェック

- `mise run order-bff:check`: Rust 7件、fmt、wasm32 clippy通過。
- `mise run order-bff:integration`: コンパイル済みWasm/workerd結合テスト通過。
- `mise run public-order:test` と終了通知追加後の `npm --prefix web run test/typecheck`: UI 58件、型生成、型チェック、SSR/client build通過。
- 両Workerの `wrangler deploy --dry-run`: 通過。GitHub CIは追加済み・未実行。
- 文書リンク、YAML parse、`git diff --check`: 通過。

Miniflare 5のローカル中継はCloseフレーム交換後もTCP FINを遅延することがある。
Rustを使わない最小DOでも再現したため、期限切れテストは明示的な終了通知とサーバーの
Closeフレーム(code 1008)を確認し、テストclientのTCP接続を解放する。
実際のtxcloud.app上での接続終了は配備後ゲートに残す。
