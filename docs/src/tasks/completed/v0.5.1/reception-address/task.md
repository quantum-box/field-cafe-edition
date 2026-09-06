# 受付の住所入力

Linear: https://linear.app/issue/PLT-4290

受付画面に住所入力を追加し、Field顧客への保存まで接続する。設計は [design.md](design.md)。

- 対象: desktop受付フォーム、受付API、Field顧客送信、事前受付の住所保持
- 検証: フォーム・送信テスト、Rustテスト、型チェック。実環境への配備は別途。

## 実装結果

- 住所5項目を任意のまとまりとして追加。入力途中の不足と郵便番号形式を検証。
- 受付票への表示、Fieldへのsnake_case送信、空住所の送信省略に対応。
- 事前受付のJSONカラム追加と引き継ぎに対応。既存DBは起動時にカラム追加、重複カラムエラーのみ無視。

## 検証

- `mise run desktop:test`: 型チェック、77テスト成功。
- `cargo test --lib`: 58テスト成功。
- `cargo clippy --all-targets -- -D warnings`: 成功。
- `cargo test --test api --no-run`: DB統合テストのコンパイル成功。
- DB統合テスト実行はローカルDocker無応答で未実施。ブラウザ接続が切れたため実画面確認も未完了。
- 本番配備・本番DBマイグレーション・実Fieldへの住所保存確認は未実施。
