import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

// Compiled Rust/Wasm, real SQLite and hibernating WebSockets. No Field or KV binding exists.
const secret = 'fixture-only-sync-secret-01234567890123456789'
const table = 'a'.repeat(64), otherTable = 'b'.repeat(64)
const owner = '1'.repeat(64), guest = '2'.repeat(64), stranger = '3'.repeat(64)
const persist = await mkdtemp(join(tmpdir(), 'field-cafe-sync-test-'))
const options = convertV4MiniflareOptions({ name: 'order-bff',
  resourcePersistencePath: join(persist, 'shared'), isolatedResourcePersistencePath: join(persist, 'isolated'),
  modules: [
    { type: 'ESModule', path: fileURLToPath(new URL('../build/index.js', import.meta.url)) },
    { type: 'CompiledWasm', path: fileURLToPath(new URL('../build/index_bg.wasm', import.meta.url)) },
  ],
  compatibilityDate: '2026-09-01', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { ORDER_GROUPS: { className: 'OrderGroup', useSQLite: true } },
  bindings: { ORDER_SYNC_SECRET: secret },
})
let mf = new Miniflare(options)
const sockets = []
const request = (action, member = owner, visit = '', body, target = table, extra = {}) => mf.dispatchFetch(`https://bff.test/internal/tables/${target}/${action}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { Authorization: `Bearer ${secret}`, 'X-Order-Member': member, 'X-Order-Visit': visit,
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...extra },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
async function ok(...args) {
  const r = await request(...args)
  assert.equal(r.status, 200, `${args[0]}: ${await r.clone().text()}`)
  return r.json()
}
async function joinTable(member, target = table, lifetime = 3600_000) {
  return (await ok('join', member, '', { expiresAt: Date.now() + lifetime }, target)).visitId
}
async function socket(member, visit, target = table) {
  const url = new URL(`/internal/tables/${target}/events`, await mf.ready); url.protocol = 'ws:'
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${secret}`, 'X-Order-Member': member, 'X-Order-Visit': visit } })
  const messages = []
  ws.on('message', data => { const message = JSON.parse(data.toString()); messages.push(message); if (message.type === 'session-ended') ws.close() })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  sockets.push(ws)
  return { ws, messages }
}
async function until(predicate, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) { if (predicate()) return; await new Promise(r => setTimeout(r, 30)) }
  assert.fail(`Timed out after ${timeoutMs}ms`)
}
const line = { productId: 'test-coffee', variantId: null, optionIds: [], quantity: 1, note: '' }
const op = (id, revision = 0) => ({ operationId: id, revision, line, delta: 1, note: null })
try {
  assert.equal((await request('join', owner, '', { expiresAt: Date.now() + 1000 }, table, { Authorization: '' })).status, 401)
  assert.equal((await mf.dispatchFetch('https://bff.test/v1/menu')).status, 401)
  const [visit, joinedVisit] = await Promise.all([joinTable(owner), joinTable(guest)])
  assert.equal(joinedVisit, visit, 'Same printed QR automatically joins the current visit')
  const otherVisit = await joinTable(stranger, otherTable)
  assert.notEqual(otherVisit, visit)
  const a = await socket(owner, visit), b = await socket(guest, visit)
  await Promise.all([ok('cart', owner, visit, op('operation-owner')), ok('cart', guest, visit, op('operation-guest'))])
  await until(() => a.messages.some(s => s.cart?.['test-coffee||']?.quantity === 2) && b.messages.some(s => s.cart?.['test-coffee||']?.quantity === 2))
  await ok('cart', guest, visit, op('operation-guest'))
  let snapshot = await ok('snapshot', owner, visit)
  assert.equal(snapshot.cart['test-coffee||'].quantity, 2)
  assert.equal(Object.keys((await ok('snapshot', stranger, otherVisit, undefined, otherTable)).cart).length, 0)
  assert.equal((await request('snapshot', stranger, visit)).status, 401)
  assert.equal((await request('cart', owner, visit, { ...op('operation-guest'), delta: 2 })).status, 409)
  assert.equal((await request('cart', owner, visit, { ...op('operation-note'), delta: 0, note: 'stale' })).status, 409)
  b.ws.close(); const reconnected = await socket(guest, visit)
  await until(() => reconnected.messages.some(s => s.cart?.['test-coffee||']?.quantity === 2))
  const results = await Promise.all([
    ok('checkout', owner, visit, { revision: snapshot.revision, sessionRef: '4'.repeat(32) }),
    ok('checkout', guest, visit, { revision: snapshot.revision, sessionRef: '5'.repeat(32), customerName: 'other' }),
  ])
  assert.deepEqual(results[0].pending, results[1].pending)
  assert(!JSON.stringify(await ok('snapshot', owner, visit)).includes('session_ref'))
  assert.equal((await request('end', '', visit, {})).status, 409, 'Uncertain checkout cannot be discarded')
  assert.equal((await request('maintenance-freeze', '', '', { operationId: 'd'.repeat(32) })).status, 409, 'Pending orders block maintenance')
  for (const ws of sockets) { try { ws.terminate() } catch {} }
  await mf.dispose(); mf = new Miniflare(options)
  const recovered = await ok('checkout-record', guest, visit)
  assert.deepEqual(recovered.pending, results[0].pending, 'Restart preserves canonical session, body and key')
  assert.equal((await ok('snapshot', owner, visit)).pending, true)
  const c = await socket(owner, visit), d = await socket(guest, visit)
  const order = { id: 'fixture-order-1', status: 'placed', items: recovered.pending.body.items }
  assert.equal((await request('checkout-result', owner, visit, { key: 'wrong', revision: recovered.revision, order })).status, 409)
  snapshot = await ok('checkout-result', owner, visit, { key: recovered.pending.key, revision: recovered.revision, order })
  await until(() => c.messages.some(s => s.order?.id === order.id) && d.messages.some(s => s.order?.id === order.id))
  snapshot = await ok('checkout-result', owner, visit, { key: recovered.pending.key, revision: snapshot.revision, order: { ...order, status: 'ready' } })
  await until(() => d.messages.some(s => s.order?.status === 'ready'))
  assert.equal((await request('checkout-result', guest, visit, { key: recovered.pending.key, revision: recovered.revision, order })).status, 409)
  snapshot = await ok('next', guest, visit, { revision: snapshot.revision })
  assert.equal(snapshot.order, null); assert.deepEqual(snapshot.cart, {})
  assert.equal((await request('cart', owner, visit, op('operation-delayed'))).status, 409)
  await ok('cart', owner, visit, op('operation-owner'))
  assert.deepEqual((await ok('snapshot', owner, visit)).cart, {})
  await ok('leave', guest, visit, {})
  assert.equal((await request('snapshot', guest, visit)).status, 401)
  await until(() => d.messages.some(m => m.type === 'session-ended'))
  await until(() => d.ws._closeFrameReceived)
  assert.equal(d.ws._closeCode, 1008)
  await ok('end', '', visit, {})
  assert.equal((await request('snapshot', owner, visit)).status, 401)
  await until(() => c.messages.some(m => m.type === 'session-ended'))
  const nextVisit = await joinTable(guest)
  assert.notEqual(nextVisit, visit)
  assert.deepEqual((await ok('snapshot', guest, nextVisit)).cart, {})
  assert.equal((await request('snapshot', owner, visit)).status, 401)
  assert.equal((await request('end', '', visit, {})).status, 409, 'Old staff screen cannot end the next visit')
  // The internal rejection command requires a trusted caller plus the exact
  // pending key, session reference, and revision, even after a restart.
  const rejectTable = '9'.repeat(64), rejectVisit = await joinTable(owner, rejectTable)
  await joinTable(guest, rejectTable)
  const rejectCart = await ok('cart', owner, rejectVisit, op('reject-operation'), rejectTable)
  const attempt = await ok('checkout', owner, rejectVisit, { revision: rejectCart.revision, sessionRef: '8'.repeat(32) }, rejectTable)
  const payload = { key: attempt.pending.key, sessionRef: attempt.pending.session_ref, revision: attempt.revision }
  assert.equal((await request('checkout-rejected', owner, rejectVisit, payload, rejectTable, { Authorization: '' })).status, 401)
  assert.equal((await request('checkout-rejected', owner, rejectVisit, { ...payload, key: 'wrong' }, rejectTable)).status, 409)
  assert.equal((await request('checkout-rejected', owner, rejectVisit, { ...payload, sessionRef: '7'.repeat(32) }, rejectTable)).status, 409)
  assert.equal((await request('checkout-rejected', owner, rejectVisit, { ...payload, revision: payload.revision - 1 }, rejectTable)).status, 409)
  const released = await ok('checkout-rejected', guest, rejectVisit, payload, rejectTable)
  assert.equal(released.pending, false)
  assert.equal(released.cart['test-coffee||'].quantity, 1)
  assert.equal((await request('checkout-rejected', owner, rejectVisit, payload, rejectTable)).status, 409)
  const newAttempt = await ok('checkout', owner, rejectVisit, { revision: released.revision, sessionRef: '6'.repeat(32) }, rejectTable)
  assert.notEqual(newAttempt.pending.key, payload.key)
  assert.notEqual(newAttempt.pending.session_ref, payload.sessionRef)
  const shortTable = 'c'.repeat(64), shortVisit = await joinTable(stranger, shortTable, 1200)
  const expiring = await socket(stranger, shortVisit, shortTable)
  await until(() => expiring.messages.some(m => m.type === 'session-ended'))
  await until(() => expiring.ws._closeFrameReceived)
  assert.equal(expiring.ws._closeCode, 1008)
  assert.equal((await request('snapshot', stranger, shortVisit, undefined, shortTable)).status, 401)
  const expiryTable = 'e'.repeat(64), expiringVisit = await joinTable(owner, expiryTable, 1200)
  let expiringSnapshot = await ok('cart', owner, expiringVisit, op('expiry-operation'), expiryTable)
  await ok('checkout', owner, expiringVisit, { revision: expiringSnapshot.revision, sessionRef: '7'.repeat(32) }, expiryTable)
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal((await request('join', guest, '', { expiresAt: Date.now() + 10000 }, expiryTable)).status, 409, 'Expired uncertain checkout cannot be replaced')
  assert.equal((await request('maintenance-freeze', '', '', { operationId: 'f'.repeat(32) }, expiryTable)).status, 409, 'Expired uncertain checkout still blocks maintenance')
  const maintenanceTable = 'd'.repeat(64), maintenanceVisit = await joinTable(owner, maintenanceTable)
  const operationId = 'a'.repeat(32)
  await ok('maintenance-freeze', '', '', { operationId }, maintenanceTable)
  assert.equal((await request('join', guest, '', { expiresAt: Date.now() + 10000 }, maintenanceTable)).status, 409)
  assert.equal((await request('cart', owner, maintenanceVisit, op('blocked-op'), maintenanceTable)).status, 409)
  assert.equal((await request('maintenance-thaw', '', '', { operationId: 'b'.repeat(32) }, maintenanceTable)).status, 409)
  for (const ws of sockets) { try { ws.terminate() } catch {} }
  await mf.dispose(); mf = new Miniflare(options)
  assert.equal((await request('join', guest, '', { expiresAt: Date.now() + 10000 }, maintenanceTable)).status, 409, 'Maintenance survives restart')
  const recoveredOwner = 'c'.repeat(32)
  await ok('maintenance-freeze', '', '', { operationId: recoveredOwner, recover: true }, maintenanceTable)
  assert.equal((await request('maintenance-thaw', '', '', { operationId }, maintenanceTable)).status, 409, 'An interrupted operation cannot thaw after recovery takes ownership')
  assert.equal((await request('join', guest, '', { expiresAt: Date.now() + 10000 }, maintenanceTable)).status, 409, 'Takeover never opens the old table')
  await ok('maintenance-thaw', '', '', { operationId: recoveredOwner }, maintenanceTable)
  assert.equal((await ok('snapshot', owner, maintenanceVisit, undefined, maintenanceTable)).closed, false)
  await ok('maintenance-freeze', '', '', { operationId }, maintenanceTable)
  await ok('maintenance-retire', '', '', { operationId }, maintenanceTable)
  assert.equal((await request('join', guest, '', { expiresAt: Date.now() + 10000 }, maintenanceTable)).status, 409, 'Retired QR cannot restart a visit')
  assert.equal((await request('maintenance-thaw', '', '', { operationId }, maintenanceTable)).status, 409, 'Retired QR cannot be thawed')
  await ok('maintenance-retire', '', '', { operationId }, maintenanceTable)
  console.log('PASS: authenticated sync-only Worker, automatic table join, two-client edits, replay/conflicts, isolation, reconnect, durable checkout, result CAS, additional order, leave/end/generation isolation, expiry and WebSocket Close')
} finally {
  for (const ws of sockets) { try { ws.terminate() } catch {} }
  await mf.dispose(); await rm(persist, { recursive: true, force: true })
}
