# 設計: ドッグラン受付の公開（事前受付）

## 全体の流れ

```text
お客さまのスマートフォン                 Worker (/r/{tenant})         スタッフ API                 Field
────────────────────────                ────────────────────        ──────────────────          ──────
GET /r/tn_…  ───────────────────────▶  bootstrapReception ──────▶ GET /v1/public/reception/{t} ─▶ GET /v1/public/storefront/{t}/profile
                                                                    (屋号・コース・確認事項)
4段階を入力 → submitPreReception ────▶ POST …/pre-receptions ───▶ validate → pre_receptions に保存
◀── 受付コード 482913 ──────────────────────────────────────────  (Field にも receptions にも書かない)

店頭端末（サインイン済み）
「事前受付コードを入力する」→ GET /v1/pre-receptions/482913 ─▶ 内容の確認
「この内容で受付する」     → POST /v1/pre-receptions/482913/confirm
                              ├ status pending → confirmed（先に自分のものにする）
                              ├ receptions::validate（同じ検証）
                              ├ resolve_customer（名寄せ・登録）──────────────────────▶ /v1/storekit/customers
                              ├ persist_with_retry（dogs / receptions / 採番）
                              └ 失敗したら pending に戻す
◀── 受付票（POST /v1/receptions と同じ応答）
```

## スタッフ API

### `pre_receptions` テーブル

| 列 | 意味 |
| --- | --- |
| `tenant_id`, `code` | 店舗ごとに一意。`UNIQUE (tenant_id, code)` |
| `status` | `pending` / `confirmed` |
| `owner_*`, `dogs`(JSON), `confirmed_rules`(JSON) | 入力されたまま |
| `dog_count`, `total_amount` | 預かった時点の料金表で計算した値 |
| `expires_at` | 作成から48時間 |
| `confirmed_at`, `reception_id` | 受付にした時刻と、できた `receptions.id` |

失効した `pending` 行は、次の事前受付が入ったときに7日を過ぎたものから消す。
`confirmed` 行は履歴として残す。

### 公開経路の門番（`PublicReceptionGuard`）

- URL のテナント ID は `auth::is_tenant_id` の形でなければ Field に聞かずに 404。
- 実在確認と屋号は `GET /v1/public/storefront/{tenant_id}/profile`。5分キャッシュ。
- 書き込みは店舗あたり毎分30件。超えたら 429。プロセス内のカウンタなので、
  Lambda のインスタンスごとに独立した「被害の上限」でしかない。

### 受付コード

`uuid::Uuid::new_v4()` の先頭4バイトから 6桁の数字を作る。衝突したら最大5回引き直す。
店頭端末からしか引けず、間違えても「見つからない」としか答えない。

### 確認の競合

2台の端末が同じコードを同時に入れても受付は1件。先に `UPDATE … WHERE status = 'pending'`
で自分のものにし、`rows_affected == 0` なら 409。名寄せや保存に失敗したら `pending` に
戻し、Field が復旧したあとに同じコードで受付できる。

## Worker

- `src/reception/contract.ts` — API の応答の正規化。屋号・コース・確認事項・上下限は
  すべてここを通る。
- `src/reception/form.ts` — 入力状態と検証。文言は API の `validate` と店頭端末の
  `receptionForm.ts` と対。
- `src/reception/storage.ts` — 受け取ったコードを `localStorage` に店舗ごとに残す。
  タブを閉じても同じ URL で表示できる。失効したら消す。
- `src/server/reception.functions.ts` — `bootstrapReception` と `submitPreReception`。
  Worker から `FIELD_CAFE_API_BASE_URL` の `/v1/public/*` を呼ぶ。404/410 は not-found、
  それ以外は API の日本語メッセージをそのまま画面へ。
- `src/routes/r/$tenantId.tsx` — loader でフォームを引き、`ReceptionFlow` を描く。

## 店頭端末（Tauri）

- `Reception.tsx` — コース選択の下に「事前受付コードを入力する」。押すと段階式の
  カードの代わりにコード入力カードを描く。内容を引いたら受付票の側にも写す。
  「受付する」で `confirmPreReception`。応答は `createReception` と同じなので
  受付票の描画はそのまま。「やめる」で受付票を空に戻す。
- `CustomerAdmin.tsx` — 「事前受付」タブ。お客さま用 URL（`VITE_FIELD_CAFE_PUBLIC_APP_URL`
  + `/r/{店舗ID}`）のコピー、待ち一覧、受付ボタン。ダッシュボードに待ち件数。
