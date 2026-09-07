# モバイルオーダーの複数人同時注文とリアルタイム同期

## 目的

複数人がモバイルオーダーを同時に利用できるようにする。
Linear: [PLT-4352](https://linear.app/issue/PLT-4352)。
設計は [design.md](design.md)、既存の責務境界は
[ADR-0001](../../../architecture/decisions/ADR-0001-public-order-cloudflare-tanstack-start.md) を参照する。

## 調査結果

- `OrderFlow` のカートは端末内の React state にあり、他端末への同期はない。
- QR 読み込み時に端末ごとの Field session を開始し、同じ QR では cookie を再利用する。
- `useOrderStatus` は自分の注文を15秒ごとに取得する。通知チャネルはない。
- Field API は session の `active/submitting/placed/unknown` 状態と session 単位の冪等性記録を持つ。
- 現在の BFF は `current/order` で単一注文を取得する。グループ注文一覧の契約はない。
- `tachyon.yml` は control plane 生成の Wrangler config を使用する。ローカル用生成スクリプトは既存の配備設定を上書きしない。

## 実装段階

1. 独立したCloud App WorkerへのBFF分離を [ADR-0006](../../../architecture/decisions/ADR-0006-public-order-bff-worker.md) に記録する。
2. [PLT-4353](https://linear.app/issue/PLT-4353) でCloud AppのDurable Objects宣言対応を整備する。
3. BFF抽出と既存セッションの移管・互換性を実装する。
4. 共有方式、来店グループの参加・終了、注文確定の責任範囲を確定し、同期APIとUIを実装する。
5. 複数ブラウザで同時操作、再接続、重複送信、別グループ分離を確認する。

## 完了条件

- 対象方式に沿って複数端末から注文でき、更新が他端末へ反映される。
- 同時操作で変更を失わず、意図しない注文重複が発生しない。
- 一時切断後に正しい状態へ復帰する。
- 別店舗・別来店グループ・期限切れセッションへ情報が漏れない。
- ローカルテスト、ブラウザ確認、配備後確認を区別して記録する。

## 現在の状態

調査、Linear issue 作成、独立BFF WorkerのADR作成まで完了。共有方式は未確定。
設計を先にマージするため、未着手の実装タスクを `todo` に置く。
Cloud Appの現行登録を確認し、注文BFFが未登録であることを確認した。
最新のtachyon-apps mainを参照し、Durable Objects宣言の不足をPLT-4353として子issue化した。
このPRはADR・DD・タスク整理のみ。アプリコード変更と配備は未実施。
文書の差分・相対リンクを確認する。実行コードが変わらないため、ローカルのビルド・ブラウザ検証は省略し、PR CIは別途確認する。
