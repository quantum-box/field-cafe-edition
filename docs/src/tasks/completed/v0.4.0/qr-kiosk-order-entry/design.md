# QR・キオスク対応の注文導線設計

## 1. 結論

QR とキオスクは別の注文システムにせず、同じ公開注文フローに異なる
`OrderEntryPoint` を与える。エントリーポイントは店舗、任意のテーブル、利用モード、
セッションポリシーをサーバ側で保持する。ブラウザは URL に含まれる推測困難な公開識別子を
提示するだけで、`tenantId`、`tableNumber`、`channel` を注文本文から指定しない。

Field Cafe Edition で先に実装するが、注文ドメインは `OrderingService` の契約の後ろへ
置く。エントリーポイント、ゲストセッション、冪等な注文確定、注文状況参照はカフェ固有では
ないため、契約が安定した段階で TACHYON Field API に移す。ブランド、画面文言、iPad の
キオスクシェル、ドッグラン受付は Field Cafe Edition に残す。

## 2. 背景と現状

既存実装は `OrderPad` をお客さま注文とスタッフ入力で共用し、Field の storefront、
cart、checkout、order lifecycle を利用している。共通化の方向は正しいが、実運用の
公開注文導線には次の不足がある。

- 画面が単一のタブ UI であり、お客さま画面からスタッフ用画面が見える。
- `sessionId`、`channel`、`tableNumber` をブラウザが生成・申告している。
- bearer が無い呼び出しは店舗トークンへ一律フォールバックするため、公開可能な API の
  範囲がルート単位で明示されていない。
- 注文確定に冪等キーがなく、二度押しや通信再試行で重複注文が起こり得る。
- QR の店舗・席解決、共有端末の利用者交代、放置セッションの破棄がない。
- 自分のスマートフォンでは注文状況を保持したいが、共有 iPad では前の利用者の情報を
  直ちに消す必要がある。この差がモデル化されていない。

## 3. 目的と非目標

### 目的

- 個人スマートフォンと共有 iPad の双方から同じ注文を作る。
- 価格、在庫可否、注文状態、入力検証を画面モードごとに複製しない。
- 公開アクセスで店舗権限を漏らさず、改ざんと重複注文を防ぐ。
- 将来 Field API へ共通部分を移すとき、UI を作り直さず接続先を替えられるようにする。

### 非目標

- オンライン決済と返金
- 通信断中に注文を受理し、後から同期する機能
- プリンター、KDS、呼び出しディスプレイ
- 商品バリエーション、トッピング、アレルギー備考
- iPad 端末の購入、Apple Business Manager、MDM の導入作業

初期リリースの支払いは既存どおりカウンター払い、受け渡しは pickup とする。

## 4. 用語とモデル

画面の違いと注文の業務状態を混ぜない。

| 概念 | 値の例 | 所有者 | 用途 |
| --- | --- | --- | --- |
| `entryMode` | `qr`, `kiosk`, `staff` | サーバ設定 | セッション終了と画面文言を決める |
| `salesChannel` | `physical_store` | Field | 売上の業務チャネル |
| `fulfillmentMethod` | `pickup` | Field | 受け渡し方法 |
| `storeId` | `store_...` | サーバ設定 | 注文先店舗 |
| `tableId` | `table_...` または無し | サーバ設定 | 席 QR の配置先 |
| `orderSessionId` | 推測困難な ID | サーバ | 1回のゲスト注文操作 |

現在の `OrderChannel = self | staff` は、個人端末と共有端末を区別できず、クライアントが
申告できるため廃止する。表示・分析用の entry mode はエントリーポイントから注文へ
サーバ側で写す。

### OrderEntryPoint

```text
OrderEntryPoint
  id                 内部 ID
  public_token_hash  URL に印刷する公開トークンのハッシュ
  tenant_id          Field の実行テナント
  store_id           注文先店舗
  table_id           席 QR の場合のみ設定
  mode               qr | kiosk | staff
  enabled            即時停止用
  idle_timeout_secs  主に kiosk 用
  idle_warning_secs  kiosk の破棄前警告時間
  session_ttl_secs   注文状況を参照できる期間
  version            QR 再発行・失効判定用
```

公開トークンは bearer 認証情報ではない。撮影された QR から席を偽装される可能性があるため、
本人確認、スタッフ権限、決済権限には使わない。ただし総当たりと管理画面からの漏えいを防ぐ
ため十分なエントロピーを持たせ、保存時はハッシュ化し、無効化と再発行を可能にする。

### GuestOrderSession

```text
GuestOrderSession
  id
  entry_point_id
  field_cart_id       作成後のみ
  state               active | submitting | placed | expired
  order_id            placed 後のみ
  expires_at
  last_seen_at
```

注文確定の冪等記録は `(session_id, idempotency_key)` を一意にし、同じキー・同じ本文なら
最初の結果を返す。同じキーで本文が異なる場合は `409 Conflict` とする。

## 5. 利用者フロー

### QR: 自分のスマートフォン

1. テーブルまたは店頭の QR から `https://<order-origin>/o/<public-token>` を開く。
2. サーバがエントリーポイントを解決し、店舗名、テーブル表示、モード、公開メニューを返す。
3. 同一 origin の HttpOnly cookie にゲストセッションを発行する。
4. お客さまが商品を選び、確認画面から注文を確定する。
5. 注文番号と状態を表示する。再読み込みしても期限内は自分の注文だけ再表示できる。
6. 「追加で注文する」は新しいセッションを明示的に開始する。

QR に `tenantId` や `tableNumber` の平文クエリを置かない。一般 QR は `table_id = null`、
テーブル QR は設定済み `table_id` とし、初期版では利用者に自由入力させない。

### キオスク: 共有 iPad

1. MDM またはホーム画面 Web App から、キオスク用エントリーポイントを常時表示する。
2. 「注文をはじめる」で毎回新しいゲストセッションを作る。
3. 注文確定後は注文番号を一定時間表示し、「終了」で即時に初期化する。
4. 操作が無い状態が 90 秒続いたら警告し、その後 30 秒でカートと入力値を破棄する。
5. placed 済み注文は破棄せず、端末上の参照情報だけを消して開始画面へ戻す。

90 秒 + 30 秒は初期値であり、`OrderEntryPoint` の設定として変更可能にする。氏名などの
個人情報を DOM、Web Storage、履歴、エラーログへ残さない。iPad は Guided Access または
MDM の Single App Mode を前提とするが、アプリ自身もスタッフルートへのリンクを出さない。

## 6. 画面構成

```plantuml
@startuml
rectangle "PublicOrderShell" {
  [EntryBootstrap]
  [Menu]
  [Cart]
  [Confirmation]
  [OrderComplete]
  [OwnOrderStatus]
}

rectangle "ModePolicy" {
  [QR policy\nstatus retention]
  [Kiosk policy\nidle reset / privacy]
}

rectangle "StaffShell" {
  [Order Queue]
  [Menu Admin]
  [Customer Admin]
}

[PublicOrderShell] --> [ModePolicy]
[PublicOrderShell] --> [Ordering API]
[StaffShell] --> [Authenticated API]
@enduml
```

`OrderPad` を `OrderFlow` に改め、メニュー、カート計算、確認、注文確定は完全に共用する。
QR とキオスクの差は `ModePolicy` が提供する次の値だけに閉じる。

- 開始時に自動でセッションを作るか
- 完了画面を保持するか、何秒で消すか
- idle timeout と警告時間
- 追加注文・終了ボタンの文言
- 注文状況を再表示できるか

公開シェルとスタッフシェルはルートだけでなく bundle または最上位レイアウトを分ける。
非表示タブで済ませず、公開画面から管理コンポーネントを到達不能にする。API 側の認可は
別途必須であり、bundle 分離を認可の代わりにはしない。

## 7. API 契約

Field Cafe Edition に最初に置く公開契約を次の形とする。Field API への移管時もレスポンス
形状とエラーコードを維持する。

### エントリーポイントとセッション

```http
GET /v1/public/order-entry-points/{publicToken}
POST /v1/public/order-sessions
POST /v1/public/order-sessions/current/reset
```

`GET` は表示用の店舗・テーブル名、`entryMode`、タイムアウト設定のみ返す。内部 tenant ID、
店舗トークン、Field の権限情報は返さない。`POST` は public token を受け、Secure、HttpOnly、
SameSite=Lax の `__Host-field_order_session` cookie を発行する。状態変更は same-origin のみ許可し、
`Origin` を検証する。

### メニュー、注文確定、状況

```http
GET  /v1/public/order-sessions/current/menu
POST /v1/public/order-sessions/current/orders
GET  /v1/public/order-sessions/current/order
```

注文確定は `Idempotency-Key` を必須にする。

```json
{
  "customerName": "山田",
  "items": [
    { "productId": "pd_...", "quantity": 2 }
  ]
}
```

本文に `sessionId`、`tenantId`、`storeId`、`tableNumber`、`channel` を含めない。API は cookie
から session、session から entry point、entry point から店舗・席・モードを解決する。
メニュー ID と金額は確定時に Field から再検証し、ブラウザ計算の合計を信用しない。

スタッフ向けの `/v1/orders`、`/v1/menu/items`、`/v1/customers` は公開名前空間から分離し、
スタッフ bearer と Field policy を必須にする。bearer が無いから店舗トークンを使うという
現在の共通フォールバックは廃止し、店舗サービス資格情報を使えるのは公開注文ユースケース
だけに限定する。

## 8. コンポーネント境界

```plantuml
@startuml
actor Guest
actor Staff

Guest --> "Public Order Web"
Staff --> "Staff Web / Tauri"
"Public Order Web" --> "Public Order HTTP Adapter"
"Staff Web / Tauri" --> "Staff HTTP Adapter"

"Public Order HTTP Adapter" --> "OrderingService"
"Staff HTTP Adapter" --> "OrderingService"
"OrderingService" --> "OrderingBackend port"
"OrderingBackend port" --> "Field StoreKit adapter"
"OrderingService" --> "EntryPointRepository"
"OrderingService" --> "OrderSessionRepository"
"OrderingService" --> "IdempotencyRepository"
"Field StoreKit adapter" --> "TACHYON Field API"
@enduml
```

HTTP handler から `FieldClient` を直接組み立てず、次のアプリケーション契約を経由する。

- `bootstrap_entry(public_token)`
- `start_guest_session(entry_point_id)`
- `get_orderable_menu(session_id)`
- `place_order(session_id, idempotency_key, items, customer_name)`
- `get_own_order(session_id)`
- `reset_guest_session(session_id)`

Field の cart → items → checkout という手順、nanodollar 変換、暫定
`sales_channel_detail` 符号化は adapter 内に閉じる。UI と HTTP DTO は Field 固有の手順を
知らない。これにより、後から `OrderingBackend` を Field の新しい公開注文 API に置き換えられる。

## 9. Field API への抽出方針

| 機能 | 初期配置 | 最終配置 | 理由 |
| --- | --- | --- | --- |
| メニュー・商品・価格 | Field | Field | 既存の正本 |
| cart・checkout・order lifecycle | Field | Field | 既存の注文ドメイン |
| 注文エントリーポイント | Field Cafe DB | Field | 店舗・席を持つ業種共通機能 |
| ゲスト注文セッション | Field Cafe DB | Field | 公開注文 API の認証境界 |
| 冪等性と公開注文レート制限 | Field Cafe API | Field API | 注文作成側で一貫して保証すべき機能 |
| QR 画像・掲示物の生成 | Field Cafe | Field の管理 APIも検討 | ブランド・店舗運用との接点が強い |
| 公開注文 UI・文言・テーマ | Field Cafe | Field Cafe | Edition 固有の体験 |
| iPad kiosk policy/UI | Field Cafe | Field Cafe | 端末運用と Edition 固有 UX |
| ドッグラン受付 | Field Cafe | Field Cafe | Field に無いカフェ固有機能 |

抽出は一括移行しない。

1. Field Cafe 内に port と共通シナリオテストを作る。
2. Field 側で DD・ADR を作成し、エントリーポイント、公開セッション、冪等注文 API を追加する。
3. 同じ契約テストを Field API に通す。
4. Field Cafe を Field の公開注文 API へ切り替え、短期間だけ旧実装へ戻せる feature flag を持つ。
5. 実注文の二重書きは行わず、読み取り比較とメトリクス確認後に暫定テーブルを削除する。

API を Field へ移しても、ブラウザが Field の強いトークンを直接保持する構成にはしない。
Field が public session cookie を発行するか、Field Cafe BFF が同一 origin のセッションを
終端して Field の公開注文 API を呼ぶ。

## 10. セキュリティとプライバシー

- 公開 API とスタッフ API をルート、認証解決、レート制限で分離する。
- 店舗サービス資格情報はサーバにのみ置き、公開注文に必要な最小 action に制限する。
- public token、session cookie、冪等キーをログへ出さない。URL を含む access log は token を
  マスクする。
- public token + IP + session の複合レート制限を行い、1要素だけで店舗全体を巻き込まない。
- 商品件数・数量・氏名長にサーバ上限を設ける。価格と販売可否は確定時に再取得する。
- QR の session は注文後も注文状況参照に必要な期間だけ保持し、他注文を列挙できないようにする。
- kiosk は Web Storage を使わず、完了・取消・timeout 時に cookie と画面状態を破棄する。
- CSRF は SameSite cookie、Origin 検証、JSON content type で防ぐ。
- XSS 対策として商品説明を HTML として挿入せず、CSP を設定する。

## 11. 障害時の動作

- メニュー取得失敗: 注文開始不可。再読込を案内する。
- 注文確定の応答喪失: 同じ冪等キーで再送し、結果を回収する。新しい注文を作らない。
- Field 障害: カートを画面内に保持するが注文済みとは表示しない。
- kiosk のブラウザ再起動: active session は破棄して開始画面へ戻す。placed の成否が不明なら
  スタッフ確認を案内し、自動再注文しない。
- QR の再読込: cookie が有効なら active cart または自分の placed order を復元する。
- ネットワーク断: オフライン注文を受理しない。古いメニューを表示する場合も注文ボタンは
  無効化し、オンライン復帰後に販売可否と価格を再検証する。

## 12. 可観測性と運用

最低限、次を entry mode、store、結果コード別に計測する。token、氏名、注文内容はラベルに
含めない。

- entry bootstrap 成功・失敗
- session 開始、timeout、明示終了
- menu 取得時間と Field エラー
- order attempt、idempotent replay、placed、rejected、unknown outcome
- kiosk reset と復旧回数

QR は管理画面から無効化・再発行できるようにし、印刷物には店舗名とテーブル名を人間が
照合できる表示として併記する。キオスクには接続状態とスタッフ向け復旧コードを出すが、
設定値や内部エラーは表示しない。

## 13. テスト戦略

### 契約・ユースケース

- QR と kiosk が同じ商品、価格、注文結果を得る。
- client が table、mode、tenant を送っても契約上受理されない。
- 同一冪等キーの並行リクエストでも Field checkout が1回だけ実行される。
- Field timeout 後の再送で既存結果を回収する。
- 期限切れ、無効化、ローテーション済み token/session を拒否する。
- 他 session の order ID を指定しても参照できない。

### UI

- 375px 前後のスマートフォン、iPad portrait/landscape で主要操作が見切れない。
- kiosk の idle 警告、継続、破棄、完了後初期化。
- QR の再読込と注文状況復元。
- 二度押し時に同じ冪等キーを使い、ボタンを多重実行できない。
- 公開 bundle/route にスタッフナビゲーションがない。

### 実環境境界

ローカル Field stub、Field API の契約テスト、Field Cafe の実ブラウザ、実 Field 接続を別々に
記録する。ローカル stub 成功を実 Field 接続の証明にせず、QR のカメラ読取、iPad の
Guided Access/MDM、デプロイ後の public origin も独立して確認する。

## 14. 移行手順

1. 既存 `/v1/orders` はスタッフ専用として認証必須にする。
2. 公開注文用の route と credential resolver を追加し、既存 UI はまだ切り替えない。
3. 公開 `OrderFlow` を feature flag 下で QR、次に kiosk の順で導入する。
4. テスト店舗・テスト商品で注文を作り、終了後に明示して削除または取消する。
5. 旧 `channel/self` と client 指定 `sessionId/tableNumber` を読み取り停止する。
6. Field API 抽出後は契約テストを通して backend adapter を切り替える。

DB 変更は追加 → 移行 → 読み取り切替 → 削除の順にし、Field への二重注文は行わない。

## 15. 代替案

### QR 用とキオスク用に別アプリを作る

セッション UX は単純になるが、メニュー、価格、カート、注文確定の修正が二重になるため採用しない。
最上位シェルと mode policy のみを分ける。

### QR に tenant と table をそのまま入れる

構築は容易だが、URL 改変を業務コンテキストとして受理してしまい、無効化・再発行も難しいため
採用しない。サーバ管理のエントリーポイントへ解決する。

### ブラウザから Field StoreKit を直接呼ぶ

強いトークンの保管、CORS、公開 API の認可、origin と cookie の管理が不適切になるため採用しない。

### 最初から全機能を Field API に実装する

プラットフォーム契約が未確定のまま Field を広げると、カフェ固有 UX まで混入する。Field Cafe で
port と契約テストを固め、共通部分だけを移す。

## 16. 未決事項

実装開始前に次を決める。

1. QR はテーブル固定 QR を基本とするか、店舗共通 QR も併用するか。
2. kiosk にテーブル選択を許すか、設置場所へ固定するか。初期提案は設置場所固定である。
3. QR で注文状況を保持する時間。初期提案は営業日内、最大12時間である。
4. 注文時に氏名を残すか、注文番号だけにするか。個人情報最小化の観点では任意の呼出名がよい。
5. Field API 側で entry point を店舗・施設・テーブルのどの集約が所有するか。
6. Field API の公開 session を Field origin cookie で終端するか、Edition BFF に残すか。
7. 売切れ、営業時間外、注文一時停止を Field のどの状態で表すか。

## 17. 公開アプリの構成

### 17.1 選定

公開注文アプリは **React 19 + TanStack Start + Cloudflare Workers** の full-stack Web
application とする。SPA 専用構成にはせず、`GET /o/$publicToken` の初回 document request を
Worker で SSR する。token 検証、session cookie、店舗・席・mode の bootstrap を済ませてから
HTML を返し、以後のメニュー・カート・確認・完了は hydrated React の `OrderFlow` で扱う。

TanStack Start は Cloudflare Vite plugin を使って Workers へ直接 build/deployし、実行時の
Node.js server は持たない。選定理由は次のとおりである。

- type-safe route、loader、search parameter、server function を注文フロー全体で使える。
- SSR と client navigation を1つの route tree で扱い、無効な QR を HTML 生成前に拒否できる。
- Workers bindings を server function から利用でき、asset、rate limit、service binding、
  observability を同じ runtime に統合できる。
- Vite、React、Vitest、Testing Library という既存資産を維持できる。
- 公開 UI と edge BFF を1 artifact にしながら、注文ドメインの正本は Field API に残せる。

2026-08-26 時点で TanStack Start は v1 Release Candidate である。実装開始時に stable release と
Cloudflare integration の状態を再確認する。stable 未到達または Preview/本番相当の spike で
blocking issue が出た場合は、Cloudflare Workers と API 契約を維持したまま、GA の React
Router 7へ切り替える。framework の都合で Field API 契約や注文データを変えない。

### 17.2 リポジトリ構成

```text
web/
  package.json
  apps/
    public-order/          TanStack Start + Cloudflare Workers
    operator/              既存 React/Vite + Tauri frontend
  packages/
    ordering/              カート計算、注文入力型、状態、共通コンポーネント
    api-client/            公開・スタッフ API の型付き client
    design-tokens/         色、文字、余白、アクセシビリティ token
desktop/src-tauri/         Tauri の Rust shell。当面パスを維持
src/                       既存 Axum API と移行期間の Field adapter
```

既存 `desktop/` を一度に移動せず、最初に `web/apps/public-order` と workspace を追加する。
公開 Worker が本番相当で動いた後に operator source を移し、Tauri shell は最後まで独立 build
可能にする。

`packages/ordering` には商品・カートの型、数量と合計、入力 validation、注文 state machine、
画面非依存コンポーネントを置く。Worker binding、cookie、QR token、idle timer、キオスク終了、
スタッフ権限はアプリ固有なので共通 package へ入れない。

### 17.3 route と render

```text
/o/$publicToken               SSR bootstrap + OrderFlow
/o/$publicToken/status        QR の自分の注文状況
/unavailable                  店舗停止・通信障害
/expired                      token/session 失効
```

menu、confirm、complete を必ず別 URL にせず、注文 state machine として同じ entry route 内で
遷移させる。これにより kiosk の browser history に前利用者の確認画面を残しにくくする。
status route に order ID は含めず、HttpOnly session cookie が所有する注文だけを返す。

SSR loader は public token を上流 API へ渡し、解決済みの店舗表示名、席表示名、entry mode と
短命 session を得る。tenant ID、店舗資格情報、Field policy は client payload に含めない。
注文確定は TanStack server function が same-origin request を受け、`Idempotency-Key` を保った
まま Field API の公開注文 API へ中継する。

### 17.4 Cloudflare runtime 境界

```plantuml
@startuml
actor Guest
cloud "Cloudflare" {
  [WAF / Rate Limit]
  [TanStack Start Worker]
  [Workers Assets]
  [Optional Session DO]
}
rectangle "TACHYON Field API" as Field

Guest --> [WAF / Rate Limit]
[WAF / Rate Limit] --> [TanStack Start Worker]
[TanStack Start Worker] --> [Workers Assets]
[TanStack Start Worker] --> [Optional Session DO]
[TanStack Start Worker] --> Field : public ordering contract
@enduml
```

Cloudflare側の責務は SSR、cookie 終端、CSRF/Origin 検証、edge rate limit、静的asset配信、
Field APIへの薄い中継である。商品、価格、販売可否、注文、最終的な冪等性は Field API を正本と
する。TanStack server function にカフェの注文ルールを実装しない。

Field API の公開注文契約が完成するまで、同じ `OrderingBackend` contract で Field Cafe Axum
APIを上流にできる。ただし Worker → Axum → Field の経路は移行用であり、API切替後に外す。

### 17.5 状態と bindings

- Workers Assets: fingerprint付きJS/CSS/画像を配信する。
- Secrets/Service bindings: 上流サービス資格情報または内部 Worker 呼出しに使う。
- Rate Limiting binding: public token/session単位の濫用抑止に使う。正確な課金・注文回数判定には
  使わない。
- Durable Objects: 同一sessionの並行操作、kiosk timeout、短命session調停が必要な場合だけ使う。
- KV: session、注文状態、冪等性の正本には使わない。

Durable Object を導入しても、Field API の冪等性を省略しない。Workerが上流成功後・DO記録前に
失敗する可能性があるため、注文重複を最終的に防げるのは注文を作る Field API 側である。
初期版はField API sessionだけで成立させ、DOは並行送信やrealtime要件が実測で必要になってから
追加する。

### 17.6 配信、domain、IaC

公開注文は `https://order.<public-domain>` のcustom domainを持つ単独Workerとして配信する。

```text
order.<public-domain>
  /assets/*       Workers Assets。immutable cache
  /o/*            TanStack Start SSR
  /_server/*      framework内部server function
```

Cloudflare Pagesは新規採用せず、Workersを使う。Worker、custom domain、binding、secret参照、
WAF/rate-limit設定などのCloudflareリソースは、GitHub UIや手作業を正本にせず
`quantum-box/governance` のTerraformで管理する。アプリのbuild/deploy契約はこのrepoに置く。

HTML、entry bootstrap、session/order responseは `no-store`、fingerprint付きassetは長期
`immutable` とする。旧Worker versionと新Field APIの互換期間を最低1世代持たせ、段階的
traffic切替とrollbackで同じ注文を二重送信しない。

### 17.7 PWA と iPad

初期版はWeb App Manifestを持つがService Workerは導入しない。

- QR利用者はインストールせず、Safari/Chromeから利用する。
- iPadはMDMのmanaged Web Clipを`FullScreen=true`で配布する。
- supervised iPadのSingle App Modeまたは店頭のGuided Accessを組み合わせる。
- 注文POSTをBackground Syncへ入れず、通信断中は注文済みと表示しない。

### 17.8 性能とセキュリティ

- entry SSR responseとhydrationを実機・低速回線で計測する。
- 初期client JavaScriptはgzip 250 KB以下を目標にし、route単位で遅延分割する。
- system font、responsive image、商品画像無しでも操作可能なUIを使う。
- `Content-Security-Policy`、`frame-ancestors 'none'`、`Referrer-Policy: no-referrer`、
  `X-Content-Type-Options: nosniff`、不要機能を閉じる`Permissions-Policy`、HSTSを設定する。
- public token、cookie、氏名、注文内容をWorkers LogsやAnalytics Engineのlabelへ出さない。
- Turnstileは通常注文へ最初から課さず、bot濫用が実測された導線へ限定する。

### 17.9 代替とfallback

| 候補 | 判断 |
| --- | --- |
| React Router 7 on Workers | GAのfallback。TanStack StartのRCリスクが解消しない場合に採用する |
| Astro on Workers | content/islandsには強いが、型付きの多段transaction flowはTanStackが適する |
| Next.js/vinext | vinextがbetaで、今回Next互換層を必要としないため採用しない |
| Hono + React/Vite | runtime制御は明快だが、route/data/server function規約を自前化するためfallbackにしない |
| Swift/Tauri mobile | Web Clipで満たせないプリンター・カードリーダー等が確定した場合のみ再検討する |
| SPA-only | QR token検証とsession開始を初回document requestで完了できないため採用しない |

## 18. 公開アプリのリリース単位

公開注文アプリは operator/Tauri と同じリポジトリに置くが、build artifact、health、version、
公開 URL を別に扱う。

- `public-order-worker`: TanStack Start Worker と asset version
- `field-cafe-api`: BFF/API version
- `operator-desktop`: Tauri 配布 version

1つのリポジトリにあることを「同時に正常」とみなさない。Worker build、deployment、public
URL、SSR、session cookie、実Field注文、iPad Web Clipを独立したgateとして検証する。

## 19. ADR 判断

- 公開アプリruntime: [ADR-0001](../../../../architecture/decisions/ADR-0001-public-order-cloudflare-tanstack-start.md)
- Field API が注文エントリーポイントと公開ゲストセッションを所有する判断は複数 Edition に
  影響するため、Field 側で別の ADR を作成する。

## 20. 参考資料

- [TanStack Start: Hosting on Cloudflare Workers](https://tanstack.com/start/latest/docs/framework/react/guide/hosting)
- [TanStack Start: Overview](https://tanstack.com/start/latest/docs/framework/react/overview)
- [Cloudflare Workers: TanStack Start](https://developers.cloudflare.com/workers/framework-guides/web-apps/tanstack-start/)
- [Cloudflare Workers: Web applications](https://developers.cloudflare.com/workers/framework-guides/web-apps/)
- [Cloudflare Workers: Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Cloudflare Durable Objects](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/)
- [Apple Device Management: WebClip](https://developer.apple.com/documentation/devicemanagement/webclip)
