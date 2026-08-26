# QR・キオスク対応の注文導線

## 概要

既存のモバイルオーダーを、お客さま自身のスマートフォンで QR コードから利用する
導線と、店頭の共有 iPad をキオスクとして利用する導線へ広げる。両者は同じメニュー、
カート、注文確定、注文状態を使う一方、店舗・テーブルの解決、セッション寿命、注文後の
初期化、注文状況の再表示方法が異なる。

注文ドメインを画面種別に分岐させず、Field Cafe Edition で安全な公開導線を先に構築する。
汎用化できる注文エントリーポイント、ゲストセッション、冪等性、公開注文 API は、契約を
安定させてから TACHYON Field API へ移せる境界に置く。

## スコープ

1. QR とキオスクを同じ公開注文画面へ接続するエントリーポイント
2. サーバ発行のゲスト注文セッションと、注文後・放置後のセッション終了
3. サーバ側で確定する店舗、テーブル、注文経路
4. 注文確定の冪等性、レート制限、公開画面とスタッフ画面の分離
5. QR では自分の注文状況を再表示し、キオスクでは完了後に個人情報を残さない導線
6. Field Cafe Edition から TACHYON Field API へ共通機能を移す段階的な境界

オンライン決済、プリンター・KDS 連携、オフライン注文受付、商品オプション、
多言語対応、iPad の MDM 設定作業は本タスクでは扱わない。これらを妨げない契約にはする。

## 対象候補

- `web/apps/public-order/` の TanStack Start 公開注文 Worker、SSR、セッション境界
- `web/apps/operator/` へ移す既存スタッフ UI と Tauri shell
- `web/packages/ordering/` の画面非依存な注文フローと API 契約
- `src/` の公開注文 API、エントリーポイント、ゲストセッション、冪等性
- Field クライアントと注文ユースケースの境界
- Field Cafe 用 MySQL の暫定テーブル
- API・React・ブラウザのシナリオテスト

具体的なファイル分割は設計レビュー後に確定する。

## 設計

- [設計文書](design.md)
- 関連: [モバイルオーダーとメニューシステム](../../../in-progress/mobile-order-menu-system/task.md)
- Linear issue: 未作成
- ADR: [ADR-0001: 公開注文アプリを Cloudflare Workers 上の TanStack Start で構築する](../../../../architecture/decisions/ADR-0001-public-order-cloudflare-tanstack-start.md)
- Field API 側の所有権は、Field リポジトリで別途 DD・ADR を作成する。

## 実装フェーズ

1. DD レビューと、Field API に置く最終契約の合意
2. frontend workspace 化、公開注文 Worker とスタッフ/Tauri アプリの分離
3. エントリーポイント、ゲストセッション、冪等な注文確定 API
4. QR 導線と注文状況の再表示
5. キオスクの自動初期化、放置タイムアウト、復旧導線
6. セキュリティ、API、React、実ブラウザの検証
7. 契約安定後に Field API へ共通部分を抽出

## 検証計画

- API: URL の値を改変しても店舗・テーブル・モードを偽装できないこと
- API: 同じ冪等キーによる再送が注文を重複作成しないこと
- API: 失効・無効化したエントリーポイントと期限切れセッションを拒否すること
- React: QR とキオスクで同じ商品・金額・注文確定ロジックを利用すること
- React: キオスク完了後と放置後にカート、氏名、注文参照情報が消えること
- ブラウザ: スマートフォン幅の QR 導線、iPad 横・縦のキオスク導線を実 API で確認
- 契約: Field Cafe 実装と将来の Field API 実装に同じシナリオテストを適用

## 完了条件

- QR を読み取ったお客さまが、対象店舗・テーブルを再入力せず注文できる。
- 共有 iPad では、1組の注文終了または放置後に次のお客さま向けの初期状態へ戻る。
- QR とキオスクが同じ注文ユースケースを使い、画面種別が価格や注文状態を決めない。
- 店舗、テーブル、注文経路はサーバ設定から決まり、リクエスト本文では上書きできない。
- 再タップ、タイムアウト後の再送、通信再試行で注文が重複しない。
- 公開画面からスタッフ用の注文一覧・メニュー管理・顧客管理へ到達できない。
- Field API へ移す対象と Field Cafe に残す対象がコードと契約テストで分離されている。

## 実装結果

- リリースバージョン: `0.4.0`
- `web/apps/public-order` に TanStack Start SSR / Cloudflare Worker を追加した。
- `web/packages/ordering` に画面非依存の注文型、カート計算、状態遷移を分離した。
- Axum に公開注文エントリーポイント、HttpOnly session、menu、冪等注文、自己注文参照、resetを追加した。
- QRはsessionとplaced orderをリロード時に復元し、kioskは開始操作時にsessionを発行して終了・放置時に破棄する。
- 公開APIはstaff bearerへfallbackせず、tenant、store、table、modeを本文から受け取らない。

## 検証結果

- Rust: format、clippy、unit/contract/Field stubテスト成功。
- Web: Cloudflare型生成、Vitest 11件、TypeScript、TanStack Start production build、Wrangler dry-run成功。
- 既存面: desktopのtype-check、Vitest 41件、Vite build、Tauri `cargo check`成功。
- ブラウザ: iPhone 14相当でQR注文・注文状況、iPad 1024x1366でkiosk開始・注文・終了・cookie消去をローカルAPI stubで確認した。
- MySQLを使う公開注文の同一冪等キーcheckout replayテストをCIへ追加した。ローカルDocker daemonが応答しなかったため、実DB実行結果はPR CIを正とする。
- self-hosted runnerの同時実行枠を超えないよう、desktopと公開Workerの検証は同じfrontend job内で境界を分けて直列実行する。

Cloudflare本番deploy、custom domain、WAF/rate-limit、実Field商品での注文、iPad MDM/Web Clipは
アプリ実装とは別の運用gateであり、このPRでは実施しない。

## リスクと後続作業

- 印刷済み QR は撮影・共有できるため、テーブル識別は本人確認や決済権限として扱わない。
- 店舗トークンによる代理呼び出しは暫定であり、公開注文 API の Field 移管まで権限を
  必要最小限に絞る必要がある。
- Field の商品マスタと storefront カタログの分離、店内飲食・テーブル項目の不足は
  既存タスクの Field 側 Issue 解決が必要である。
- Field API への抽出は別リポジトリの変更になるため、Field 側 DD・ADR・リリースを
  独立したタスクで行う。
