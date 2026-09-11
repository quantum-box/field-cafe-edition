# 注文BFFの本番配備と2端末検証

Linear: [PLT-4374](https://linear.app/issue/PLT-4374)。
[実装記録](../../completed/v0.5.0/plt-4374-mobile-order-realtime/task.md) と
[同期設計](../../completed/v0.5.0/plt-4374-mobile-order-realtime/design.md) を参照。

実装はReady PRへ提出するが、本番配備はTachyon側のDO宣言対応が前提のためtodoとして残す。
ローカルのテスト成功やWrangler dry-runを実配備の完了とは扱わない。

- [ ] PLT-4353 / tachyon-apps PR #9496のmerge・本番反映を確認する。
- [ ] Rust BFFを先に登録・配備し、Wasm、SQLite DO binding/migration、既存KV adoptionを確認する。
- [ ] 稼働中のsession互換性を確認後、UIのORDER_BFF_BASE_URLを切り替える。
- [ ] 分離したテストデータで、txcloud.appの2端末から共有、同時確定、再接続、reload、期限切れ、グループ分離を検証する。
- [ ] Miniflareで別途記録したTCP FIN遅延と区別して、実配備のWebSocket終了を確認する。
- [ ] 検証用データを片付け、配備証拠を記録する。

本番データに接続するリアルタイムpreviewは作らない。previewを使う場合は、UI/BFF/Fieldテストデータとbindingを組で分離する。

マージ時点の本番UI `ORDER_BFF_BASE_URL` は空値とし、既存Field直結を継続する。
BFF未配備の状態でマージだけを理由に接続先を切り替えない。
