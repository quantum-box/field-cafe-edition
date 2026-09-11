# ADR-0006: 複数人注文のBFFを独立したCloud App Workerにする

## Status

Field通信・認証情報の配置と参加方式は [ADR-0007](ADR-0007-order-sync-and-table-visits.md) で変更した。

Accepted (2026-09-07)。独立BFFをTachyon Cloud AppのCloudflare Workerに置く方針を採択する。
以下は実装が従う設計上の制約であり、共有カート／個別注文の選択はDDで確定する。

## Context

公開注文アプリ `fieldcafe` は現在、TanStack Start の画面配信と、Field session token の
保持・Field API 呼び出しを同じ Worker に持つ。カートは端末内に閉じており、注文状況は
15秒間隔で取得する。複数人の操作を同期するには、端末より長く存続する共有状態と
同時送信の調停が必要になる。

公開UIからBFFを分離し、Tachyon Cloud AppのCloudflare Workerを使うという方針を採る。
ADR-0001 の Field を正本とする境界と、ADR-0002 のプラットフォーム管理を維持する。

## Decision

1. 注文BFFを `web/apps/order-bff` に置き、Cloud App名 `fieldcafe-order-bff`、
   `framework: worker`、`deploymentTarget: cloudflare_workers` で独立配備する。
   所属テナントは既存アプリと同じ `tn_01ks18jhh1xvggktfzjx5jqsen` とする。
   これらは新規アプリの予定値であり、現時点の登録・配備済みリソースではない。
   2026-09-11のユーザー指定により、BFFとDurable Objectの処理はRustで実装する。
   CloudflareのRust SDK（workers-rs）を使い、WebAssemblyへビルドする独立crateとする。
   Rust/Wasmのビルド、生成entrypoint、Durable Objectのexport、WebSocket Hibernationを
   Cloud Appの配備経路で検証する。

2. `fieldcafe` はSSR・画面・静的assetを担当する。注文APIとWebSocketは公開UIと同一
   originの限定パスからBFFへ中継し、Field session token の保存や注文調停をUI Workerに
   残さない。BFFはAPIと同期接続を提供し、画面frameworkには依存させない。

3. BFFは短命の来店グループ、参加者、カート操作の調停、接続管理を担当する。
   共有範囲は印刷済みQRではなく来店グループで区切り、参加情報の失効とグループ終了を
   設ける。Fieldの認証済みentry pointに紐づけ、ブラウザ指定の店舗IDを信用しない。
   カートを共有するか、個別注文の状況を共有するかはDDで別途確定する。

4. 同期の調停には来店グループ単位のSQLite-backed Durable Objectを使う。
   全店舗で1つのObjectにはしない。操作ID、revision、確定中の注文内容・冪等性キーを
   永続化し、保存が確定した状態をWebSocketで配信する。接続にはHibernation APIを使い、
   切断後は最新snapshotを取得する。KVを同時更新する共有状態の正本にしない。

5. 商品、価格、販売可否、確定した注文、最終的な重複防止はField APIが所有する。
   BFFの調停だけで二重注文を防げると扱わない。上流成功後に応答を失った場合も、
   永続化した同じsession・内容・冪等性キーで結果を回収する。結果不明の状態では
   別の確定処理を開始しない。Field側の同時送信契約も検証対象とする。

6. ブラウザには不透明な `Secure` / `HttpOnly` / `SameSite` / host-only cookieだけを
   渡す。中継先は設定済みBFFに固定し、注文用のcookieと必要なヘッダーだけを渡す。
   BFF側でもsessionを検証する。更新APIとWebSocket handshakeではOriginを検証し、
   WebSocket接続後も期限・参加資格・操作権限を確認する。共有招待情報やField tokenを
   WebSocket URL、アクセスログ、他参加者へのsnapshotに含めない。

7. Cloud App、binding、migration、環境設定はTachyonのmanifestと配備経路で管理する。
   previewとproductionでWorkerとDurable Objectの状態を分離する。配備用の生成設定を
   アプリのpost-build処理で書き換える構成には戻さない。

```mermaid
flowchart LR
  A[参加者のスマートフォン] -->|HTTPS / WebSocket| UI[fieldcafe: 公開UI Worker]
  UI -->|限定パスの中継| BFF[fieldcafe-order-bff: 注文BFF Worker]
  BFF --> DO[来店グループ単位のDurable Object]
  BFF --> F[Field API: 商品・価格・注文の正本]
  DO -->|確定処理・結果回収| F
```

## Consequences

UIの配備と、同期・session調停の配備を分けられる。一方、APIの互換性、WebSocket再接続、
来店終了時の情報破棄、複数Workerをまたぐ運用が必要になる。

WebSocketは配信手段であり、Field側の注文状態変更イベントを自動的に作るものではない。
Field由来の状態更新は認証済みイベント経路を整備するか、BFF側で取得して差分を配信する。
後者の場合は取得間隔が鮮度の上限となるため、その間隔と負荷をDDで明示する。

## Alternatives Considered

- 既存のUI Workerへ調停処理を追加する: 配備単位を分ける今回の方針と合わない。
- スタッフ用Rust APIへ追加する: 公開注文の接続・session管理をスタッフAPIに結合し、
  Lambdaとは別の永続接続基盤も必要になる。
- KVと端末ごとのpollingだけで共有カートを持つ: 競合更新と確定処理の直列化を担保しない。
- Cloudflareへ手動でbindingを追加する: Tachyonの配備設定と実環境の不一致を生む。

## Follow-up

- [PLT-4374](https://linear.app/issue/PLT-4374): Rust BFF抽出、共有方式の確定、同期、複数端末検証。
  設計段階のPLT-4352はPR #41とともに完了し、実装はPLT-4374へ引き継いだ。
- [PLT-4353](https://linear.app/issue/PLT-4353): Cloud App manifestからDurable Objectsの
  binding・migrationを生成設定まで伝播させる。2026-09-07取得のtachyon-apps
  `origin/main` (`96c08083da34e337e8c0e61a272c102fb290b132`) では
  `CloudAppWorkerSpec` と `WranglerConfigInput` に当該項目がない。
- 既存sessionを扱えるBFFを先に配備・検証し、UIを切り替える。稼働中のsessionに対する
  KV対応表の移管・互換期間と、旧UIへのrollback条件を実装前に確定する。
- Cloud Appの配備、txcloud.appでのWebSocket upgrade、2端末での注文、再接続、
  期限切れ、他グループ分離、上流の応答喪失をそれぞれ確認する。

## References

- [ADR-0001](ADR-0001-public-order-cloudflare-tanstack-start.md)
- [ADR-0002](ADR-0002-field-cafe-edition-deployment.md)
- [同期DD](../../tasks/completed/v0.5.0/plt-4374-mobile-order-realtime/design.md)
- [Cloudflare: Use WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- [Cloudflare: Workers Best Practices](https://developers.cloudflare.com/workers/best-practices/workers-best-practices/)
- [Cloudflare: Rust language support](https://developers.cloudflare.com/workers/languages/rust/)
