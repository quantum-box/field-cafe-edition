# 受付ステップの配置とField郵便番号API連携

[PLT-4362](https://linear.app/issue/PLT-4362): 受付ステップを上端に配置し、セルフ受付・受付できますの表示を削除。

## 2026-09-07 店頭受付の住所入力補助（PLT-4363）

[PLT-4363](https://linear.app/issue/PLT-4363) の対象は店頭 `/reception`。
`desktop/src/api.ts` → Cafe `GET /v1/postal-code-addresses` → Field
`GET /v1/erp/postal-code-addresses?postalCode=...` の経路で住所を取得する。
既存の認証・店舗確認とFieldクライアントを使い、Fieldの `items` 応答を画面へ返す。
Field側の `order:ListAllClients` 権限判定も維持する。zipcloudへの直接接続と
Tauriの追加接続許可は削除した。仕様はFieldの最新mainの `apps/api/src/postal_code.rs`
と `apps/api/src/router.rs` で確認した。

7桁入力後400msで都道府県・市区町村・町域を補完する。複数候補は選択し、
番地・建物名は追記する。検索中の住所編集後は古い応答を適用しない。
8秒でタイムアウトし、失敗・該当なしは手入力または再検索を案内する。
受付登録APIと住所データ形式は変更しない。公開スマートフォン版は対象外。

検証は画面の住所補完・候補選択・失敗・該当なし・遅延応答、Fieldクライアントの
クエリと認証ヘッダー転送・権限エラー伝播、フロントエンドビルド。
実ログインしたブラウザ・Tauri実機・本番Fieldとの接続は未確認。

最新mainの動的フォーム（PR #38）を取り込み、住所欄が無効なら補完UIも表示しない。
認証経路は [ADR-0003](../../../../architecture/decisions/ADR-0003-multi-tenant-staff-api.md) を踏襲する。
APIバージョンはmainの0.5.3から0.5.4、画面/Tauriは0.3.3から0.3.4にpatch更新した。
本番反映は未実施。DB統合テストはCIで確認する。

最終検証: frontend 14ファイル113件（`--maxWorkers=1 --testTimeout=15000`）、
Rust library 68件、frontend build、clippy全ターゲット（警告をエラー扱い）、
Rust format、diff check が成功。
