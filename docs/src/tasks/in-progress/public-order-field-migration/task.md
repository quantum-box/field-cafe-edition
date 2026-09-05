# 公開注文を TACHYON Field API へ移す

## 概要

QR・キオスクの公開注文は、`v0.4.0` で Field Cafe Edition 自身が持った。注文
エントリーポイントはこのアプリの起動時設定にあり、ゲスト注文セッションと冪等記録は
このアプリの MySQL にあり、Field への呼び出しは `FIELD_CAFE_STORE_TOKEN` による
代理呼び出しである。当時からこれは暫定であると記録している。

[PLT-3972](https://linear.app/issue/PLT-3972)（tachyonfield PR #1171）で、その4つが
Field API 側に入った。エントリーポイント、ゲスト注文セッション、冪等な注文確定、
自分の注文参照である。このタスクは Field Cafe Edition をそちらへ切り替える。

Linear: [PLT-3994](https://linear.app/issue/PLT-3994)

## スコープ

tachyonfield の `docs/tasks/plt-3972-public-order-platform.md` 第7節の手順3〜7を、
段階を飛ばさずに行う。

1. `OrderingBackend` に Field 公開注文 API 向け実装を足し、feature flag 下に置く。
   既定は旧実装のままにする。
2. テスト店舗・テスト商品で QR とキオスク双方から注文し、`order_entry_mode` と
   `table_number` が Field 側に入ることを確認する。
3. flag を反転する。短期間だけ旧実装へ戻せる状態を維持する。
4. `src/gateway.rs` の `resolve_credentials` から `FIELD_CAFE_STORE_TOKEN` の分岐を
   削除する。
5. Cafe 側の `public_order_sessions` / `public_order_idempotency` と、起動時設定の
   `FIELD_CAFE_ORDER_ENTRY_POINTS` を削除する。
6. `sales_channel_detail` への符号化書き込みを止め、読み取りを `order_entry_mode` へ
   切り替える。

注文の二重書きはしない。DB 変更は 追加 → 移行 → 読み取り切替 → 削除 の順で、削除は
読み取り切替の後の別 PR にする。既存 UI の契約は維持する。

QR 画像・掲示物の生成、オンライン決済、KDS・プリンター連携、商品オプションの追加は
このタスクでは扱わない。

## 対象候補

- `web/apps/public-order/src/server/` の `OrderingBackend` と2つの実装
- `web/apps/public-order/src/public-order/field-contract.ts` の Field 側 wire 変換
- `web/apps/public-order/wrangler.jsonc` の feature flag と KV binding
- `src/public_order.rs`、`src/db.rs` の暫定テーブル（手順5で削除）
- `src/gateway.rs` の `resolve_credentials` / `resolve_public_credentials`（手順4で削除）
- `src/orders.rs` の `sales_channel_detail` 符号化（手順6）

## 設計

- [設計文書](design.md)
- 前タスク: [QR・キオスク対応の注文導線](../../completed/v0.4.0/qr-kiosk-order-entry/task.md)
- ADR: [ADR-0001: 公開注文アプリを Cloudflare Workers 上の TanStack Start で構築する](../../../architecture/decisions/ADR-0001-public-order-cloudflare-tanstack-start.md)
- Field 側 DD: tachyonfield `docs/tasks/plt-3972-public-order-platform.md`

## 実装フェーズ

1. **（この PR）** `OrderingBackend` port と Field 実装、flag、契約テスト
2. **（この PR で実施）** ERP から QR エントリーポイントを払い出し、テスト店舗で
   QR・キオスク双方を確認
3. flag 反転と観測。旧実装へ戻せる状態の維持。本番 Field API へのデプロイが前提
4. 店舗トークン代理呼び出しの削除
5. Cafe 側の暫定テーブルと起動時設定の削除
6. **（この PR で読み取りを切替）** `order_entry_mode` 読み取りへの切替。
   `sales_channel_detail` の書き込み停止は、古い行が読めなくなるので後続

## 検証計画

- 契約: Field の wire 形（snake_case、nanodollar、`products.items`）を既存の
  `Menu` / `Order` へ落とすこと
- 契約: flag が既定で旧実装を選び、`field` と明示したときだけ切り替わること
- 契約: エラー状態の対応（期限切れ 401、停止 404、キー衝突 409）が両実装で同じ画面に
  なること
- 実 API: テスト店舗の QR とキオスクで注文し、Field 側の `order_entry_mode` と
  `table_number` を確認すること
- 実 API: 同じ `Idempotency-Key` の再送が注文を重複させないこと
- ブラウザ: スマートフォン幅の QR 導線と iPad のキオスク導線が flag 反転前後で
  同じ画面であること

## 完了条件

- 公開注文が Field API の `/v1/public/order-*` だけで成立する。
- ブラウザが Field の session token を持たない。BFF だけが持つ。
- `FIELD_CAFE_STORE_TOKEN` による代理呼び出しが存在しない。
- Cafe 側に公開注文のセッション・冪等テーブルが残っていない。
- 注文経路が `order_entry_mode` と `order_entry_point_id` から引ける。
- 切り替え前後で公開注文画面の契約が変わらない。

## 実装結果

（フェーズ1のみ。以降は後続 PR）

- `web/apps/public-order/src/server/ordering-backend.ts` に `OrderingBackend` port を
  置き、`cafe-backend.ts`（従来）と `field-backend.ts`（Field API）の2実装を足した。
- 切り替えは Worker 変数 `FIELD_CAFE_ORDER_BACKEND`。既定と誤記はどちらも `cafe`。
- Field の session token は `PUBLIC_ORDER_SESSIONS` KV に置き、ブラウザには不透明な
  BFF セッションIDだけを `__Host-` cookie で渡す。
- Field の snake_case / nanodollar / `products.items` を既存の `Menu` / `Order` へ
  落とす変換を `public-order/field-contract.ts` に分離した。
- Rust 側の `src/public_order.rs`、`src/gateway.rs`、暫定テーブルは未変更。既定 flag が
  それらを使い続けるため、この PR では戻し先が壊れない。

## 検証結果

- Web: TypeScript、Vitest 21件、TanStack Start production build 成功。
- Rust: 未変更のため差分なし。

### 実 Field API での確認（フェーズ2、2026-08-29）

本番 `tachyon-field-api.txcloud.app` は 2026-08-25 のビルド（`5a42e70`）のままで
公開注文ルートを持たないため、PLT-3972 を含む preview
`pr1193--tachyon-field-api.txcloud.app`（build `0a569160`）に対して行った。
ローカルの公開注文 Worker を `FIELD_CAFE_ORDER_BACKEND=field` で起動して接続した。

ERP `/v1/field/order-entry-points` でテスト商品・在庫・QR とキオスクの
エントリーポイント（`table_number: "12"`）を払い出し、ブラウザで両導線を通した。

- **QR**: ページを開くとセッションが張られ、メニューが Field から出て、
  2点1,200円を「やまだ」名義で確定。注文番号 `N48BMCDV`。注文状況ページも復元できた
  ——cookie → KV → Field token の往復がリクエストを跨いで成立している。
- **キオスク**: 「店頭端末」表示で、開始操作までセッションを張らない。1点600円を確定し
  （`TCXC9SMA`）、「終了する」で初期画面へ戻り前の客の情報が消えた。

Field 側 `/v1/storekit/orders` での確認:

| 注文 | fulfillment_method | table_number | sales_channel_detail | customer_name |
| --- | --- | --- | --- | --- |
| `N48BMCDV` (QR) | `dine_in` | `12` | `null` | やまだ |
| `TCXC9SMA` (kiosk) | `dine_in` | `12` | `null` | （応答に無い） |

- `table_number` はエントリーポイントから入っており、ブラウザは送っていない。
- `fulfillment_method` は席があるので `dine_in` になった（Field 側 DD 第4節どおり）。
- `sales_channel_detail` は `null`。符号化は Field 側では既に無い。
- `customer_name` は Field には入っている。`PublicOrderResponse` が返さないだけである。

**`order_entry_mode` は確認できなかった。** 2件とも `/v1/storekit/orders` の応答に
この列が無い。これが [PLT-4000](https://linear.app/issue/PLT-4000) で、手順6の前提である。
永続化そのものは Field 側の DB-backed test が固定している。

検証後、払い出したエントリーポイントは2件とも停止し、公開トークンが 404 になることを
確認した。

## リスクと後続作業

- ~~`order_entry_mode` が応答に出ない~~ → 解消。Field 側 #1198「注文応答に注文経路を載せる」
  (`38bb25f6`) が `storekit.rs` の `OrderResponse` に `order_entry_mode` を足し、
  2026-08-29 の本番デプロイで載った。[PLT-4000](https://linear.app/issue/PLT-4000) は Done。
- `order_entry_point_id` は応答で `null` のままだった。手順6には不要だが、経路を辿りたく
  なった時点で Field 側の確認が要る。
- Field の `PublicOrderResponse` には `customer_name` がない。注文直後は BFF が入力値を
  そのまま返せるが、注文状況の再表示では呼出名が引けない。現在の画面は呼出名を表示しないため
  影響はないが、表示したくなった時点で Field 側の追加が要る。
- KV binding の namespace id は環境ごとに払い出しが必要で、`wrangler.jsonc` の値は
  placeholder である。flag を `field` にする前に governance 側の Terraform で用意する。
- ADR-0001 決定5 は「KV を session・注文状態・冪等性の正本に使わない」としている。この
  実装の KV は正本ではなく BFF ローカルの対応表だが、判断の根拠は設計文書に記録した。
- 本番 `tachyon-field-api.txcloud.app` は 2026-08-25 のビルドで止まっており、公開注文
  ルートを持たない。main のビルドは成功しているが本番への昇格記録が 2026-08-25 以降無い。
  手順3の flag 反転は、本番に PLT-3972 が載ってからでないと行えない。

### 手順6（読み取り切替、2026-08-29）

本番のテストテナント `tn_01m167tsq19ahrck76410d213n`（alias `field-cafe-test`）で QR と
キオスクの実注文を通し、`GET /v1/storekit/orders` の応答を確認した。

| 注文 | 経路 | `order_entry_mode` | `table_number` | `sales_channel_detail` |
| --- | --- | --- | --- | --- |
| `SCEEDW0M` | QR | `qr` | `7` | `null` |
| `EK6ZPQ7W` | キオスク | `kiosk` | `7` | `null` |

これを受けて `into_order_response` の読み取りを切り替えた。

- `order_entry_mode` と `table_number` の列を優先し、無ければ `sales_channel_detail` の
  符号化へ落ちる。古い行はまだ符号化でしか読めないので、**書き込みの停止は後続**にする。
- Field は来店客の自分の端末を `qr` と呼び、このアプリは同じ経路を `self` と呼んできた。
  注文キューが読んでいる値を変えないため、`from_entry_mode` で写像する。値集合は
  `self` / `staff` / `kiosk` のまま変わらない。
- desktop の注文キューは `channel === 'staff'` かどうかしか見ていないため、切替の前後で
  表示は変わらない。

検証: `cargo fmt --check`、`cargo clippy --all-targets -D warnings`、`orders::` のユニット
テスト9件、`tests/api.rs` 23件がいずれも成功。

## 配備の前提が変わった（2026-08-29）

このリポジトリはどこにもホスティングされていないことが分かった（`tachyon.yml` が無く、
Cloud App も無く、CI は `wrangler deploy --dry-run` までしかしない）。

そのため手順3〜5「flag 反転 → 戻せる状態の維持 → 店舗トークン削除 → 暫定テーブル削除」は
前提を失っている。畳むべき稼働中の旧実装が無いためで、初回の配備をそのまま目的の状態
（`FIELD_CAFE_ORDER_BACKEND=field`、店舗トークンなし）にできる。

配備の設計は
[ADR-0002](../../../architecture/decisions/ADR-0002-field-cafe-edition-deployment.md)
と リポジトリ直下の `tachyon.yml` に置いた。残る作業は次のとおり。

1. ADR-0002 の未決事項（テナント、`FIELD_CAFE_OPERATOR_ID`、ドメイン、KV namespace）を決める
2. 配備する
3. `src/gateway.rs` の `resolve_credentials` / `resolve_public_credentials`、
   `src/public_order.rs`、`src/db.rs` の暫定テーブルから**未使用コードを削除**する。
   移行ではなく整理になる
4. `sales_channel_detail` の書き込み停止（読み取りは #9 で切替済み）

## 残っていた穴を塞ぐ（2026-09-04）

Field 側の不足 5 件（#1135〜#1139）はすべて完了していたが、Cafe 側が追随していない
項目と、移行の検証で後から見つかった小さな穴が残っていた。ここでまとめて塞いだ。

### Cafe 側で塞いだもの

- **商品オプション・備考**（#1137 への追随）。公開注文 Worker は
  `GET …/current/menu/products/{id}/selections` を「＋」が押されたときに読み、
  サイズ・トッピングがある商品だけ選択シートを出す。注文本文には `variant_id` /
  `option_ids` / `note` を選ばれたときだけ載せる。desktop の注文入力（スタッフ・共有端末）
  も同じ規則で `/v1/menu/selections/{pd}` を読み、Rust API がカート明細へ写す。
  カートの鍵は「商品 + 選択肢」なので、オーツミルクのラテと普通のラテは別の行になる。
- **注文キューの差分取得**（#1139 への追随）。`GET /v1/orders?updatedAfter=` が Field の
  `updated_after` へ渡り、閉じた注文も含めて返す（呼び出し側が落とすため）。desktop は
  初回だけ全件を読み、以後は 5 秒ごとに差分を id で併合する。カーソルは応答の
  `updatedAt` の最大値で、Field の境界が秒精度で包含なので同じ行の再受信は無害。
- **「注文導線に未反映」の判定**（#1136 への追随）。名前照合をやめ、Field が書き戻す
  `storefrontProductId` の有無で判定する。公開中で id が無い行は投影前に保存されたもので、
  もう一度保存すれば反映される旨をバッジの説明に書いた。
- **メニュー管理の選択肢エディタ**。`optionGroups` を `/v1/order/products` へ送る。
  読み戻しは storefront の selections 経由（`GET /v1/menu/items/{id}/selections`）。
  選択肢を触っていない保存では `optionGroups` を送らず、Field 側の内容を据え置く。

### Field 側に起票したもの

- [tachyonfield#1303](https://github.com/quantum-box/tachyonfield/issues/1303)
  公開注文の応答に `customer_name` が無い。注文状況の再表示で呼出名が引けない。
- [tachyonfield#1304](https://github.com/quantum-box/tachyonfield/issues/1304)
  storekit の注文応答に `order_entry_point_id` が無い。どの QR から来たか辿れない。
- [tachyonfield#1305](https://github.com/quantum-box/tachyonfield/issues/1305)
  ERP 商品の `optionGroups` を ERP 側の id 付きで読み戻せない。保存のたびに全置換になる。

### 検証

- Rust: `cargo fmt --check`、`cargo clippy --all-targets -D warnings`、ユニット 51 件、
  `tests/field_gateway.rs` 13 件（選択肢の往復、差分取得のクエリ、storefront id による判定を追加）。
- Worker: Vitest 32 件、`tsc --noEmit`、production build。
- desktop: Vitest 64 件（選択シート、差分併合、選択肢エディタを追加）、`tsc -b`、production build。
- 実 Field API での通し確認は未実施。配備後にテスト店舗で行う。

## cafe backend を畳む（2026-09-05）

KV の binding が本番で通り（tachyon-apps PLT-4202）、「Field Cafe 検証」テナントの QR で
注文確定・注文状況の再表示まで通ったのを受けて、戻し先として残していたものを外した。

- Worker の `cafe-backend.ts`、切替変数 `FIELD_CAFE_ORDER_BACKEND`、`parseOrderBackend`、
  Cafe API の cookie を転送するための `sanitizeSessionSetCookie` を削除。`orderingBackend()`
  は常に Field 実装を返す。Cafe API 側の `/v1/public/order-*` は先に消えていたので、
  `cafe` を選んでも動かない状態だった。
- `tachyon.yml` / `wrangler.jsonc` / `.dev.vars.example` / README から切替変数と店舗
  トークンの記述を外した。`FIELD_CAFE_API_BASE_URL` は事前受付（`/r/*`）が使うので残る。
- `sales_channel_detail` の書き込みは**経路名だけ**にし、テーブル番号は Field の
  `table_number` 列（tachyonfield#1138）へ送るようにした。完全に止められないのは、
  storekit の checkout がスタッフの bearer に `order_entry_mode` を付けられない
  （`order_entry: None` 固定）ため。読み取りは列を優先し、経路は detail、テーブル番号は
  2026-09-05 より前の `staff/table:12` 形式からも読める。Field 側で staff の entry mode を
  受けられるようになったら detail の書き込みも止める。これは
  [tachyonfield#1321](https://github.com/quantum-box/tachyonfield/issues/1321)
  として起票した。

検証: `cargo fmt --check`、`cargo clippy --all-targets -D warnings`、`cargo test`、
Worker の `npm run cf-typegen` / `test` / `typecheck` / `build`。

## スタッフ端末の注文が本番で通らない（2026-09-06）

配備後の本番確認で、管理コンソール（`fieldcafe-console.txcloud.app`）の注文系画面が
メニューを読めないことが分かった。画面には Field からの応答がそのまま出る。

```
PermissionDenied: Route is unavailable until its authorization policy is configured
```

原因は Field 側にある。`apps/api/src/route_authorization.rs` で `/v1/storekit/` 配下は
`reviewed_storekit_action` に載った path だけが `Policy(action)` になり、残りは catch-all で
`Quarantined` に落ちる。その一覧に商品カタログとカートが無いため、次の4つが誰からも
呼べない。PLT-3424「Enforce fail-closed route authorization」(tachyonfield#1037,
2026-08-14) で入った分類漏れである。

| method | path | このアプリでの用途 |
| --- | --- | --- |
| GET | `/v1/storekit/products` | `GET /v1/menu`（注文画面のメニュー） |
| GET | `/v1/storekit/categories` | 同上 |
| GET | `/v1/storekit/products/{id}/selections` | 選択肢シート |
| POST | `/v1/storekit/carts`、`/v1/storekit/checkout_sessions` | スタッフ代理入力の注文確定 |

動いている画面との差もこれで説明がつく。メニュー管理は ERP の `/v1/order/products`、
注文状況は `storekit/orders`、顧客管理は `storekit/customers` で、いずれも action がある。
公開注文（QR・キオスク）は `/v1/public/storefront/…` の public cohort なので影響しない。

**アプリ側では回避しない。** public cohort に同じ内容の読み取りはあるが、そちらの
checkout は `POST /v1/public/order-sessions` が前提で、注文エントリーポイントの公開
トークンを持たないスタッフ端末は通せない。無理に寄せるとスタッフの注文がゲストの注文と
区別できなくなり、`order_entry_mode` の意味が消える。

- [tachyonfield#1320](https://github.com/quantum-box/tachyonfield/issues/1320)
  storekit の商品・カテゴリ・カート・チェックアウトが fail-closed 隔離のままで、
  スタッフ端末から注文できない。
- [tachyonfield#1321](https://github.com/quantum-box/tachyonfield/issues/1321)
  storekit の checkout がスタッフ経路の `order_entry_mode` を受け取れず、注文の
  出所を列で区別できない。#1320 が解けた後に残る穴で、`sales_channel_detail` への
  書き込みを止められない理由でもある。
