# ADR-0003: スタッフ API をマルチテナントにし、認証を TACHYON へ委譲する

## Status

Proposed (2026-08-29)

## Context

公開注文アプリは既にマルチテナントである。`field` backend の Worker は
`x-operator-id` を送らない。QR の公開トークンから Field がエントリーポイントを引き、
そこからテナント・店舗・席を決める。BFF はテナントを知らないし、知る必要もない。
1つの Worker がそのまま任意の店舗の QR を捌ける。

スタッフ API はそうなっていない。しかも問題は「単一テナントであること」より
**認証が無いこと**のほうが深い。

- `src/gateway.rs` の `resolve_credentials` は、テナントを設定 (`FIELD_CAFE_OPERATOR_ID`)
  から1つ読む。
- `Authorization` が無ければ `FIELD_CAFE_STORE_TOKEN` へ落ちる。
- `desktop/src/api.ts` の `request()` が付けるヘッダは `Accept` と `Content-Type` だけで、
  **desktop は `Authorization` を送っていない**。つまり全リクエストが匿名で、店舗トークンが
  身代わりになっている。

自前テーブルにもテナントの区別が無い。

| テーブル | 現在のキー | 2店舗目を載せると |
| --- | --- | --- |
| `dogs` | `(field_customer_id, name)` | 他店舗の愛犬が見える |
| `receptions` | `(business_date, daily_number)` | 受付番号が全店舗で衝突する |

「誰の要求か」を知らないままテナントを増やすことはできない。`x-operator-id` を
クライアントに名乗らせるだけにすると、他店舗の愛犬と来場受付を読める穴になる。
マルチテナント化は認証の追加とセットでしか成立しない。

なお、このリポジトリはまだ配備されていない（ADR-0002）。**移行すべき既存データは無い**。

## Decision

1. **認証は TACHYON プラットフォームへ委譲する。** このアプリは利用者表もパスワードも
   セッションも持たない。tachyonfield が `plt-1467` で選んだ方向と同じで、Cafe のような
   下流アプリが自前の auth を持つ理由は無い。

2. **呼び出し側は `Authorization: Bearer <token>` と `x-operator-id: <tenant>` を送る。**
   前者が「誰か」、後者が「どの店舗として振る舞うか」である。

3. **その組み合わせを `GET /v1/auth/operators/by-user` で検証する。** このエンドポイントは
   bearer で認証したうえで、その利用者が属する operator の一覧を返す。名乗った
   `x-operator-id` がその中に無ければ `403` にする。トークンの検証と、テナントを名乗る
   資格の確認が、1回の往復で済む。

   ```
   desktop ──Bearer + x-operator-id──▶ Cafe API ──Bearer──▶ /v1/auth/operators/by-user
                                            │
                                            └─ 名乗ったテナントが一覧にあるか
   ```

4. **検証したテナントだけを下流に使う。** Field への `x-operator-id` も、自前 DB の
   スコープも、同じ検証済みの値から取る。クライアントが名乗った生の値が、検証を
   経ずに DB クエリへ届く経路を作らない。

5. **`dogs` と `receptions` に `tenant_id` を持たせる。** 受付番号の一意制約は
   `(tenant_id, business_date, daily_number)` にする。配備前なので、最初からこの形で
   宣言する。

6. **`FIELD_CAFE_STORE_TOKEN` と `FIELD_CAFE_OPERATOR_ID` を廃止する。** 前者は
   公開注文が Field へ移った時点で不要になっており（ADR-0002 決定5）、後者はテナントが
   要求ごとに決まるなら置き場所が無い。

## Consequences

- **desktop に認証が要る。** いまは匿名で叩けるので、サインイン画面とトークン保持、
  店舗の選択（利用者が複数店舗に属しうる）を足すことになる。下の「desktop 側の実装」で
  済ませた。
- **要求ごとに検証の往復が増える。** 短期のキャッシュ（同じ bearer と operator の組を
  数十秒）で緩和する。キャッシュの寿命はトークン失効の反映遅れになるので、長くしない。
- 匿名で到達できるスタッフ経路が無くなる。公開注文アプリは影響を受けない（そもそも
  Cafe API を通らない）。認証を要求しないのは `/healthz` だけである。
- **`GET /v1/reception-form` も例外にしない。** 返すのは静的な定義（コースと金額、
  確認事項の文言、入力の上下限）で、いまはどの店舗でも同じ中身になる。それでも他の
  スタッフ経路と同じ検証を通す。desktop は `AuthGate` の内側からしか呼ばないので
  要求側の都合は無く、料金や確認事項が店舗ごとに変わった日に「ここだけ素通しだった」
  と気づくより、最初から揃えておくほうが安い。
- テナントを跨ぐ集計や横断管理はこのアプリの担当ではなくなる。必要なら Field 側の
  ERP 画面が持つ。

## Alternatives Considered

### `x-operator-id` を検証せずに信じる

往復が無く速い。だが「他店舗の愛犬を見せろ」と名乗るだけで通る。Field 側は bearer と
テナントの不一致を弾くので Field のデータは守られるが、**このアプリ自身の DB が守られない**。
受付履歴も愛犬も店舗の資産なので、採らない。

### 店舗ごとに配備する

認証を足さずにテナントを分離できる。ただし店舗が増えるたびに Cloud App・DB・ドメインが
増え、アプリの更新が店舗数だけの配備になる。「マルチテナント」ではなく複製であり、
TACHYON がテナントを持っている以上、その上に複製を積む理由が無い。

### ホスト名でテナントを決める

`shibuya.field-cafe.example` のように、店舗ごとのサブドメインで振り分ける。テナントの
指定は楽になるが、**スタッフ経路を保護しない**。認証は結局必要で、それがあれば
ホスト名は要らない。

## desktop 側の実装（2026-08-30）

courseboard の `desktop/src/auth/` に倣った。あちらは browser PKCE と native PKCE も
持つが、店舗の端末は共有の業務用マシンで、ブラウザのリダイレクトを挟むより画面内で
完結するほうが運用に合う。`USER_PASSWORD_AUTH` だけを使う。

- `desktop/src/auth/cognito.ts` — Cognito との往復。誰がどの店舗を扱えるかは扱わない
- `desktop/src/auth/session.ts` — トークンと選択中の店舗。React の外に置いてある。
  `api.ts` が要求ごとに読むので、context だけでは fetch から取りに行けない
- `desktop/src/auth/AuthGate.tsx` — 業務画面の前に立つ。サインインと店舗選択
- `desktop/src/api.ts` — `Authorization` と `x-operator-id` を1か所で付ける。
  401 を受けたらサインアウトして画面を戻す

Cafe API 側には `GET /v1/session` を足した。店舗を選ぶ前に呼ぶ唯一のスタッフ経路
なので `x-operator-id` を要求せず、bearer だけでプラットフォームへ問い合わせる。

トークンの更新は1本にまとめてある。画面が同時に動くため、並行して refresh token を
使うと片方が無効になる。

## 未決事項

- 検証結果のキャッシュ寿命。初期値は 60 秒を置くが、運用で見直す。
- 受付番号を店舗ごとに採番し直すことの業務影響（この ADR は技術的な一意性のみ扱う）。
