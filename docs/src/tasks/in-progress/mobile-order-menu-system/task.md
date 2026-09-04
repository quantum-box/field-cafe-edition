# モバイルオーダーとメニューシステム

## 概要

カフェの注文を、お客さま自身のスマートフォンからも、スタッフのスマートフォンからも
受けられるようにする。あわせて、その注文の元になるメニュー（商品マスタ）を
店舗側で編集できるようにする。

メニュー、カート、注文、注文ステータス、顧客はすべて TACHYON Field に置く。
本アプリは Field への薄い前面であり、業務ルールを二重に持たない。

## スコープ

1. お客さま向けモバイルオーダー（メニュー閲覧 → 数量選択 → 注文送信 → 注文番号表示）
2. スタッフ向け注文入力（同一画面・同一 API、テーブル番号と氏名を代理入力）
3. 注文状況一覧と、Field のピックアップ・ライフサイクルに沿った状態遷移
4. メニュー管理（追加・編集・公開/非公開・削除）
5. Rust API から Field への中継（テナント指定、スタッフ bearer 転送、店舗トークン代替）
6. Field に無い項目（テーブル番号・注文経路）の暫定表現と、その Field 側 Issue 化

決済連携、オプション/トッピング、備考欄、印刷、スタッフ認証、注文のリアルタイム通知は
本タスクでは扱わない。理由と Issue は「Field 側の不足機能」に記載する。

## 対象

- `src/config.rs`（新規）
- `src/field.rs`（新規）
- `src/gateway.rs`（新規）
- `src/menu.rs`（新規）
- `src/orders.rs`（新規）
- `src/reception.rs`（`src/lib.rs` から分離）
- `src/lib.rs`、`src/main.rs`
- `tests/field_gateway.rs`（新規）
- `desktop/src/OrderPad.tsx`、`OrderQueue.tsx`、`MenuAdmin.tsx`、`session.ts`（新規）
- `desktop/src/App.tsx`、`Reception.tsx`、`api.ts`、`styles.css`
- `.env.example`、`desktop/.env.example`、`README.md`

## 設計

- [設計文書](design.md)
- Linear issue: 未作成
- ADR: 不要。Field を共通基盤とする方針は既存の顧客管理と同じ境界であり、
  新しい長期的アーキテクチャ判断は行っていない。

## 実装フェーズ

1. Field の StoreKit / Order Products 契約の確認（`tachyon-field.openapi.yaml`）
2. Rust 側の Field クライアントと BFF endpoint
3. Field スタブに対する統合テスト
4. お客さま／スタッフ共用の注文画面と注文状況画面
5. メニュー管理画面
6. host-side 品質チェックと、ローカル Field スタブによる通し確認

## 検証結果

- Rust: `cargo fmt --check`、`cargo clippy --all-targets -D warnings`、41テスト通過
  （うち `tests/field_gateway.rs` の7件は Field スタブに対する通し確認）
- React: TypeScript 型検査、19テスト、Vite build 通過
- ローカル通し確認: Field の StoreKit / Order Products を模したスタブを立て、
  実 API・実 UI で以下を確認した。
  - メニュー取得（カテゴリ順、公開名の優先）
  - 3点1,760円の注文送信 → 注文番号表示 → 注文状況一覧への反映
  - 受付済み → 確認済み → 準備中 → お渡しできます の状態遷移
  - メニュー追加と、公開/非公開の切り替え
  - 注文導線に出ていないメニューへの「注文導線に未反映」表示
- 375 x 812 で横方向のはみ出しがないことを確認
- 実 Field への接続確認は未実施（テナントと店舗トークンが必要）

## Field 側の不足機能

本タスクで Field に足りないと判明した点。アプリ側で代替せず Issue とする。
5 件とも 2026-08-25〜26 に Field 側で完了した。Cafe 側の追随は
[公開注文を TACHYON Field API へ移す](../public-order-field-migration/task.md) の
「残っていた穴を塞ぐ」に記録した。追随の過程で見つかった読み戻しの不足は
[tachyonfield#1305](https://github.com/quantum-box/tachyonfield/issues/1305) に起票した。

1. 未認証のお客さまが直接呼べる storefront 注文 API が無い
   — [quantum-box/tachyonfield#1135](https://github.com/quantum-box/tachyonfield/issues/1135)
2. `/v1/order/products` で登録したメニューが `/v1/storekit/products` に出てこない
   — [quantum-box/tachyonfield#1136](https://github.com/quantum-box/tachyonfield/issues/1136)
3. カート・注文明細にバリエーション/オプション/備考を持てない
   — [quantum-box/tachyonfield#1137](https://github.com/quantum-box/tachyonfield/issues/1137)
4. 店内飲食（イートイン）とテーブル番号を表す場所が無い
   — [quantum-box/tachyonfield#1138](https://github.com/quantum-box/tachyonfield/issues/1138)
5. 注文の更新を購読する手段が無く、ポーリングしかできない
   — [quantum-box/tachyonfield#1139](https://github.com/quantum-box/tachyonfield/issues/1139)

詳細と根拠は [設計文書](design.md) の「Field 側の不足機能」に記載する。

## 完了条件

- お客さまが自分の端末でメニューを見て注文でき、注文番号を確認できる。
- スタッフが同じ画面から代理入力でき、テーブル番号を残せる。
- 注文状況画面で、いま行うべき操作が1つだけ提示される。
- メニューの追加・編集・公開切り替え・削除が Field の商品マスタに反映される。
- 注文導線に出ていないメニューが、その旨とともに一覧に表示される。
- Field へ接続できない場合、入力内容を保ったまま再試行できる。

## リリース

- ベースバージョン: `0.1.1`（`origin/main`）
- PRバージョン: `0.2.0`
- 変更種別: minor

## リスクと後続作業

- お客さまの注文は店舗トークンで Field を呼ぶ。トークンはサーバ側にのみ置くが、
  Field 側に匿名 storefront API ができるまでは店舗権限での代理呼び出しになる。
- テーブル番号と注文経路は `sales_channel_detail` に `staff/table:12` として載せている。
  Field が項目を持てば `orders.rs` の encode/decode を外して移行する。
- メニュー管理と注文導線が別テーブルであるため、当面はメニュー登録だけでは
  注文できない。Field 側の統合後に「未反映」表示を外す。
- スタッフ認証は本タスクの対象外。認証が入るまで、スタッフ画面は端末の運用で守る。
