# ADR-0001: 公開注文アプリを Cloudflare Workers 上の TanStack Start で構築する

## Status

Proposed (2026-08-26)

## Context

Field Cafe Edition の注文導線を、お客さま自身のスマートフォンから使う QR 注文と、共有 iPad
のキオスク注文へ公開する。公開アプリは QR token を初回 request で検証し、短命 session を
発行し、メニュー・カート・注文確定・自分の注文状況を扱う必要がある。

既存画面は React/Vite の client application であるが、公開注文を単純な SPA にすると、無効な
token の判定と session 開始が JavaScript 起動後になり、SPA fallback、history、公開 API の
境界も別途設計しなければならない。一方、Next.js の Node runtime や互換adapterを導入する
必然性はない。配信先は Cloudflare を前提とし、edge security、custom domain、static asset、
SSR、上流 Field API への中継を一貫して運用したい。

TanStack Start は TanStack Router を基礎に、SSR、streaming、server function、Vite buildを
提供し、Cloudflare Vite pluginによるWorkers向け公式構成がある。ただし2026-08-26時点では
v1 Release Candidateであり、production採用前の安定性gateが必要である。

## Decision

1. 公開注文アプリはCloudflare Workers上のTanStack Startで構築する。
2. 初回document requestはSSRし、QR token検証とsession開始後にHTMLを返す。
3. TanStack Start Workerはpresentation BFFとし、商品、価格、注文状態、最終的な冪等性の正本を
   持たない。これらはTACHYON Field APIが所有する。
4. Workers Assetsを静的assetに使い、custom domain、binding、WAFなどのインフラは
   `quantum-box/governance` のTerraformで管理する。
5. KVをsession、注文状態、冪等性の正本に使わない。Durable Objectsは並行session調停が
   必要になった場合だけ追加し、Field API側の冪等性を必須とする。
6. Service Workerとoffline注文queueは初期版に導入しない。
7. 実装開始時にTanStack Startのrelease状態とCloudflare integrationを再確認する。stable未到達
   またはproduction相当spikeでblocking issueが出た場合は、runtimeとAPI契約を維持して
   React Router 7 on Workersへ切り替える。
8. Cloudflare Pages、Next.js/vinext、SPA-only構成は初期版に採用しない。

## Consequences

- QRの無効・失効を正しいHTTP responseとして返し、session cookieをdocument responseで
  発行できる。
- UI、SSR、edge BFF、assetを単一Worker artifactとして配布できる。
- Cloudflare bindingsとlocal previewを同じTypeScript applicationから利用できる。
- operator/Tauriと公開アプリは別artifact・別release gateになる。
- TanStack StartのRC期間中はframework更新の監視とproduction相当spikeが必要になる。
- WorkerとField APIの2つのdeploymentを互換に保つ必要がある。
- frameworkのserver functionへ注文ドメインを入れないため、Field API公開注文契約の整備が
  先行または並行して必要になる。

## Alternatives Considered

### React Router 7 on Cloudflare Workers

Cloudflare Workers向けfull-stack adapterがGAであり、安定性fallbackとして保持する。TanStack
Startの型付きRouter、search validation、Query連携を優先するが、RCリスクが残る場合はこちらへ
切り替える。

### Astro on Cloudflare Workers

content中心の公開siteとislandsには適するが、sessionを持つ多段transaction UIが中心であるため
第一候補にしない。

### Next.js / vinext

CloudflareはvinextをWorkers向け経路としているが、vinext自体がbetaであり、既存Next.js互換を
必要としない本アプリで追加のcompatibility layerを採用しない。

### Hono + React/Vite

Workers runtimeを直接扱えて構成は小さいが、route data、SSR、server function、error boundaryの
規約を個別に設計する必要がある。

### Static SPA

実行系は単純だが、初回document requestでtoken検証とsession開始を完了できない。公開QRと
kioskの入口としてSSRを利用する。

## References

- [TanStack Start: Hosting on Cloudflare Workers](https://tanstack.com/start/latest/docs/framework/react/guide/hosting)
- [TanStack Start: Overview](https://tanstack.com/start/latest/docs/framework/react/overview)
- [Cloudflare Workers: TanStack Start](https://developers.cloudflare.com/workers/framework-guides/web-apps/tanstack-start/)
- [Cloudflare Workers: Framework guides](https://developers.cloudflare.com/workers/framework-guides/)

## 追記（2026-08-30）

決定4 の「custom domain、binding、WAF などのインフラは `quantum-box/governance` の
Terraform で管理する」は、現状と一致していない。governance が持つのは
`terraform/github` だけで、Cloudflare のリソースは1つも無い。

実際にはこれらは Tachyon 側にある。custom domain は `tachyon compute domains`、
KV namespace は `POST /v1/apps/{app_id}/kv` である。配備の設計は
[ADR-0002](ADR-0002-field-cafe-edition-deployment.md) がその現実に合わせて決め直した。

決定5「KV を session、注文状態、冪等性の**正本**に使わない」は有効なままである。
PLT-3994 で入れた `PUBLIC_ORDER_SESSIONS` は正本ではなく、BFF が持つ
「cookie のID → Field の session token」の対応表にすぎない。正本は Field 側の
`public_order_sessions` と `public_order_idempotency` である。
