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

1. 両方を **Tachyon Cloud Apps** として `tachyon.yml` で宣言する。

   ADR-0001 決定4 は custom domain・binding・WAF を governance の Terraform で管理する
   としているが、**これは現状と一致しない**。`quantum-box/governance` が持つのは
   `terraform/github` だけで、Cloudflare のリソースは1つも無い。実際には Tachyon が
   持っている——custom domain は `tachyon compute domains`、KV は
   `POST /v1/apps/{app_id}/kv` である。この ADR はその現実に合わせ、アプリも
   ネットワークも Tachyon 側で完結させる。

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

   ただし**プラットフォーム自体は KV に対応している**
   （`packages/compute/domain/src/kv_namespace.rs`、`kv_handler.rs`）。
   `POST /v1/apps/{app_id}/kv` に `{name, binding_name}` を渡すと払い出され、
   `GET` で一覧、`DELETE /v1/apps/{app_id}/kv/{kv_id}` で削除できる。配備後に
   binding 名 `PUBLIC_ORDER_SESSIONS` で作る。

7. テナントは **`tn_01ks18jhh1xvggktfzjx5jqsen`（tachyonfield 系と同じ）に相乗りする。**
   別テナントを立てると、同じ人が Field と Cafe の両方を見るのに2つの所属が要る。

8. ドメインは **`fieldcafe.txcloud.app`（公開注文）** と
   **`fieldcafe-api.txcloud.app`（スタッフ API）**。tachyonfield が
   `tachyonfield.txcloud.app` / `tachyon-field-api.txcloud.app` を使っているのと同じ形。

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

| 項目 | 状態 |
| --- | --- |
| ~~`metadata.tenantId`~~ | 決定。`tn_01ks18jhh1xvggktfzjx5jqsen` に相乗り |
| ~~ドメイン~~ | 決定。`fieldcafe.txcloud.app` / `fieldcafe-api.txcloud.app` |
| ~~KV namespace~~ | 手段が判明。`POST /v1/apps/{app_id}/kv`。実行は配備後 |
| `FIELD_CAFE_COGNITO_*` | desktop のサインインに要る。別タスクで進行中 |

配備の順序は「Cloud App を作る → KV を払い出す → `wrangler.jsonc` に id を入れる →
custom domain を付ける」になる。Cloud App が存在しないと後ろの3つはどれも実行できない。

## 追記（2026-09-04）: 初回配備で分かったこと

- **`*.txcloud.app` はカスタムドメインとして付けられない**（`txcloud.app domains are
  reserved`）。本番 URL は Cloud App 名から `https://<name>.txcloud.app` で決まる。
  決定8 のドメインを保つため、Cloud App 名を `fieldcafe-api` / `fieldcafe` にした。
- **`rust_server` のランナーは build command の `--bin` 名を
  `<target>/aarch64-unknown-linux-gnu/release/` から拾う。** パッケージ名ではなく
  バイナリ名（`field-cafe-api`）を指す。ランナーは x86_64 で aarch64 のクロスリンカを
  持たないので、`cargo build --target aarch64-unknown-linux-gnu` は `ring` の C コードで
  止まる。tachyonfield と同じくビルダーイメージの `cargo lambda build --arm64`（内部で
  zig）を使う。成果物は `<target>/lambda/<bin>/bootstrap` に置かれるので、build command の
  末尾でランナーが探す `<target>/aarch64-unknown-linux-gnu/release/<bin>` へ写す。
- **install/build は `rootDirectory` で実行される。** Worker の lockfile は npm workspace
  の根（`web/`）にあるので `npm --prefix ../.. ci` にした。`vite build` が
  `.wrangler/deploy/config.json` を書き、ランナーの `wrangler deploy` はそれ経由で
  `dist/server/wrangler.json` を読む。
- **Lambda の配備は `readinessProof.path`（未設定なら `/`）を叩いて 2xx を待つ。** この API
  は `/` を持たず 404 になり `Lambda candidate serving smoke failed` で配備が失敗した。
  manifest に `readinessProof: { path: /healthz }` を入れた（`/health` の別名も残してある。
  Cloud Run 系の `DEFAULT_HEALTH_CHECK_PATH` がそちらを見る）。
- **GitHub 接続の許可リポジトリ**にこのリポジトリを足す必要があった
  （`tachyon iac connections set-allowed-repositories`）。
- KV namespace は `POST /v1/apps/{app_id}/kv` で払い出せる
  （`kv_01m1nfze2npx14edan0mmek39w`、binding `PUBLIC_ORDER_SESSIONS`）。ただし API が
  返すのは Tachyon 側の id で、`wrangler.jsonc` に要る **Cloudflare 側の namespace id は
  返さない**うえ、配備先のアカウント（Quantum Box）にその namespace は見当たらなかった。
  そこで決定6 の「配備後に手で id を入れる」はやめ、`web/apps/public-order/scripts/bind-kv.mjs`
  が `vite build` の直後に、配備と同じ `CLOUDFLARE_API_TOKEN` で namespace を**タイトルで引き
  （無ければ一度だけ作り）**、`wrangler deploy` が読む `dist/server/wrangler.json` に id を
  書く。committed なファイルに環境ごとの id を置く据わりの悪さも、これで消えた。
- ただし初回の配備では、配備用の `CLOUDFLARE_API_TOKEN` に KV の読み取り権限が無く
  （`wrangler kv namespace list` が `Authentication error [code: 10000]`）、id を引けなかった。
  `bind-kv.mjs` はその場合、警告を出して binding を外した config で配備を通す。Worker は
  事前受付（`/r/*`）を配信し、注文画面は「注文サービスが準備中です」を返す。**公開注文を
  動かすには、プラットフォーム側で配備トークンに KV の read/write を付けるか、配備先
  アカウントの namespace id を渡す手段が要る**（tachyon-apps への依頼事項）。

## 追記（2026-09-05）: KV の払い出しがプラットフォーム側で本物になる

tachyon-apps 側の調査で、上の「namespace が配備先アカウントに見当たらない」の理由が
分かった。`POST /v1/apps/{app_id}/kv` の実装（`KvProvider`）が本番でもモックのままで、
Cloudflare にはどこにも namespace を作っていなかった。`kv_01m1nfze2npx14edan0mmek39w`
は Tachyon 側の記録だけで、実体は無い。

tachyon-apps の対応（taskdoc `cloud-app-kv-cloudflare-provider`）:

- 配備用トークン（`cloudflare_account_token.pages`）に `Workers KV Storage Read/Write`
  を足す。これで `bind-kv.mjs` の `wrangler kv namespace list` / `create` がそのまま通り、
  タイトル `field-cafe-public-order-sessions` の namespace が配備先アカウントに作られて
  binding に入る。**この配備には、トークン反映後の再ビルドが要る**
  （`tachyon compute builds trigger`）。
- `KvProvider` を Cloudflare 実装に置き換え、配備と同じ資格情報で namespace を作る。
  `GET/POST /v1/apps/{app_id}/kv` の応答に Cloudflare 側の id
  `provider_namespace_id` が入る。tachyon-api の本番デプロイ後に使えるようになる。

同日、トークン反映後に本番を 2 回再ビルドした。1 回目（`bld_01m1qraahzxbdqgchd49z2pmy3`）
は `wrangler kv namespace create` 自体は通って `field-cafe-public-order-sessions`
（`f272bfa838714398af08f3e7c545f89b`）が作られたが、wrangler 4.100 の `create` は JSON の
後ろに設定例の説明文を続けて出すため、`bind-kv.mjs` が JSON として読めず binding 無しで
配備された。2 回目（`bld_01m1qrgwqn1dr79jv1cjsjd0pq`）は `list`（純粋な JSON）で id を引き、
`env.PUBLIC_ORDER_SESSIONS (KV Namespace)` 付きで配備された。`bind-kv.mjs` は出力の最初の
JSON 値だけを読み、`create` の後は `list` を引き直すように直した。配備後、Field の
「Field Cafe 検証」テナントの QR エントリーポイントで `https://fieldcafe.txcloud.app/o/<token>`
を開き、メニューが表示される（KV のセッション経由で Field API を呼べている）ことを確認した。

このリポジトリ側の扱い:

- namespace の正本は**タイトル**（`bind-kv.mjs` の `TITLES`）。トークン反映前にビルドが
  走っても、従来どおり binding を外して配備を通す（ログに `bind-kv: WARNING` が出る）。
- プラットフォーム API で払い出すのは必須ではなくなった。Tachyon 側にも記録を残したい
  場合は、本番デプロイ後に `POST /v1/apps/{app_id}/kv` を `name:
  field-cafe-public-order-sessions` / `binding_name: PUBLIC_ORDER_SESSIONS` で呼ぶ。
  Cloudflare はアカウント内でタイトルの重複を許さないので、`bind-kv.mjs` が先に作って
  いれば API 側が失敗する。その場合は API 経由の記録を諦めてよい。
- 配備時に binding 名で `kv_namespaces[].id` をランナーが注入する仕組み（D1 相当）は
  まだ無い。入ったら `bind-kv.mjs` は不要になる。
- 同日、決定4 の切替変数 `FIELD_CAFE_ORDER_BACKEND` と `cafe` backend を撤去した。
  公開注文は Field 直呼びだけになり、`tachyon.yml` の envVars からも外した。

## 追記（2026-09-06）: wrangler 設定と KV binding をプラットフォームへ移した

前節が「入ったら `bind-kv.mjs` は不要になる」と書いた仕組みが入った。
tachyon-apps PLT-4203 で、control plane が manifest から wrangler 設定を生成し、
builder が app directory へ書くようになった。あわせて manifest に
`kvNamespaces` を宣言できるようになり、namespace の id は配備時に注入される。

このリポジトリからは次を削除した。

- `web/apps/public-order/wrangler.jsonc`
- `web/apps/public-order/scripts/bind-kv.mjs` とそのテスト
- `package.json` の build から `node scripts/bind-kv.mjs`

`tachyon.yml` の `fieldcafe` は `worker.generateConfig: true` と
`kvNamespaces` を宣言する。`main` / `compatibilityDate` /
`compatibilityFlags` / `observability` は wrangler.jsonc から manifest へ移した。
`vars` は移していない。manifest の `envVars` が `wrangler deploy --var` として
届く経路が既にあり、二重に持つ必要が無いためである。

### 既存 namespace を失わないための前提

素朴に宣言すると壊れる。`f272bfa838714398af08f3e7c545f89b` は
`bind-kv.mjs` が配備用トークンで直接作ったもので、プラットフォームには記録が無い
（`GET /v1/apps/{app_id}/kv` は `{"namespaces":[]}` を返していた）。
一方 `provision_kv_bindings` は記録がある場合しか再利用せず、それ以外は必ず
`create_namespace` を呼んでいた。つまり、

- 同じタイトルを宣言 → Cloudflare が重複を拒否してビルド失敗
- 別のタイトルを宣言 → 空の namespace に結び付き、稼働中の
  `__Host-` cookie セッションが全て失われる

そのため tachyon-apps 側に、作成の前にタイトルで引き当てて adopt する経路を
先に入れた（PLT-4203）。この manifest の `title` は既存 namespace と同じ
`field-cafe-public-order-sessions` を指しており、id はそのまま引き継がれる。

**この PR は、その adopt 対応が本番へ反映された後でなければ merge できない。**
順序を逆にすると上のどちらかを踏む。

### 手元と CI には、マニフェストから起こした設定を渡す

wrangler 設定を repo から外すと、配備は通るが**手元が止まる**。
`@cloudflare/vite-plugin` は設定を見つけられないと Cloudflare 環境を用意せず、
`cloudflare:workers` の import が解決できずに `vite build` が落ちる。
`wrangler types` と `wrangler deploy --dry-run` も設定を要求する。配備の
ビルドだけが通るのは、builder が install / build の前に生成した設定を
app directory へ置いているからである。

`web/apps/public-order/scripts/wrangler-config.mjs` が `tachyon.yml` の
`fieldcafe` から `wrangler.jsonc` を起こす。`dev` / `build` / `typecheck` /
`cf-typegen` の頭で走り、生成物は `.gitignore` にある。値の出所はマニフェスト
だけなので、`bind-kv.mjs` を消した理由——2箇所が食い違う——は戻らない。

書くのは、設定がまだ無いときか、前回この script が書いたもの（先頭行の marker
で見分ける）を置き換えるときだけである。builder が置いた設定には本物の KV
namespace id が入っており、上書きすると注文画面が空の namespace を見て 503 を
返す。配備のビルドでは skip され、その旨がビルドログに残る。

KV の id は生成しない。手元で使う3つのコマンドはいずれも Cloudflare へ
問い合わせないので、`0` を32個並べたもので足りる。型は binding 名から生まれる。
