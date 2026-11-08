# 設計: ドッグラン飲食割引券の注文自動値引き

## 調査結果
- 店頭注文は `POST /v1/orders`（`src/orders.rs::place_order`）。スタッフ経路だけが `confirmed_reception_id` で受付（`receptions`）を指定でき、その受付の Field 顧客を注文に付ける。**受付と注文の結び付けはこの既存の入口を使う。**
- モバイルオーダー（`web/apps/public-order`、`order-bff`）は受付を本人確認できない。受付番号を入力させると他人の券を使えるため、対象外とする。
- TACHYON Field の storekit チェックアウト（`POST /v1/storekit/checkout`）は `coupon_code` を受け付ける（`apps/api/src/handler/storekit/orders.rs`）。クーポンは定額（FIXED）/ 定率、`usage_limit`、`minimum_order_amount`、`use_per_user` を持ち、値引きは `calculate_discount(subtotal).clamp(0, subtotal)` で注文額を超えない。注文には `discount_nanodollar` が残る。
- マイナス金額の明細や任意の割引行を載せる API はない。**クーポンを使う。**

## 方針
1. **Field 側の準備（運用作業、1回だけ）**: テナントに定額650円のクーポン（例: `DOGRUN-MEAL`）を作る。`usage_limit` なし、`use_per_user` なし（匿名注文もあるため）。コードは Cafe API の設定値 `FIELD_MEAL_VOUCHER_COUPON_CODE` に置く。未設定なら機能は無効（従来どおり）。
   - Field のクーポンは「券ごと」ではなく「共通コード」。二重利用の防止は Cafe の受付記録側で行う。共通コードは店頭スタッフ経路でしか送らず、公開アプリには出さない。
2. **使用記録（Cafe MySQL）**: `receptions` に `meal_voucher_order_id VARCHAR NULL`、`meal_voucher_used_at DATETIME NULL` を追加。
3. **注文時（`place_order`）**: `confirmed_reception_id` があり、リクエストの `apply_meal_voucher`（既定 true）が真のとき
   - `UPDATE receptions SET meal_voucher_order_id = 'pending:<uuid>', meal_voucher_used_at = NOW() WHERE tenant_id=? AND id=? AND meal_voucher_order_id IS NULL` で先に確保（行数0なら使用済み → 値引きなしで注文、応答に `mealVoucher: { status: "used" }`）。
   - 確保できたら `coupon_code` 付きでチェックアウト。成功したら `meal_voucher_order_id` を Field の注文 ID に更新。失敗したら確保を解除（NULL に戻す）。
   - 受付日の当日限りとする（`business_date` が JST の今日）。翌日以降は適用しない。
4. **応答**: Field の `discount_nanodollar` を `Order` に読み、`discountAmount`（円）を注文応答に足す。
5. **店頭端末（`desktop/src`）**: 受付選択時に割引券の状態（未使用 / 使用済み）を表示し、確認画面で「飲食割引券 −650円（注文額まで）」と値引き後合計を出す。外すチェックボックスを付ける。受付一覧 API に `mealVoucherUsed` を足す。

## plt-6145 との整合
plt-6145 の design.md は「料金・会員優待・飲食利用券の条件」と「売上の正本」を未確定としている。本変更は
- 券の額（650円）は `pricing.rs` に既に置かれた値を使うだけで、新たな条件を決めない。
- 値引きは Field の注文正本にクーポンとして残るため、どの正本を選んでも照合できる（受付の金額控えと注文の値引き額の両方に記録が残る）。
- ただし「券の売上をドッグラン側・カフェ側のどちらに立てるか」は決めない。決定記録が出たら会計の扱いだけを合わせる。

矛盾はない。ただしユーザーの選択（自動値引き）は「飲食利用券の条件」の一部を事実上決めるため、plt-6145 の決定記録に「当日・1回・店頭スタッフ注文のみ・注文額まで」を追記する。

## 未確認
- Field の本番テナントにクーポンを作る権限と手順（管理画面 or API）。
- 定額クーポンの `discount_value` の単位（円か nanodollar か）を作成時に確認する。

## 結果があいまいなとき
- Field が明確に断った（4xx）ときだけ確保を戻す。タイムアウト・5xx は注文が成立した可能性があるため確保を残す（その受付は「使用済み」と表示される）。
- Field で注文が成立した後に記録の更新が失敗しても、注文は成功として返す。確保（`pending:`）が残るので再利用はされない。
