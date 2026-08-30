# ADR-0002: Field Cafe Edition を Tachyon Cloud Apps に載せる

## Status

Proposed (2026-08-29)

## Context

このリポジトリは今日までどこにもホスティングされていない。`tachyon.yml` が無く、
Cloud App も存在せず、CI (`ci.yml`) が回すのは build / test / `wrangler deploy --dry-run`
だけである。`wrangler.jsonc` の `FIELD_CAFE_API_BASE_URL` が予約済みドメイン
`https://field-cafe-api.invalid` のままなのも、配備先が未定だったためである。

これは PLT-3994（公開注文の Field API 移行）の進め方に直接効く。あの移行は
「flag を反転し、短期間だけ旧実装へ戻せる状態を維持する」という段取りだが、
**反転する対象の配備が存在しない**。戻り道を作る必要があるのは、壊せる稼働系が
あるときだけである。

配備すべきものは2つある。

- **スタッフ向け API**（`src/`、axum）— 受付・顧客・ダッシュボード・メニュー管理・
  注文キュー。desktop (Tauri) の接続先。愛犬と来場受付を持つ MySQL が要る。
- **公開注文アプリ**（`web/apps/public-order`、TanStack Start）— QR とキオスク。
  ADR-0001 で決めた Cloudflare Workers 上の BFF。

## Decision

1. 両方を **Tachyon Cloud Apps** として `tachyon.yml` で宣言する。ADR-0001 決定4 は
   custom domain・binding・WAF を governance の Terraform で管理するとしているが、
   アプリ本体・ビルド・環境変数・DB はこのマニフェストが持つ。境界は「アプリが自分で
   決められるものはここ、ネットワークと権限は Terraform」とする。

2. スタッフ API は **`framework: rust_server` / `deploymentTarget: lambda`**。
   `rust_server` は `cargo build --release` した素の HTTP サーバを Lambda Web Adapter の
   後ろで動かす。`src/main.rs` は `TcpListener` に bind する普通の axum なので、
   Lambda 用のコード（`lambda_http` の導入や runtime 分岐）を入れずに済む。
   `cargo_lambda` を選ぶとそれが必要になるため採らない。

3. データベースは **`provisionedDatabase: { provider: tidb, engine: mysql }`** で
   宣言し、接続URLを `FIELD_CAFE_DATABASE_URL` に受ける。`src/config.rs` が既に
   その名前を読む。スキーマは起動時に `db::migrate` が `CREATE TABLE IF NOT EXISTS`
   で作るので、別途マイグレーション経路を持ち込まない。

4. 公開注文アプリは **初回の配備から `FIELD_CAFE_ORDER_BACKEND=field`** にする。
   既定値の `cafe` は選ばない。

5. したがって **`FIELD_CAFE_STORE_TOKEN` と `FIELD_CAFE_ORDER_ENTRY_POINTS` を
   本番に置かない**。公開注文の正本は Field API 側にあり、この配備が初回なので、
   代理呼び出し用の強い bearer も暫定のエントリーポイント設定も、一度も存在させずに
   済ませられる。

6. `PUBLIC_ORDER_SESSIONS` の KV namespace は**このマニフェストの外**で払い出す。
   CloudApps schema が持つ binding は `d1Databases` と `r2Buckets` だけで、KV は無い。
   namespace を作り、その id を `web/apps/public-order/wrangler.jsonc` に入れる。

## Consequences

- **PLT-3994 の手順3〜5が消える。** 「flag 反転 → 戻せる状態の維持 → 店舗トークン削除
  → 暫定テーブル削除」は、稼働している旧実装を安全に畳むための段取りだった。旧実装が
  一度も動かないなら、畳む対象が無い。残るのは `src/gateway.rs` と `src/public_order.rs`
  と `src/db.rs` から**未使用のコードを消す**作業であり、移行ではなく整理になる。
- 逆に、初回配備が失敗したときに戻る先は無い。旧実装へのフォールバックではなく、
  配備をやり直すことになる。公開注文が止まっても店は回る（スタッフ入力が残る）ため、
  この非対称は受け入れる。
- KV namespace の払い出しがマニフェスト外の手作業として残る。id 自体は秘密ではないので
  `wrangler.jsonc` に置けるが、環境ごとに値が変わるものを committed なファイルに置く
  据わりの悪さは残る。D1 に寄せれば宣言できるが、セッションの対応表1行のために
  SQL とマイグレーションを持ち込むのは釣り合わない。
- desktop (Tauri) は配布物であって配備物ではない。この ADR の対象外。

## Alternatives Considered

### スタッフ API を `cargo_lambda` にする

tachyonfield の API がこれを使っている。ネイティブの Lambda ランタイムで
コールドスタートは速いが、`lambda_http` を依存に入れて `main` を分岐させる必要がある。
このアプリにその改修を入れる理由が、いまのところ速度以外に無い。

### 公開注文アプリを `cafe` backend で配備し、あとで反転する

PLT-3994 の手順どおりではあるが、そのために `FIELD_CAFE_STORE_TOKEN` を本番の
secret store に置くことになる。公開注文に必要な操作が Field 側で資格情報なしに
到達できるようになった以上、一度も置かずに済むものを置く判断にはならない。

### BFF のセッションを暗号化 cookie に載せる

KV namespace の払い出しが要らなくなる。ブラウザは暗号文しか持たないので
「トークンを見せない」は満たす。ただし PLT-3994 で KV を選んだ判断（サーバ側保持、
鍵ローテーション不要）を、マニフェストで宣言できないという運用都合だけで覆すことに
なるため採らない。払い出しは一度きりの作業である。

## 未決事項

このマニフェストは次を `TODO(PLT-3994)` として残しており、決まるまで配備できない。

| 項目 | 内容 |
| --- | --- |
| `metadata.tenantId` | どのテナントがこの2つの Cloud App を持つか。暫定で tachyonfield と同じ `tn_01ks18jhh1xvggktfzjx5jqsen` を置いている |
| `FIELD_CAFE_OPERATOR_ID` | この店舗が Field 上でどのテナントとして振る舞うか。secret 参照として宣言済みだが、値の払い出しが要る |
| ドメイン | `field-cafe-order.txcloud.app` / `field-cafe-api.txcloud.app` を仮置きしている。custom domain は Terraform 側 |
| KV namespace | 払い出しと `wrangler.jsonc` への id 反映 |
