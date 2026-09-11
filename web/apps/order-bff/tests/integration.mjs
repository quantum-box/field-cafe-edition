import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'

// Runs the compiled Rust/Wasm in workerd with a deterministic, local Field fixture.
const publicToken = 'test-qr-token-01234567890123456789'
const orders = new Map(), submissions = []
let uncertain = false, sessionLifetime = 3600_000
const upstream = createServer(async (req, res) => {
  const token = req.headers.authorization?.replace('OrderSession ', '')
  const reply = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
  if (req.url === '/v1/public/order-sessions') return reply(201, { session_token: crypto.randomUUID(), expires_at: new Date(Date.now() + sessionLifetime).toISOString(), entry_point: {} })
  if (req.url.endsWith('/current/order')) return reply(orders.has(token) ? 200 : 404, orders.get(token) ?? { message: 'No order' })
  if (req.url.endsWith('/current/orders')) {
    let body = ''; for await (const chunk of req) body += chunk
    submissions.push({ key: req.headers['idempotency-key'], body })
    await new Promise(resolve => setTimeout(resolve, 80))
    if (!orders.has(token)) orders.set(token, { id: crypto.randomUUID(), status: 'placed', items: JSON.parse(body).items })
    if (uncertain) { uncertain = false; return reply(503, { message: 'Response lost' }) }
    return reply(200, orders.get(token))
  }
  reply(200, {})
})
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
const persist = await mkdtemp(join(tmpdir(), 'field-cafe-bff-test-'))
const options = convertV4MiniflareOptions({ name: 'order-bff',
  resourcePersistencePath: join(persist, 'shared'), isolatedResourcePersistencePath: join(persist, 'isolated'),
  modules: [
    { type: 'ESModule', path: fileURLToPath(new URL('../build/index.js', import.meta.url)) },
    { type: 'CompiledWasm', path: fileURLToPath(new URL('../build/index_bg.wasm', import.meta.url)) },
  ],
  compatibilityDate: '2026-09-01', compatibilityFlags: ['nodejs_compat'],
  durableObjects: { ORDER_GROUPS: { className: 'OrderGroup', useSQLite: true } },
  kvNamespaces: ['PUBLIC_ORDER_SESSIONS'],
  bindings: { TACHYON_FIELD_API_BASE_URL: `http://127.0.0.1:${upstream.address().port}`, PUBLIC_ORDER_ORIGINS: 'https://cafe.test' },
})
let mf = new Miniflare(options)
const sockets = []
const request = (path, cookie, body, headers = {}) => mf.dispatchFetch(`https://bff.test/v1${path}`, {
  method: body === undefined ? 'GET' : 'POST', headers: { Origin: 'https://cafe.test', ...(cookie ? { Cookie: cookie } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
})
async function ok(path, cookie, body) { const r = await request(path, cookie, body); assert.equal(r.status, 200, `${path}: ${await r.clone().text()}`); return r.json() }
async function session() { const r = await request('/sessions', null, { publicToken }); assert.equal(r.status, 200); const text = await r.text(); assert(!text.includes('session_token')); return r.headers.get('set-cookie').split(';')[0] }
async function socket(cookie) {
  const url = new URL('/v1/group/events', await mf.ready); url.protocol = 'ws:'
  const ws = new WebSocket(url, { headers: { Cookie: cookie, Origin: 'https://cafe.test' } })
  const messages = []
  ws.on('message', data => {
    const message = JSON.parse(data.toString()); messages.push(message)
    if (message.type === 'session-ended') ws.close()
  })
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject) })
  sockets.push(ws)
  return { ws, messages }
}
async function until(predicate, timeoutMs = 5000) {
  const deadline = performance.now() + timeoutMs
  while (performance.now() < deadline) { if (predicate()) return; await new Promise(r => setTimeout(r, 50)) }
  assert.fail(`Timed out waiting for broadcast after ${timeoutMs}ms`)
}
const line = { productId: 'test-coffee', variantId: null, optionIds: [], quantity: 1, note: '' }
const op = (id, revision = 0) => ({ operationId: id, revision, line, delta: 1, note: null })
try {
  const owner = await session(), stranger = await session()
  await ok('/group', owner)
  const invite = (await ok('/group/invite', owner, {})).invite
  assert.equal((await request('/group/join', null, { invite, publicToken: 'different-qr-token-01234567890123456789' })).status, 403)
  const join = await request('/group/join', null, { invite, publicToken }); assert.equal(join.status, 200)
  const guest = join.headers.get('set-cookie').split(';')[0]
  const a = await socket(owner), b = await socket(guest)
  await Promise.all([ok('/group/cart', owner, op('operation-owner')), ok('/group/cart', guest, op('operation-guest'))])
  await until(() => a.messages.some(s => s.cart['test-coffee||']?.quantity === 2) && b.messages.some(s => s.cart['test-coffee||']?.quantity === 2))
  await ok('/group/cart', guest, op('operation-guest'))
  let snapshot = await ok('/group', owner); assert.equal(snapshot.cart['test-coffee||'].quantity, 2)
  assert.equal(Object.keys((await ok('/group', stranger)).cart).length, 0)
  assert.equal((await request('/group/cart', owner, { ...op('operation-guest'), delta: 2 })).status, 409)
  assert.equal((await request('/group/cart', owner, { ...op('operation-note'), delta: 0, note: 'stale' })).status, 409)
  assert.equal((await request('/group/cart', owner, op('operation-origin'), { Origin: 'https://evil.test' })).status, 403)
  assert.equal((await request('/group', `${owner}; ${owner}`)).status, 401)
  b.ws.close(); const reconnected = await socket(guest)
  await until(() => reconnected.messages.some(s => s.cart['test-coffee||']?.quantity === 2))
  const results = await Promise.all([request('/group/checkout', owner, { revision: snapshot.revision }), request('/group/checkout', guest, { revision: snapshot.revision })])
  assert(results.every(r => [200, 409].includes(r.status)))
  assert.equal(submissions.length, 1)
  await until(() => a.messages.some(s => s.order?.id) && reconnected.messages.some(s => s.order?.id))
  const placed = await ok('/group/checkout', guest, { revision: 0 }); assert(placed.id)
  assert.equal(submissions.length, 1)
  const order = [...orders.values()][0]; order.status = 'ready'
  a.ws.send('snapshot')
  // Field status polling runs every 5s; allow two intervals plus scheduling/HTTP.
  await until(() => a.messages.some(s => s.order?.status === 'ready'), 15_000)
  const kv = await mf.getKVNamespace('PUBLIC_ORDER_SESSIONS')
  const mappingKey = 'public-order-session:' + guest.split('=')[1]
  const staleMapping = await kv.get(mappingKey)
  await ok('/session/reset', guest, {})
  // Simulate an eventually-consistent KV read after revocation. DO membership is authoritative.
  await kv.put(mappingKey, staleMapping)
  assert.equal((await request('/group', guest)).status, 401)
  assert.equal((await ok('/session?publicToken=' + publicToken, guest)).active, false)
  assert.equal((await ok('/group', owner)).members, 1)
  // An uncertain POST can be retried only with the same persisted key and body.
  const retryClient = await session(); await ok('/group/cart', retryClient, op('operation-retry'))
  uncertain = true
  assert.equal((await request('/group/checkout', retryClient, { revision: 1 })).status, 503)
  for (const ws of sockets) { try { ws.terminate() } catch {} }
  await mf.dispose()
  mf = new Miniflare(options)
  assert.equal((await ok('/group', retryClient)).pending, true)
  assert.equal((await ok('/group', owner)).order.id, placed.id)
  await ok('/group/checkout', retryClient, { revision: 999, customerName: 'ignored on retry' })
  assert.deepEqual(submissions.at(-1), submissions.at(-2))
  sessionLifetime = 1200
  const expiring = await session(), expiredSocket = await socket(expiring)
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal((await request('/group', expiring)).status, 401)
  await until(() => expiredSocket.messages.some(m => m.type === 'session-ended'))
  // Miniflare 5's HTTP proxy can defer TCP FIN even after both Close frames.
  // Assert the actual server Close frame, then release this test client's transport.
  await until(() => expiredSocket.ws._closeFrameReceived)
  assert.equal(expiredSocket.ws._closeCode, 1008)
  expiredSocket.ws.terminate()
  console.log('PASS: two-client WebSocket sync, concurrent deltas, replay/conflicts, isolation, reconnect, single checkout, status broadcast, revocation with stale KV, runtime restart, uncertain retry, expired session/socket')
} finally {
  for (const ws of sockets) { try { ws.terminate() } catch {} }
  await mf.dispose(); await new Promise(resolve => upstream.close(resolve)); await rm(persist, { recursive: true, force: true })
}
