# 公開注文を TACHYON Field API へ移す設計

## 1. 結論

切り替えの境目は **公開注文 Worker** に置く。Worker が `OrderingBackend` という
1つの port を持ち、実装が2つ並ぶ。

- `cafe` — 従来。Field Cafe の Axum API がエントリーポイント・セッション・冪等記録を
  持ち、`FIELD_CAFE_STORE_TOKEN` で Field を代理呼び出しする。
- `field` — Field API の `/v1/public/order-*` を直接呼ぶ。Worker が BFF として
  ブラウザの `__Host-` cookie を終端し、Field の session token をサーバ側で持つ。

既定は `cafe`。Worker 変数 `FIELD_CAFE_ORDER_BACKEND` に `field` と明記したときだけ
切り替わる。誤記・未設定はすべて `cafe` に落ちる。

> **2026-09-05 追記**: `cafe` backend と切替変数は撤去した。本番は初回配備から `field`
> で、戻し先の Cafe API 側 `/v1/public/order-*` も既に無い。以降この節は経緯の記録。

Rust 側に port を置かなかったのは、置けなかったからである。Field の session token を
cookie と対応づけて保持する場所が必要になり、それは Cafe の DB になる。つまり
「Cafe の暫定3テーブルを消す」という移行の目的が、port の置き場所そのものによって
達成できなくなる。Field 側 DD 第2節の図が Worker を BFF として描いているのも同じ理由で
ある。

## 2. `OrderingBackend`

```ts
interface OrderingBackend {
  readonly name: 'cafe' | 'field'
  entryPoint(publicToken: string): Promise<OrderEntryPoint>
  startSession(publicToken: string): Promise<StartedSession>
  menu(): Promise<Menu>
  placeOrder(input: PlaceOrderInput): Promise<Order>
  currentOrder(): Promise<Order>
  endSession(): Promise<void>
}
```

port が返すのは、画面がすでに描いている `OrderEntryPoint` / `Menu` / `Order` である。
`web/packages/ordering` の型は一切変えない。`OrderFlow` も `status` ルートも、どちらの
実装が答えたかを知らない。

**失敗は port の外で意味づける。** 両実装とも `PublicOrderApiError` を投げるだけで、
「404 は `notFound()`」「401/404/410 は注文なし」といった画面の判断は
`public-order.functions.ts` に1か所だけ置く。実装ごとに判断を持たせると、切り替えた
瞬間に同じ状況が別の画面になり得る。互換契約はここで担保する。

**実装は1リクエスト1インスタンス。** `orderingBackend()` は呼ぶたびに新しい閉包を返す。
`field` 実装は「いま発行したばかりの session token」を覚えて、同一リクエスト内の
セッション開始→メニュー取得で KV を読み直さずに済ませる。Worker の isolate は多くの
お客さまを跨いで生き続けるので、その記憶がリクエストより長生きしてはならない。

## 3. `field` 実装の勘所

### 3.1 session token の置き場所

Field API は `Set-Cookie` を出さない。`POST /v1/public/order-sessions` の応答に
`session_token` が1度だけ現れ、以後は `Authorization: OrderSession <token>` で提示する。
Field API は `api.<field>`、注文ページは `order.<店舗>` にいるので、cookie は
`SameSite=None` にしない限り届かず、そこまでして CSRF 面を開く理由がない。

したがってトークンは Worker で止まる。ブラウザが受け取る `__Host-field_order_session`
には 128bit のランダムな BFF セッションID だけが入り、`PUBLIC_ORDER_SESSIONS` KV が
`ID → Field token` を持つ。cookie を盗んでも、その QR が指す席のセッション以上のものには
ならない。

**KV を選んだ理由。** アクセス形が write-once / read-many / delete-once で、キーは
一度も読まれたことのない乱数である。新規キーの読み取りはどのキャッシュにも当たらず
中央ストアへ行くので、「セッションはあるのに見つからない」窓が開かない。結果整合が
効くのは reset の delete だけで、delete を一瞬追い越したトークンは Field 側で既に
`expired` になっている——最悪でも画面が既に知っている 401 が返る。

TTL は Field の `expires_at` を正とし、KV の下限 60 秒で丸める。エントリーポイントが
広告する `session_ttl_secs` は、応答に使える時刻が無かったときの控えにすぎない。

### 3.2 ADR-0001 決定5 との関係

ADR-0001 は「KV を session、注文状態、冪等性の**正本**に使わない」と決めている。この
実装はそれに反しない。セッションの正本は Field の `public_order_sessions` であり、
有効期限も idle timeout も状態遷移も Field が判定する。冪等性の正本は Field の
`public_order_idempotency` である。KV にあるのは BFF ローカルの対応表1行で、失われても
お客さまはセッションを開き直せばよく、注文の重複も取り違えも起きない。

むしろ ADR-0001 決定3（Worker は presentation BFF であり、商品・価格・注文状態・冪等性の
正本を持たない）は、この PR で**初めて完全に**満たされる。従来はそれらを Cafe の Axum API が
持っていた。

### 3.3 注文本文

```json
{ "customer_name": "やまだ", "items": [{ "product_id": "pd_…", "quantity": 2 }] }
```

これだけである。Field の `PlacePublicOrderRequest` は `deny_unknown_fields` なので、
`table_number` や `sales_channel_detail` や `session_id` を足すと 400 になる。無視では
なく拒否であることが重要で、店舗・席・注文経路・受け渡し方法は QR の裏のトークンから
サーバが決める。URL や本文をいじって偽装する余地が構造的に無い。

`variant_id` / `option_ids` / `note` は Field の `PublicOrderLine` にあるが、この画面は
まだ選択肢を持たないので送らない。serde の `Option` は欠けていれば `None` になる。

### 3.4 wire 変換

`public-order/field-contract.ts` に閉じる。Field と Cafe API の差は3つある。

| | Cafe API | Field API |
| --- | --- | --- |
| 命名 | camelCase | snake_case |
| メニューの器 | `items` | `products.items` |
| 注文の金額 | 円 | nanodollar（1円 = 1,000,000） |

メニューの `list_price` は Field でも円なので、変換が要るのは注文の金額だけである。
カテゴリは Cafe API が応答前に `sort_order` で並べていたので、同じ並びをここで作る。
商品名は `publication_name` があればそれを使う——`src/menu.rs` と同じ優先順である。

### 3.5 埋まらない差

Field の `PublicOrderResponse` に `customer_name` が無い。注文直後は BFF が受け取った
呼出名をそのまま返せるが、`GET …/current/order` で読み戻したときは `null` になる。
現在の完了画面も注文状況画面も呼出名を表示していないため、見た目は変わらない。表示
したくなった時点で Field 側に追加が要る。

## 4. 段階と、戻り道

| 手順 | 内容 | 戻し方 |
| --- | --- | --- |
| 1 | port と `field` 実装、flag（この PR） | flag が既定 `cafe` なので、何も起きていない |
| 2 | テスト店舗で QR・キオスク双方から実注文 | — |
| 3 | flag 反転 | flag を `cafe` に戻す。Cafe 側は無傷 |
| 4 | `resolve_credentials` の店舗トークン分岐を削除 | ここから先は戻れない |
| 5 | Cafe の暫定テーブル削除 | |
| 6 | `sales_channel_detail` 書き込み停止、`order_entry_mode` 読み取りへ | |

手順3までは Cafe 側のコードもテーブルも触らない。だから戻す操作が「変数を1つ書き換える」
だけで済み、その状態を短期間維持できる。手順4以降を同じ PR に入れると、この性質が消える。

### 手順6が今は打てない理由

`order_entry_mode` は Field の `consumer_orders` に列としてあり、公開注文が書き込む。
しかし読み取れる API が無い。`/v1/storekit/orders` の `OrderResponse` にも、公開の
`PublicOrderResponse` にも出ていない（`table_number` は両方に出る）。

スタッフの注文一覧（`src/orders.rs` の `decode_channel_detail`）が `order_entry_mode` へ
移るには、Field 側が応答に載せる必要がある。載るまでは `sales_channel_detail` の読み取りを
残す。書き込みの停止だけを先に行うと、公開注文の行から経路が引けなくなる。

## 5. 検証

契約テスト（`field-contract.test.ts`）が固定するのは次である。

- flag は `field` と明記したときだけ切り替わる。誤記は `cafe` に落ちる。
- Field の snake_case エントリーポイントが既存の `OrderEntryPoint` になる。
- カテゴリが `sort_order` の順に並ぶ。商品名は `publication_name` を優先する。
- nanodollar が円になる。
- 読み戻した注文の呼出名は `null` である（3.5 の差を、忘れないように固定する）。
- BFF セッション cookie は不透明IDだけを載せ、`Domain` を持たない。

実 Field API での確認（手順2）はこのリポジトリの変更では行えない。ERP の
`/v1/field/order-entry-points` でテスト店舗の QR とキオスクを払い出し、`PUBLIC_ORDER_SESSIONS`
KV namespace を用意したうえで、注文後に Field 側の `order_entry_mode` と `table_number` を
確認する。
