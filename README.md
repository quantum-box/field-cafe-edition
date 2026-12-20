# Field Cafe Edition

Field Cafe Edition は、カフェ業務向けのデスクトップアプリケーションです。
CourseBoard と同じく、Rust API と React/Vite UI を分離し、UI を Tauri v2 で
デスクトップアプリとして配布できる構成にしています。

## 構成

- `src/`: Axum ベースの Rust API
- `desktop/src/`: React + TypeScript UI
- `desktop/src-tauri/`: Tauri v2 のネイティブシェル（API を同梱して起動します）
- `web/apps/public-order/`: QR・iPadキオスク共通のTanStack Start / Cloudflare Worker。
  ドッグランの事前受付（`/r/{店舗ID}`）もここが配信する
- [`staff-ios/`](staff-ios/README.md): iPhone・iPad 用の SwiftUI スタッフアプリ（TestFlight 配信対象）
- `mobile/`: 比較検証用に残している Whisker 版スタッフアプリ
- `tests/`: API の統合テスト
- `docs/src/tasks/`: 実装タスクと設計メモ

1台の端末をお客さまとスタッフで共有します。お客さまはモバイルオーダーと
ドッグラン受付を、スタッフは注文入力・注文状況・メニュー管理・顧客管理を使います。

ドッグラン受付は、お客さま自身のスマートフォンからも始められます（**事前受付**）。
公開アプリの `/r/{店舗ID}` で店頭と同じ4段階を入力すると6桁の受付コードが出て、
店頭端末でそのコードを入力した瞬間に受付番号が発行されます。匿名の要求は Field の
顧客台帳に触れません（ADR-0004）。

メニュー、カート、注文、注文ステータス、顧客は本アプリで保持せず、
**TACHYON Field** を正とします。Rust API は Field への薄い前面であり、
ブラウザから Field を直接呼ぶことはありません。スタッフの操作はリクエストの
bearer をそのまま Field へ転送し、お客さまの注文は店舗トークンで代理呼び出しします。

Field に対応する概念がないものだけを、このアプリが持ちます。いまのところ
ドッグランの**愛犬と来場受付**がそれにあたり、MySQL（Tachyon が払い出す TiDB）へ
保存します。受付したお客さま本体は保存せず、Field の顧客台帳を参照します。
受付時はFieldの会員受付APIへ顧客・愛犬・同意を登録してから来場記録を保存します。
同意項目はFieldから読み込み、事前受付の場合は店頭確定時に回答します。
Fieldの会員プラン販売は、この画面の来場コースとは別です。

公開注文Workerは同一originのBFFとして動き、Fieldの資格情報をブラウザへ渡しません。
CloudflareのWorker、domain、WAF/rate-limit、bindingは、このリポジトリから手作業で作成せず、
`quantum-box/governance` のTerraformで管理します。

## 注文ボードのリアルタイム更新

お客様の「みんなで注文」は、従来どおり Rust Worker の `OrderGroup` が卓と来店ごとにカートと注文状態を同期します。
スタッフの注文ボードは複数の卓とキオスクの注文を扱うため、同じ注文確定処理から
スタッフ専用の `OrderBoard` にも変更を通知します。お客様の接続には他の卓の通知を送りません。

管理画面・厨房モニター・SwiftUI スタッフアプリは、公開注文 Worker の
`/api/order-staff/board/ticket` へ Bearer と `x-operator-id` を送ります。
Worker はスタッフ API の `GET /v1/order-board` で権限を確認してから、30 秒間だけ使える
使い切りチケットを発行します。端末はこれを WebSocket のサブプロトコルに指定して
`/api/order-staff/board/events` に接続します。10 分で再認証します。

- `tachyon.yml` の `ORDER_BOARDS` はテナントごとに 1 つの Durable Object を使います。
  従来のチケットには接続完了・注文変更・設定変更の合図を送ります。
- 新しい端末は `ticket-v2` で注文一覧の読み取り権限も確認し、認証した店舗の照合表を受け取ります。
  Field の初回確定応答に `x-order-board-created` がある店頭払いの QR・キオスク注文は、
  注文明細を直接反映し、並行して既存 API と照合します。店舗の照合には
  `field-order-store:v1:` と店舗 ID をつないだ文字列の SHA-256 を使います。
  店舗不明・再送・オンライン決済・64 KiB 超の注文は従来の再取得で反映します。
- QR・キオスク注文は Field の注文確定応答に付く `x-order-board-key` を使います。
  値は `field-order-board:v1:` にテナント ID を続けた文字列の SHA-256（小文字の 16 進表記）です。
  スタッフ操作は端末が書き込み成功後に認証付きで変更を通知します。通知に失敗しても注文を再送しません。
- 再接続時に一覧と設定を読み直します。古い端末からの変更や決済の反映も拾うため、
  接続中も 5 秒ごとに注文を確認します。共有注文を無効にしたプレビュー環境では定期確認のみです。

ビルド後に `node web/apps/public-order/scripts/board-integration.mjs` を実行すると、
ローカルの Worker と SQLite、新旧両方式の WebSocket で配信とテナント分離を確認できます。

## 必要なツール

- Rust stable
- Node.js 24
- npm 11
- mise
- Docker（ローカル開発とテスト用の MySQL に使います）
- Tauri が要求する OS ごとのシステム依存関係

```bash
mise install
mise run setup
```

## 設定

`.env.example` と `desktop/.env.example` をそれぞれ `.env` へ複写して埋めます。
API 側は接続先の Field とテナント (`FIELD_CAFE_OPERATOR_ID`) を指定します。店舗
トークンは持ちません。スタッフの操作は本人の Tachyon 資格情報で、お客さまの注文は
Field が発行する session token で Field へ届きます。未設定のままでも起動しますが、
メニュー・注文・顧客の画面は「TACHYON Field に接続できません」と表示します。

受付の保存先は `FIELD_CAFE_DATABASE_URL`（無ければ `DATABASE_URL`）から読みます。
テーブルは起動時に自動で作成されます。ローカルでは MySQL をコンテナで起動します
（`api:dev` などのタスクからも自動的に呼ばれます）。

事前受付の結果未確認からの自動復旧は、接続先 Field が会員登録の `requestKey`
による重複防止を実際に実装していると確認した場合に限り、
`FIELD_CAFE_MEMBERSHIP_REPLAY_VERIFIED=true` を設定して有効にします。既定は無効です。
初回送信時と復旧時の両方で有効でなかった受付は自動再送せず、Field と受付履歴を
スタッフが確認します。完了した受付の一時的な復旧データは消去されます。
会員プランまたは証明書が有効な店頭受付では、Field への送信前に店頭端末に
受付コードを保存します。結果が不明の場合は、受付一覧または受付履歴を確認し、
必要に応じて受付一覧から復旧してください。コードの解除はスタッフが状況を確認して
行います。コードは端末・店舗ごとの記録であり、他の端末の確認には受付一覧を使います。
事前受付での無料プラン付与も既定では無効です。接続先 Field が `planIfAbsent` に
よる同時付与の防止に対応していることを確認した後だけ、
`FIELD_CAFE_PLAN_GUARD_VERIFIED=true` を設定します。
同様に、Field の `rejectDuplicateSubjects` が稼働していることを確認した場合は
`FIELD_CAFE_SUBJECT_GUARD_VERIFIED=true` を設定し、事前受付の愛犬重複を防ぎます。
既存プランを再利用する場合は、Field の `reuseExistingPlanId` の動作を確認した後だけ
`FIELD_CAFE_EXISTING_PLAN_VERIFIED=true` を設定します。登録済み愛犬を再利用する場合も、Field の `reuseExistingSubjectIds` を検証した後だけ
`FIELD_CAFE_EXISTING_SUBJECT_VERIFIED=true` を設定します。登録済み証明書の再利用は、
Field の `reuseExistingCredentialIds` を検証した後だけ
`FIELD_CAFE_EXISTING_CREDENTIAL_VERIFIED=true` を設定します。証明書を事前受付の
店頭確定時に新規登録するには、Field の `rejectDuplicateCredentials` が動作することを確認し
`FIELD_CAFE_CREDENTIAL_GUARD_VERIFIED=true` も設定します。証明書の更新は、Field の
`updateExistingCredentials` の競合確認と再送を検証した後だけ
`FIELD_CAFE_CREDENTIAL_UPDATE_VERIFIED=true` を設定します。いずれも既定では無効です。

```bash
mise run db:up
```

## 開発

API と Vite をそれぞれ別ターミナルで起動します。

```bash
mise run api:dev
mise run desktop:dev
mise run public-order:dev
```

ブラウザで `http://127.0.0.1:5173` を開くと、Vite のプロキシを通して API へ接続します。
ヘッダーのタブで各画面を行き来できます。

ドッグランのスタッフ受付・公開受付は、サンプルデータを使って Storybook で確認できます。

```bash
npm --prefix desktop run storybook
```

会員番号での照合は、Field の顧客の追加項目にキー `member_number`（テキスト）として登録した値を使います。

Tauri アプリとして起動する場合は次を実行します。API はアプリの中で動くため、
`api:dev` を別に立ち上げる必要はありません。

```bash
mise run tauri:dev
```

## 検証

```bash
mise run check
```

個別には `api:test`、`desktop:test`、`desktop:build`、`public-order:test`、
`public-order:build`、`tauri:check` を利用できます。

公開注文のローカルURLは `http://127.0.0.1:5174/o/<publicToken>` です。`<publicToken>`
は Field の注文エントリーポイント（`tachyon-field-api` の `/v1/field/order-entry-points`）
が発行する QR トークンで、Worker は Field の公開注文 API を直接呼びます。接続先は
`web/apps/public-order/.dev.vars`（`TACHYON_FIELD_API_BASE_URL`。事前受付用に
`FIELD_CAFE_API_BASE_URL`）で設定してください。

API の統合テストは実際の MySQL を使います。`FIELD_CAFE_TEST_DATABASE_URL` が
未設定のときはスキップするため、`mise run api:test` から実行するか、
環境変数を明示してください。

```bash
FIELD_CAFE_TEST_DATABASE_URL=mysql://root:fieldcafe@127.0.0.1:13306/field_cafe cargo test
```

## 設計メモ

- [モバイルオーダーとメニューシステム](docs/src/tasks/in-progress/mobile-order-menu-system/design.md)
  に、Field との境界と、Field 側に足りていない機能をまとめています。
- [顧客管理と受付記録の永続化](docs/src/tasks/in-progress/customer-management/design.md)
  に、顧客台帳を Field に置いたまま来場履歴を持つ方法をまとめています。
