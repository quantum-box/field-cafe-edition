# ADR-0005: 管理コンソールをブラウザからも使えるように配備する

## Status

Proposed (2026-09-04)

## Context

ADR-0002 は最後に「desktop (Tauri) は配布物であって配備物ではない。この ADR の
対象外」と書いた。スタッフの画面はネイティブアプリとして各端末へ配る前提で、
Cloud App には API と公開注文アプリの2つしか置いていない。

しかし、その前提だと**動かして確かめる手段がない**。店舗の画面を1つ見るために
Tauri のビルドと配布が要る。開発中も、本番の Field に繋いだ状態の画面を誰かに
見せるたびに同じ手間がかかる。

`desktop/` を読むと、この制約は実体を伴っていない。

- `@tauri-apps/api` への import が**1つも無い**。ネイティブ側の機能を呼んでおらず、
  React と `fetch` だけで完結している。Tauri は「API を同梱して 127.0.0.1:8080 で
  話す」ためのシェルであって、画面の依存先ではない。
- 画面内ルーティングを持たない。`App.tsx` がタブで表示を切り替えるだけなので、
  静的ホスティングに必要な fallback の作り込みも要らない。

もう1つ、これまで塞がっていたことがある。**サインイン用の Cognito app client が
存在しなかった。** `desktop/.env.example` は「専用の public client を発行して入れる」
と指示しているが、その client は誰も作っておらず、ローカルでも `VITE_FIELD_CAFE_COGNITO_CLIENT_ID`
が空のまま「サインインを設定してください」で止まる。AWS を直接触らないと発行できない、
というのが暗黙の前提になっていた。

これは正しくない。CloudApps マニフェストの `envVars[].valueFrom.oauth2ClientRef` が
Tachyon の共有 user pool に client を払い出せる。`tachyon-apps` の `platform-ui` が
同じ形で `VITE_COGNITO_CLIENT_ID` を受けている。

## Decision

1. **`desktop/` を `fieldcafe-console` という Cloud App として配備する。**
   `framework: vite` / `deploymentTarget: cloudflare_pages`。本番 URL は Cloud App 名から
   決まるので（ADR-0002 追記）、`https://fieldcafe-console.txcloud.app` になる。

2. **Tauri 配布は残す。** 出所は同じ `desktop/src` で、ビルドの入口が違うだけである。
   店内の常設端末は API を同梱した Tauri 版、様子を見たいときや予備の端末はブラウザ版、
   と選べる状態を保つ。どちらかに寄せる判断は、実際に店で使ってからにする。

3. **サインイン用の app client はマニフェストから払い出す。**

   ```yaml
   - name: VITE_FIELD_CAFE_COGNITO_CLIENT_ID
     type: credential
     valueFrom:
       oauth2ClientRef:
         name: fieldcafe-console-cognito
         field: clientId
         clientType: public
         grantTypes: [password, refresh_token]
         useTachyonUserPool: true
   ```

   `clientType: public` は secret を持たせないため（配布物に id が載るので、secret 付き
   だと SECRET_HASH を要求されて通らない）。`grantTypes` の2つは、`cognito.ts` が
   `USER_PASSWORD_AUTH` を、`session.ts` が `REFRESH_TOKEN_AUTH` を使うことに対応する。
   `useTachyonUserPool: true` で TACHYON の共有プールに作られるので、Cafe API が
   bearer を `api.n1.tachy.one` で検証できる（ADR-0003）。

4. **API の宛先もマニフェストの envVars で渡す。** Vite の `VITE_` 変数はビルド時に
   埋め込まれ、実行時には差し替えられない。`api.ts` の本番既定は
   `http://127.0.0.1:8080`（Tauri が API を同梱する前提）なので、ブラウザ版では
   `VITE_FIELD_CAFE_API_BASE_URL=https://fieldcafe-api.txcloud.app` で必ず上書きする。

5. **`fieldcafe-api` の `FIELD_CAFE_ALLOWED_ORIGINS` にコンソールの origin を足す。**
   Tauri の2スキームは同一オリジンではないので既に載っていたが、ブラウザ版は
   `https://fieldcafe-console.txcloud.app` として来る。ここに無いと、画面には理由の
   出ない接続失敗として現れる（`.env.example` が警告しているとおり）。

## Consequences

- **client id が本番ビルドの JavaScript に載る。** public client なので設計どおりであり、
  `.env.example` もそれを前提に書かれている。秘密が増えるわけではない。
- **ローカル開発には引き続き `desktop/.env` が要る。** 払い出された client は同じ
  プールのものなので、値をそのまま使える。マニフェストからは値を読めない
  （`tachyon env list` はマスクする）ため、配備されたコンソールのビルド成果物か、
  払い出しに使った経路から取ることになる。
- **Tauri 版とブラウザ版で API の宛先が違う。** 前者は同梱 API、後者は
  `fieldcafe-api.txcloud.app`。同じ画面が別の API を見るので、不具合の再現時には
  どちらの経路かを先に確かめる必要がある。
- **プレビュー配備からは API を呼べない。** `FIELD_CAFE_ALLOWED_ORIGINS` は完全一致の
  リストで（`src/config.rs`）、PR ごとに変わる `pr<番号>--fieldcafe-console.txcloud.app`
  は載せられない。プレビューで確かめられるのは画面とサインインまでで、その先を触るには
  ローカル（Vite の `/api` プロキシで同一オリジンになる）か本番を使う。
- ADR-0002 の「desktop は配備物ではない」は、この ADR で置き換わる。

## Alternatives Considered

### txcloud-proxy の `auth: { enabled: true }` に寄せる

CloudApps には、プロキシ層でエンドユーザー認証を強制する `auth` がある。これを使うと
OAuth2 client が自動で用意され、サインイン画面も自前で持たなくてよい。

採らなかった。この画面は Cafe API へ bearer を送る前提で書かれており（`api.ts` が
`accessToken()` を付ける）、プロキシのセッションから同じ token を取り出す道筋が無い。
`AuthGate` と `session.ts` を作り替える話になり、Tauri 版にも影響が及ぶ。いまは
サインインの仕組みを1つに保つ方が安い。

### AWS のコンソールや CLI で app client を作る

user pool は TACHYON プラットフォームのものなので、作ること自体はできる。ただし
その client はどの宣言にも紐づかず、消えたときも増えたときも誰も気づけない。
マニフェストに書けるものを手作業で持つ理由が無い。

## 追記（2026-09-05）

配備してブラウザから触ると、サインインは通るのに業務画面が何も読めず、
メニューの追加もできなかった。決定5で origin は足していたが、**許可ヘッダを
足していなかった。** コンソールはどの店舗として操作するかを要求ごとに
`x-operator-id` で送る（ADR-0003）ので、preflight がこのヘッダを許さないと
業務経路は1本も通らない。`/v1/session` と Cognito だけがこのヘッダを付けない
ため、「サインインはできるのに何もできない」という形で現れる。`src/lib.rs` の
`CorsLayer` の `allow_headers` に足した。同一オリジンで動く Tauri 版とローカル
（Vite の `/api` プロキシ）では preflight が起きないので、ブラウザ版を配備する
まで表に出なかった。

あわせて、Context に書いた「画面内ルーティングを持たない」を取り下げる。
店で使うと、画面を指すものが口頭しかなく、再読み込みでモバイルオーダーへ戻り、
戻るボタンがアプリを閉じてしまう。`desktop/src/routing.ts` で画面ごとに URL を
与えた（`/order`、`/reception`、`/staff-order`、`/queue`、`/menu`、`/customers`）。
ルータは入れていない——画面は6つで入れ子もパラメータも無いので、履歴 API と
経路表1つで足りる。静的ホスティングの fallback は `desktop/public/_redirects`
で明示した。ビルドの `base` は Tauri のために `./` のままなので、経路は1階層に
保つ（2階層目からは資産の相対参照がずれる）。

## 追記（2026-09-06）: お客さま画面はヘッダー無しの別タブで開く

タブを6つ並べたヘッダーは、スタッフが1台を持ち替えて使う前提のものだった。
実際には端末をお客さまへ渡す場面がある——セルフのモバイルオーダーと
ドッグラン受付がそれで、そのあいだヘッダーには「メニュー管理」「顧客管理」が
出たままになる。タップ1つで売上や顧客台帳が開く状態で端末を手渡している。

お客さま向けの2画面（`/order`、`/reception`）はヘッダーを描かないことにした。
スタッフ側のヘッダーからは、この2つを `target="_blank"` のリンクとして開く。
新しいタブは履歴が空なので、戻るボタンでも管理画面へは戻れない。押した側の
管理画面はそのタブに残るので、戻す操作は「スタッフがお客さま用のタブを
閉じる」だけになる。

あわせて `/` に**管理画面のトップ**を用意した（`desktop/src/Home.tsx`）。
既定がお客さま画面のままだと、ヘッダーが無いぶん `/` を開いた人がどこへも
行けなくなる。かといって業務画面のどれかを既定にする決め手も無い——注文入力も
注文状況も、その仕事をしに来た人のための画面である。`/` は何も読み込まず、
行き先を一言ずつの説明付きで並べるだけにした。お客さま画面については、
「渡したら管理画面へは戻れない」ことをそこに書いてある。

### Consequences

- **お客さま画面はブラウザ版だけの機能になる。** Tauri 版はウィンドウが1つで
  `target="_blank"` を開けないため、ヘッダーのリンクを押しても何も起きない。
  決定2の「常設端末は Tauri 版、様子見はブラウザ版」は、お客さまへ渡す使い方に
  関しては逆になる。Tauri 版で同じことをするなら、ネイティブ側で2枚目の
  webview を開く実装が要る——実際に Tauri 版を店で使うと決めてからでよい。
- **URL を直接叩けば管理画面へ戻れる。** これは権限の境界ではなく、渡した端末で
  何が目に入るかの管理である。誰がどの店舗として操作できるかは、これまでどおり
  API が要求ごとに確かめる（ADR-0003）。
- **タブを閉じ忘れると、お客さま画面が開いたまま残る。** ヘッダーが無いので
  スタッフから見ても他の画面へ移れない。閉じるか、URL を打ち直すことになる。

## 追記（2026-09-07）: テナントをURLで指定する

店舗選択を端末の保存値だけに任せると、同じリンクが開く人やタブによって違う店舗を指す。
管理コンソールは `/t/<tenantId>/<view>`、店舗ホームは `/t/<tenantId>` とし、`/` は店舗選択にする。
ヘッダー・ホーム・お客さま用別タブのリンクにも同じテナントIDを含める。
URLで指定された店舗を許可店舗一覧に照合し、別店舗へ暗黙にフォールバックしない。
APIの権限判断は従来どおりサーバが行う（ADR-0003）。

このため、上記の「経路は1階層」の制限を取り下げる。Viteのasset baseを `/` に変更し、
既存SPA fallbackと組み合わせて深いURLを直接読み込めるようにする。
旧 `/menu` 等は店舗解決後に新形式へ置換する。実装詳細は
[PLT-4351の設計](../../tasks/completed/v0.3.3/console-store-switch/design.md)を参照。
