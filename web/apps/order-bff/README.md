# Rust ordering BFF

`fieldcafe-order-bff` is a separate Tachyon Cloud App / Cloudflare Worker. Rust
1.95.0, workers-rs and worker-build 0.8.5 produce `build/index.js` plus
`build/index_bg.wasm`. `OrderGroup` is a SQLite Durable Object with hibernating
WebSockets. Field remains authoritative for prices, availability, and orders.

## Local verification

From the repository root:

```sh
npm --prefix web ci
cargo install worker-build --version 0.8.5 --locked
mise run order-bff:check
mise run order-bff:integration
node web/apps/order-bff/scripts/wrangler-config.mjs
web/node_modules/.bin/wrangler deploy --config web/apps/order-bff/wrangler.jsonc --dry-run
```

The integration test executes the compiled Wasm in workerd, uses temporary
SQLite/KV storage, and calls only its local fictional Field fixture. It checks
concurrent clients, replay/conflict handling, checkout, status broadcasts,
revocation despite stale KV, expiry/Close frames, and recovery after a full workerd restart.
The pinned Miniflare proxy can defer TCP FIN after both Close frames; tests verify
the server frame and release the client transport. Production connection teardown
remains a post-deployment check.

For manual UI checks, run these in separate terminals:

```sh
node web/apps/order-bff/tests/fixture-server.mjs
web/node_modules/.bin/wrangler dev --config web/apps/order-bff/wrangler.jsonc --port 8788 --var TACHYON_FIELD_API_BASE_URL:http://127.0.0.1:8790 --var PUBLIC_ORDER_ORIGINS:http://127.0.0.1:5174
# Set ORDER_BFF_BASE_URL=http://127.0.0.1:8788 in public-order/.dev.vars first.
npm --prefix web run dev
```

Open `http://127.0.0.1:5174/o/test-qr-token-01234567890123456789` in an isolated
browser. Create an invitation and open it in a second isolated browser. Join,
add from both browsers, reload, edit a note, and submit. Both browsers should
show one order number. Starting another order detaches only that participant.
Remove the local `.dev.vars` override after testing.

## Protocol and deployment

The UI proxies `/api/order/*` to `/v1/*` on the BFF. The browser carries only a
Secure, HttpOnly, SameSite cookie. Field credentials remain in the existing
`PUBLIC_ORDER_SESSIONS` KV and private DO state. A DO membership check overrides
stale KV. Invitation secrets stay in the URL fragment until explicit POST join;
the printed QR is never a group identifier. Invitations last 10 minutes, with
20 participants / 60 WebSocket connections per group. Group lifetime follows
Field session expiry. Notes use revision checks, quantities use deltas, and
operation IDs deduplicate retries. Checkout persists its key and body before
calling Field, retaining uncertain results for reconciliation. Field errors may
require staff intervention; a replacement order is never submitted automatically.

Tachyon must support `worker.durableObjects` and SQLite migrations before applying
this manifest (PLT-4353 / tachyon-apps #9496). Deploy and verify the BFF first, then
switch the UI's `ORDER_BFF_BASE_URL` to `https://fieldcafe-order-bff.txcloud.app`.
The checked-in production value stays empty until that gate passes, so merging
this PR keeps the existing direct Field ordering backend active. Both Workers must adopt the same existing
production KV namespace. Keep the old Field backend available for rollback.

Unpaired PR previews disable the new BFF and retain the UI's existing ordering
backend. A realtime preview needs an explicitly paired UI/BFF, isolated bindings,
Field test data, and an exact allowed UI origin. It must not point to the production
BFF. `PUBLIC_ORDER_ORIGINS` is a comma-separated exact allowlist; API/WebSocket
browser traffic is same-origin through the UI, with no cross-origin CORS grant.
