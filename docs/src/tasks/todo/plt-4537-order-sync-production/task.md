# 卓上QRによる同期注文の実装・本番有効化

実装: [PLT-4537](https://linear.app/issue/PLT-4537)。配備・検証: [PLT-4552](https://linear.app/issue/PLT-4552)。[設計](../../completed/v0.5.1/plt-4537-table-order-sync/design.md)。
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

## 2026-09-11 配備の進捗

- Cafe PR #44をマージ済み。管理コンソールはcommit `a72d4db7` の本番build `bld_01m27qzr554ebryb9f1rtnfn1h` が成功。
- UIの自動build `bld_01m27qzxjq09hzjdbtkyg1249v` は同期secret未登録で停止。既存の本番は切り替わっていない。
- 基盤PR #9496は競合解消、Worker secret登録対応、CI生成物修正済み。Field PR #1385の認証付きブラウザ試験も成功。両PRの残るCIと本番反映を確認する。
- 有効化用のpublic-order 0.5.2を準備。productionの接続先を同期Workerへ変更し、previewはdisabledを維持する。生成binding型がURL文字列になっても切替判定を型検査できるようにした。Web 79 testsとbuild/typecheck成功。
- 本番検証は既存の「Field Cafe 検証」テナント内の専用QRで実施する。検証注文のキャンセル、QRの無効化まで実施し、結果を追記する。

有効化変更のマージ条件は、Fieldのスタッフ用QR所属確認と同期Workerの本番稼働、および両Workerの同期secret解決を確認できること。本番の共有注文確認はその後の別ゲートとする。
