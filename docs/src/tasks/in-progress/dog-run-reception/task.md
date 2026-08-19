# ドッグラン受付画面

## 概要

Bernard Square の紙の「ドッグラン 1日利用コース申込用紙」を、受付スタッフが
一画面で登録できるデジタル受付へ置き換える。確認事項、飼い主情報、1〜2頭の愛犬情報、
利用料金を同じ画面で扱い、入力完了後に Rust API から受付番号を発行する。

## スコープ

1. 1頭・2頭コースと料金の選択
2. 飼い主の氏名、ふりがな、電話番号、任意のメール・住所入力
3. 愛犬の名前、犬種、年齢、性別入力
4. 利用前確認事項のチェック
5. `POST /v1/receptions` による受付番号と料金の返却
6. 受付完了、入力エラー、API エラーの画面表示

写真自体の保存、OCR、ワクチン証明書のアップロード、決済、永続データベース、認証は
本タスクでは扱わない。

## 対象

- `desktop/src/App.tsx`
- `desktop/src/api.ts`
- `desktop/src/styles.css`
- `desktop/src/App.test.tsx`
- `src/lib.rs`

## 設計

- [設計文書](design.md)
- Linear issue: 未作成
- ADR: 不要。既存の React UI / Rust API 境界内の機能追加であり、長期的な
  アーキテクチャ判断は行わない。

## 実装フェーズ

1. 申込書の項目整理と受付フロー設計
2. Rust API の受付登録 endpoint
3. React の受付フォームと完了状態
4. host-side 品質チェック
5. Playwright による実 API 接続確認

## 検証計画

- Rust API の正常系、犬頭数、必須項目、確認事項不足のテスト
- React の初期表示、コース変更、受付完了のテスト
- TypeScript 型検査、Vite build、Tauri crate check
- Playwright で入力から受付完了まで操作
- 390px 幅で入力と料金確認が破綻しないことを確認

## 検証結果

- Rust: `cargo fmt --check`、Clippy、8テストを通過
- React: TypeScript 型検査、3テスト、Vite build を通過
- Playwright: 1440 x 900 と 390 x 844 でレイアウトを確認
- Playwright: 861px では受付票を右側に維持し、860px 以下では縦並びへ
  切り替わることを確認
- Playwright: 実 API へ受付を送信し、`POST /api/v1/receptions` の
  `201 Created` と受付番号 `RCP-0001` の表示を確認
- 受付完了後の「次の受付をはじめる」で初期状態へ戻ることを確認
- 画面記録: [受付画面](screenshots/reception.png)
- Docker、永続化、認証、本番環境は今回のスコープ外

## 完了条件

- 1頭・2頭のどちらでも必要情報を入力できる。
- 必須の確認事項が揃うまで受付を完了できない。
- Rust API が受付番号、頭数、料金を返す。
- API エラー時に入力内容を維持したまま再試行できる。

## リスクと後続作業

- API は初期プロトタイプとして永続化せず、再起動で受付番号の連番が戻る。
- 本番利用前に認証、永続化、重複受付、個人情報保護、監査ログの設計が必要。
- ワクチン証明書の画像処理と OCR は別タスクとする。
