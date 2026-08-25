# モバイルオーダーとメニューシステムの設計

## 目的

同じ1つの注文を、お客さまの端末からも、スタッフの端末からも作れるようにする。
注文が生まれる場所は2つでも、注文そのもの、メニュー、料金、状態遷移は1つにする。

そのため、共通部分はすべて TACHYON Field に置く。本アプリが持つのは画面と、
Field にまだ項目が無いものの暫定表現だけである。

## 境界

```text
ブラウザ / Tauri                Rust API (このアプリ)          TACHYON Field
────────────────────────────    ──────────────────────────    ─────────────────────────
モバイルオーダー ─┐                                          /v1/storekit/products
スタッフ注文入力 ─┼─ /v1/menu ──────────────────────────────  /v1/storekit/categories
                  ├─ /v1/orders ────────────────────────────  /v1/storekit/carts
注文状況         ─┤                                          /v1/storekit/checkout_sessions
                  ├─ /v1/orders/{id}/{transition} ──────────  /v1/storekit/orders/...
メニュー管理     ─┴─ /v1/menu/items ───────────────────────  /v1/order/products
```

ブラウザは Field を直接呼ばない。Field のトークンをブラウザに置けないこと、
`tachyon-field-api` の CORS が本アプリの origin を知らないことの2点による。

## 認証とテナント

Field は `x-operator-id` で実行テナントを決める。これは OpenAPI には現れないが、
無いと拒否される。テナントはサーバの設定（`FIELD_CAFE_OPERATOR_ID`）から渡す。

呼び出し主体は2通りある。

- スタッフ: リクエストの `Authorization` をそのまま上流へ転送する。Field は
  その人の権限で判断する。共有のサービスアカウントに寄せない。
- お客さま: Field に匿名で呼べる storefront 注文 API が無いため、店舗トークン
  (`FIELD_CAFE_STORE_TOKEN`) で代理呼び出しする。これは Field 側の不足を
  埋めるための措置であり、[tachyonfield#1135](https://github.com/quantum-box/tachyonfield/issues/1135)
  の解決後に外す。

設定が無い場合は 503 と「TACHYON Field に接続できません」を返す。運用の未設定を
利用者の入力ミスのように見せない。

## メニューの2つの姿

Field には商品の置き場所が2つあり、ID空間が異なる。

| | ERP 商品マスタ | storefront カタログ |
| --- | --- | --- |
| API | `/v1/order/products` | `/v1/storekit/products` |
| テーブル | `order_products` | `products`（legacy commerce） |
| ID | `prod_…` | `pd_…` |
| 書き込み | REST / GraphQL あり | Field に作成 API が無い |
| 注文可否 | 不可 | カートとチェックアウトが参照する |

これは Field 自身の `docs/domain/inventory-source-of-truth.md` に記録がある既知の
分岐である（「`order_products` の id (`prod_…`) と `catalog::ProductId` (`pd_…`) は
ID 空間が異なる」）。

本アプリはこれを隠さない。

- 注文画面は `/v1/storekit/products` を読む。実際に注文できるものだけを出す。
- メニュー管理は `/v1/order/products` を書く。Field にある唯一の商品マスタ書き込み口である。
- メニュー管理の一覧は、名前が storefront 側に見つからない行に
  「注文導線に未反映」を出す。名前照合は弱い鍵なので、自動で結びつけず表示に留める。

storefront の公開条件は `status = 'ACTIVE' AND publication_status = 'PUBLIC'` である。
したがって「メニューから外す」は削除ではなく `publicationStatus` を `PRIVATE` にすることとし、
画面の「非公開にする」はそれを行う。

## 注文の流れ

```text
カート作成 → 明細追加 → チェックアウト → placed
POST /carts   POST /items   POST /checkout_sessions
```

チェックアウトは `payment_method: in_store`、`fulfillment_method: pickup` を送る。
カフェはカウンター精算なので決済事業者を挟まず、Field のピックアップ経路
（`placed → confirmed → preparing → ready → picked_up`）がそのまま厨房の工程になる。

注文状況画面は、いまの状態から進める操作を1つだけ出す。Field が許さない遷移を
画面に並べても押せないだけであり、選択肢を増やす意味がない。

金額は Field が nanodollar（1円 = 1,000,000）で返す。円への変換は
`field::yen_from_nanodollar` の1か所に閉じる。

## Field に項目が無いもの

テーブル番号と注文経路（お客さま自身 / スタッフ代理）を置く場所が Field に無い。
当面 `sales_channel_detail` に `staff/table:12` の形で載せる。

- 符号化と復号は `orders.rs` の `encode_channel_detail` / `decode_channel_detail`
  の2関数だけに置く。Field が項目を持てば、この2つを外して移行できる。
- 復号は自分が書いた形式以外を解釈しない。他アプリの注文が同じ一覧に並んだとき、
  その `store_id` をテーブル番号として表示しないため。

## 画面

- モバイルオーダーとスタッフ注文入力は同じ `OrderPad` である。文言とテーブル番号の
  扱いだけが違う。価格や在り物の判断が2実装に分かれないことを優先した。
- 1画面に、メニュー・選択中の内容・合計・送信を縦に並べる。375px 幅で横スクロールが
  出ないこと、加減ボタンが44px以上であることを条件とした。
- 送信に失敗しても選択は消さない。作り直しを強いるとカウンターに列ができる。
- 注文状況はポーリング（15秒）で更新する。Field に購読手段が無いため。

## エラーとアクセシビリティ

- Field の失敗はそのまま素通しせず、401/403/404/4xx/5xx を区別して
  `{ "error": ..., "message": ... }` に写す。UI は message をそのまま出す。
- 数量は `aria-label` を持ち、変更は `aria-live` で読み上げる。
- 失敗は `role="alert"` で通知する。
- `prefers-reduced-motion` は既存の規定を継承する。

## 検証

- Rust: 設定、認証主体の決定、メニューの公開判定、注文の入力検証、
  テーブル番号の往復、キューの開閉判定
- 統合: Field スタブに対し、送信した body とヘッダ、受け取った JSON の解釈を確認
- React: メニューのカテゴリ分け、合計、送信 body、失敗時の保持、
  次工程ボタン、未反映バッジ、公開切り替え
- 手動: ローカル Field スタブで注文からお渡しまでを通し確認
- 実 Field への接続、Docker、認証、永続化は対象外

## Field 側の不足機能

いずれもアプリ側で代替せず、Field への Issue とする。

1. **未認証のお客さま向け storefront 注文 API が無い。**
   ([tachyonfield#1135](https://github.com/quantum-box/tachyonfield/issues/1135))
   `/v1/storekit/*` は全て bearer 必須で、`route_authorization.rs` が公開扱いに
   しているのは `/v1/public/storefront/{tenant_id}/…` の予約系のみ。モバイル
   オーダーは店舗トークンでの代理呼び出しになっている。
2. **メニュー登録と注文導線が繋がらない。** 上記「メニューの2つの姿」のとおり。
   ([tachyonfield#1136](https://github.com/quantum-box/tachyonfield/issues/1136))
3. **カート明細にバリエーション・オプション・備考が無い。**
   ([tachyonfield#1137](https://github.com/quantum-box/tachyonfield/issues/1137))
   `AddCartItemRequest` は `product_id` と `quantity` のみ。ホット/アイス、
   サイズ、トッピング、「ミルク少なめ」を表現できない。
4. **店内飲食とテーブル番号が無い。**
   ([tachyonfield#1138](https://github.com/quantum-box/tachyonfield/issues/1138))
   `FulfillmentMethod` は `pickup` と `delivery` のみで、席番号を持つ項目が無い。
5. **注文更新の購読手段が無い。** 厨房画面がポーリングになる。
   ([tachyonfield#1139](https://github.com/quantum-box/tachyonfield/issues/1139))
