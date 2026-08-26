# Field Cafe public ordering web

This workspace contains the guest-facing QR and kiosk ordering application.
It is a TanStack Start SSR application built as a Cloudflare Worker. The
Worker is a same-origin BFF: browser code never receives Field credentials or
the upstream API origin as a client-side configuration value.

`packages/ordering` owns the screen-independent order types, cart arithmetic,
and flow state machine. Worker bindings, cookies, token bootstrap, and kiosk
idle handling remain in the public application. This is also the frontend
contract boundary for a later move of entry/session/idempotency APIs into Field.

## Development

```sh
npm install
npm run cf-typegen
npm run dev
```

Copy `apps/public-order/.dev.vars.example` to `.dev.vars` for the local
`http://127.0.0.1:8080` upstream. The committed Wrangler value uses the reserved
`.invalid` domain so an unconfigured deployment fails closed. Every deployed
environment must receive its real non-secret `FIELD_CAFE_API_BASE_URL` through
the governance-managed Cloudflare configuration; no credential is committed here.

## Checks

```sh
npm run typecheck
npm run test
npm run build
npm run preview
```

`typecheck` runs the Vite route generation first because TanStack Router's
`routeTree.gen.ts` is generated from the file routes. `cf-typegen` generates
`worker-configuration.d.ts` from Wrangler bindings; neither generated file is
hand-authored.

The public route is `/o/$publicToken`. Its document loader resolves the entry
point and starts the short-lived guest session server-side. Menu, order
submission, status, and reset calls use same-origin TanStack server functions,
and only the `__Host-field_order_session` cookie is safely forwarded from the
upstream response.
