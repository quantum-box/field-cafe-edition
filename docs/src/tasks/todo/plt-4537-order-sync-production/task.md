# 卓上QRによる同期注文の実装・本番有効化

Linear: [PLT-4537](https://linear.app/issue/PLT-4537)。[設計](../../completed/v0.5.1/plt-4537-table-order-sync/design.md)。
[実装記録](../../completed/v0.5.0/plt-4374-mobile-order-realtime/task.md) と
[同期設計](../../completed/v0.5.0/plt-4374-mobile-order-realtime/design.md) を参照。

ADR-0007はPR #43で先にマージした。本番配備はTachyon側のDO宣言対応が前提となる。
ローカルのテスト成功やWrangler dry-runを実配備の完了とは扱わない。

- [x] Field通信をUIへ戻す責務と卓上QR・来店世代をADR-0007で定義する。
- [x] Rust BFFのField通信・資格情報保持を除き、UIの認証済み同期経路へ置換する。
- [x] 卓上QRからの自動参加、追加注文、スタッフによる来店終了を実装・検証する。
- [x] 空のORDER_BFF_BASE_URLによりCloud App配備が失敗する設定を直す。
- [ ] PLT-4353 / tachyon-apps PR #9496の競合解消・merge・本番反映を確認する。
- [ ] Rust BFFを先に登録・配備し、Wasm、SQLite DO binding/migrationを確認する。
- [ ] 稼働中のsession互換性を確認後、UIのORDER_BFF_BASE_URLを切り替える。
- [ ] 分離したテストデータで、txcloud.appの2端末から共有、同時確定、再接続、reload、期限切れ、グループ分離を検証する。
- [ ] Miniflareで別途記録したTCP FIN遅延と区別して、実配備のWebSocket終了を確認する。
- [ ] 検証用データを片付け、配備証拠を記録する。

本番データに接続するリアルタイムpreviewは作らない。previewを使う場合は、UI/BFF/Fieldテストデータとbindingを組で分離する。

マージ時点の本番UI `ORDER_BFF_BASE_URL` は `disabled`とし、既存Field直結を継続する。
BFF未配備の状態でマージだけを理由に接続先を切り替えない。

ローカル: Web 79 tests、desktop 116 tests、両フロントbuild/typecheck、Rust 8 testsと実workerd integration成功。UI Worker + Rust Worker + 架空Fieldの2ブラウザで招待なし参加、双方編集、reload保持、注文1件、追加注文2件目、staff inspect/end、旧member401・旧staff世代409、新規空カートを確認。Fieldスタッフ認可の前提はPR #1385。実Field本番確認は未実施。
