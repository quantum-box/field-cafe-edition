# ドッグラン受付の公開（スマートフォンからの事前受付）

## 概要

店頭の共有端末（Tauri）にしかなかったドッグランのセルフ受付を、お客さま自身の
スマートフォンから始められるようにする。スマートフォンでは4段階の入力の末に
6桁の**受付コード**を受け取り、店頭端末でそのコードを入力した瞬間に、Field の
顧客台帳への登録と受付番号の発行が起きる（ADR-0004）。

## 背景

- 受付は `POST /v1/receptions` の1往復で Field の台帳へ書くため、サインイン済みの
  店頭端末からしか呼べない（ADR-0003）。匿名の要求から台帳へ書く経路は作らない。
- Field 自身の公開会員登録が「店頭で確認するまでの事前登録」なので、同じ形にした。

## スコープ

1. スタッフ API に匿名の事前受付経路（`GET /v1/public/reception/{tenant_id}`、
   `POST /v1/public/reception/{tenant_id}/pre-receptions`）と、店頭側の
   `GET /v1/pre-receptions`、`GET /v1/pre-receptions/{code}`、
   `POST /v1/pre-receptions/{code}/confirm` を足す
2. `pre_receptions` テーブル（店舗ごとの6桁コード、48時間で失効）
3. Field の公開プロフィールで URL の店舗の実在確認と屋号の取得
4. 店舗単位の書き込み予算（毎分30件）
5. 公開 Worker に `/r/{tenant_id}` の事前受付画面（4段階、受付コードの表示、
   コードの端末内保持）
6. 店頭端末（Tauri）の「ドッグラン受付」に受付コードの入口
7. 「顧客管理」に「事前受付」タブ（待ち一覧、受付、お客さま用 URL）と、
   ダッシュボードの待ち件数
8. `FIELD_CAFE_API_BASE_URL` を本物の宛先へ

QR 画像の生成、事前受付の取り消し、店舗ごとのコース・確認事項の出し分けは
扱わない。

## 対象

- `src/pre_receptions.rs`（新規）、`src/lib.rs`、`src/db.rs`、`src/field.rs`、
  `src/gateway.rs`、`src/dashboard.rs`、`src/receptions.rs`、`src/auth.rs`
- `tests/api.rs`
- `web/apps/public-order/src/reception/`（新規）、`src/server/reception.functions.ts`、
  `src/routes/r/$tenantId.tsx`、`src/styles.css`、`src/router.tsx`、`src/routes/index.tsx`、
  `wrangler.jsonc`
- `desktop/src/Reception.tsx`、`desktop/src/CustomerAdmin.tsx`、`desktop/src/api.ts`、
  `desktop/src/styles.css`、`desktop/src/test/mockApi.ts`
- `tachyon.yml`、`docs/`

## 設計

- [設計文書](design.md)
- ADR: [ADR-0004](../../../architecture/decisions/ADR-0004-public-dogrun-pre-reception.md)
- Linear issue: 未作成

## 実装フェーズ

1. スタッフ API の事前受付経路と `pre_receptions`
2. Worker の `/r/{tenant_id}` 画面
3. 店頭端末の受付コード入口と、顧客管理の事前受付タブ
4. 配備先の宛先とドキュメント

## 検証結果

- Rust: `cargo fmt --check`、`cargo clippy --all-targets -D warnings`、
  85テスト（単体47・`tests/api.rs` 38）を実 MySQL と Field の代役に対して通過
  - 匿名で読める・書ける経路は `/v1/public/*` だけで、事前受付は Field の台帳にも
    `receptions` にも書かないこと
  - コードの確認で Field に1件だけ登録され、受付番号が採番されること
  - 同じコードは一度しか使えず、他店舗からは見えず、期限切れは 410 になること
  - Field の台帳が落ちていれば受付にならず、コードは使えるまま残ること
- Worker: vitest 30テスト、`vite build && tsc --noEmit`、`routeTree.gen.ts` と
  `worker-configuration.d.ts` の再生成
- desktop: `tsc -b --noEmit`、vitest（受付コードでの受付、見つからないコードの案内、
  事前受付タブからの受付）

## 完了条件

- お客さまがスマートフォンで `/r/{店舗ID}` を開き、4段階を入力して受付コードを受け取れる
- 店頭端末でそのコードを入力すると、内容を確かめたうえで受付番号が発行される
- スタッフが顧客管理から待っている事前受付を受付にできる
- 匿名の要求が Field の顧客台帳に触れる経路が無い

## リリース

- ベースバージョン: `0.4.0`（`origin/main`）
- PRバージョン: `0.5.0`
- 変更種別: minor

## リスクと後続作業

- お客さま用 URL は文字列で表示するだけで、QR 画像はまだ作れない。
- 事前受付の取り消しは、失効（48時間）を待つしかない。
- 店舗ごとに受付の定義が変わったときの出し分けは、店頭端末と同じく未対応。
