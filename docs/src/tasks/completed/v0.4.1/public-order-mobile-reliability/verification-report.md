# 検証記録

2026-09-07、ローカルWorkerとテストField APIで実施。

## 自動検証

- `mise run public-order:test`: Cloudflare型生成、テスト46件、Workerビルド、型チェック成功。
- セッション境界テスト追加後の `mise exec -- npm --prefix web test`: 9ファイル53件成功。
- 追加後の `tsc --noEmit`: 成功。`git diff --check`: 成功。
- 同一QRの有効セッション再利用、別QR・期限切れ・不正期限・旧形式・欠落セッションの拒否、新規セッションのQRへの紐付けを検証。
- 15秒更新、通信失敗時の最終結果保持と復旧、同時リクエスト抑止、unmount時停止を検証。

## ブラウザ検証

agent-browserの独立セッションで、実際の公開Worker・ローカルKVから `tests/field-stub.mjs` の架空カフェAPIへ接続した。本番の注文は作成していない。

- 375×812: メニュー → 数量追加 → 確認 → 注文確定 → 完了。
- 確認画面の数量ボタンは44×44px。`scrollWidth = innerWidth = 375`。
- 注文完了後の再読込で同じ注文を表示。API側件数もsession=1/order=1を保持。
- 注文状況ページを開き、スタブの `/test/ready` で状態更新。再読込せず「お渡し準備完了」へ更新。
- 「追加で注文する」で空のメニューへ復帰。session=2/order=1となり、余分な注文は作成されない。
- 320、390、768px幅の確認画面も `scrollWidth = innerWidth`。
- 別QRを開くとsession=3/order=1。元のセッションを使い回さない。
- [確認画面375px](screenshots/confirm-375.png)、[自動更新後の状況画面375px](screenshots/status-375.png)を目視確認。

## 再現方法

1. `node web/apps/public-order/tests/field-stub.mjs` を起動する。
2. ローカル `.dev.vars` の `TACHYON_FIELD_API_BASE_URL` を `http://127.0.0.1:18744` にする。
3. `mise run public-order:dev` を起動し、`http://127.0.0.1:5174/o/test-public-token-4344-qr-a` を開く。
4. 状況更新はスタブの `http://127.0.0.1:18744/test/ready`、件数確認は `/test/counts`。

## 残る確認

- 修正の本番配備・実Field APIでの注文完了は未実施。公開サイトのHTTP 200は前段調査時の確認で、修正後の証拠ではない。
- iPhone Safari実機のホームインジケータ・キーボード、iPadキオスク実機は未確認。安全領域はCSS対応を実装したが、Chromiumの幅変更で実機挙動まで証明しない。
- 旧KVレコードはQR紐付け情報を持たないため、安全に再利用できずQR再訪時に新しいセッションとなる。デプロイ前から開いている注文状況の継続はこの移行の制約。
