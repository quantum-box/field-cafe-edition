# Table order synchronization Worker

`fieldcafe-order-bff` is a separate Tachyon Cloud App / Cloudflare Worker. Rust
1.95.0, workers-rs and worker-build 0.8.5 produce `build/index.js` and
`build/index_bg.wasm`. `OrderGroup` uses SQLite and hibernating WebSockets.

The public-order UI Worker owns all Field requests and credentials. Rust has no
Field client, credential store or KV binding. It accepts only authenticated
`/internal/tables/<QR hash>/<action>` calls from the UI Worker with
`ORDER_SYNC_SECRET`. The browser only carries its Secure, HttpOnly session cookie.
UI and BFF secrets must match; preview uses a separate vault reference.

Scanning the same printed table QR joins the current visit automatically.
There are no invitation links. Quantities use deltas, notes use revisions and
operation IDs deduplicate retries. Checkout selects one durable UI-side session
reference, key and body. The UI keeps the corresponding Field credential in KV
before selection, calls Field and publishes verified results back to Rust.
Uncertain requests retain the same reference and key across retries and restarts.
The UI polls Field for order status. Additional orders share the same visit but
use a new Field session, preventing Field's one-order-per-session contract from
returning an earlier order.

Staff end the visit after payment and departure from the order queue. The UI
first asks Field's authenticated QR resolution endpoint to verify the selected
operator owns the QR, then ends that exact visit. A stale screen cannot end the
next visit, uncertain checkout prevents ending, and old members cannot access
the next group. Reloading an ended visit keeps the ended screen; joining again
requires the guest to choose the new-order action. A fixed QR is a reusable entry capability; the visit boundary is
an explicit staff action, not automatic detection of who is sitting at a table.

## Local verification

```sh
npm --prefix web ci
cargo install worker-build --version 0.8.5 --locked
mise run order-bff:check
mise run order-bff:integration
```

The integration test uses compiled Wasm, real workerd, SQLite and two WebSocket
clients. It has no Field binding and checks join, replay, conflicts, isolation,
restart, checkout identity, result revisions, additional orders, staff ending,
expiry and Close frames. The Miniflare proxy can defer TCP FIN after Close;
production teardown is a separate deployment check.

For manual UI checks, set a matching test-only `ORDER_SYNC_SECRET` in both
Workers' `.dev.vars`; set `ORDER_BFF_BASE_URL=http://127.0.0.1:18745` and
`TACHYON_FIELD_API_BASE_URL=http://127.0.0.1:18744` in public-order's file.
Run in separate terminals:

```sh
node web/apps/public-order/tests/field-stub.mjs
node web/apps/order-bff/scripts/wrangler-config.mjs
web/node_modules/.bin/wrangler dev --config web/apps/order-bff/wrangler.jsonc --port 18745 --local
npm --prefix web run dev
```

Open `http://localhost:5174/o/qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq` in two isolated
browsers. Both automatically share a cart. Verify edits, reload, a single order,
additional orders and staff ending. Remove test overrides before production builds.

## Deployment

Tachyon DO declaration support is tracked by platform PR #9496. Deploy Rust first,
then enable the UI with `ORDER_BFF_BASE_URL=https://fieldcafe-order-bff.txcloud.app`.
The committed `disabled` value keeps existing individual Field ordering active
until that deployment gate passes. Existing individual sessions stay individual
until restarted. Shared sessions fail closed if the UI is rolled back rather
than silently submitting a new individual order.

The UI retains its existing KV; the BFF has no KV. Unpaired previews keep sync
disabled. A real-time preview must pair UI/BFF, separate secret and namespace,
and isolated Field test data. See ADR-0007 and the PLT-4537 deployment task.
