# ADR-0007: Field通信を公開UIに置き、Rust BFFで卓の来店状態を同期する

## Status

Accepted (2026-09-11)。ADR-0006のField通信・認証情報の配置と参加方式を変更する。
独立したRust Worker、SQLite-backed Durable Objects、Tachyon経由の配備は継続する。

## Context

公開UIのためのBFFに求める役割は、複数端末のカートと注文確定の調停である。
商品・価格・注文を扱うField APIへの通信をRust BFFへ移す必要はない。
また、同じ卓のお客様は既設の卓上QRから参加でき、追加の共有リンクやQRの発行を要しない。
同じQRを次のお客様も使用するため、QRの同一性と来店の同一性を分ける必要がある。

## Decision

1. `fieldcafe` のサーバー側WorkerがFieldのentry point検証、セッション発行、
   トークン保存、商品取得、注文送信、注文状態取得を担当する。
   ブラウザへFieldの認証情報を渡さない。
2. `fieldcafe-order-bff` は参加者、共有カート、revision、操作ID、確定処理と
   その結果の同期を担当する。Field APIを呼ばず、Fieldトークンも保存しない。
   Fieldセッションが必要な調停には公開UIだけが解決できる不透明な参照を用いる。
3. UIからBFFへの通信をサーバー間認証で保護する。ブラウザ由来の店舗・卓・
   セッション参照・注文結果をそのまま信用しない。公開ルートは操作を許可リストで限定し、
   注文結果の登録や来店終了の内部操作を任意に転送しない。
4. Fieldで検証した卓上QRの同一性により同じ卓の調停先を決め、その中で来店世代を管理する。
   同じQRから開始した端末を現在の来店へ自動参加させる。参加cookieには来店を結び付け、
   過去のcookieを次の来店へ自動参加させない。キオスクの個別注文は共有卓へ合流させない。
5. スタッフが会計・退店時に来店を終了できるようにする。スタッフ認証と対象店舗の
   権限を検証し、旧参加者と接続を失効させる。期限切れも失効条件とする。
   注文確定や一人の画面離脱だけを退店とみなさない。
6. 確定前にDOへ注文内容、固定のFieldセッション参照、冪等性キーを永続化する。
   UIはその記録でFieldへ送信し、得た結果をBFFへ登録する。応答喪失やUIの再実行でも
   同じ記録を用い、結果不明の注文を別セッション・別キーで送信し直さない。
   確定済み注文を持つFieldセッションを追加注文に再利用しない。
7. Fieldの状態はUIが取得し、検証した結果を同期する。WebSocketは保存した状態を
   配信する手段であり、Fieldの更新を直接購読するものとは扱わない。
8. BFFの配備、認証、DO bindingとmigration、2端末検証を済ませてから公開UIを有効化する。
   previewは本番の同期状態と分離し、Field直接接続への切戻し条件を記録する。

```mermaid
flowchart LR
  A[同じ卓上QRからの参加者] --> UI[fieldcafe: 公開UI Worker]
  UI -->|Field認証・商品・注文| F[Field API]
  UI -->|認証済み同期操作| BFF[Rust BFF]
  BFF --> DO[卓と来店世代のDurable Object]
```

## Consequences

Fieldの契約を扱うコードを公開UIへ集約し、Rust BFFを画面間の同期へ限定できる。
一方、UIとBFF間の認証、確定記録とField結果の照合、スタッフによる来店終了の実装が必要になる。
印刷済みQRは参加のための情報であり、利用者の物理的な在席を証明するものではない。

## Alternatives Considered

- BFFからFieldを呼ぶ: 同期に必要のないField依存をRust側にも持つため採用しない。
- 来店ごとの共有リンクを必須にする: 卓上QRから全員が参加する運用に合わない。
- QRごとに永続するカートを作る: 次のお客様へ情報を引き継いでしまう。
- 注文完了で来店を終了する: 同席者の状態確認や追加注文を妨げる。

## Follow-up

- [PLT-4537](https://linear.app/issue/PLT-4537): 責務変更、卓上QRによる自動参加、来店終了、
  本番配備、Field実連携と2端末検証、公開UIでの有効化。
- 実装DDで確定処理の再実行、追加注文、失効、切戻しの受入条件を具体化する。

## References

- [ADR-0006](ADR-0006-public-order-bff-worker.md)
- [ADR-0001](ADR-0001-public-order-cloudflare-tanstack-start.md)
- [ADR-0002](ADR-0002-field-cafe-edition-deployment.md)
