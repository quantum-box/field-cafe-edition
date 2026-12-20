// Run after npm --prefix web run build. Exercise the actual Worker export and SQLite DO.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { WebSocket } from 'ws'

const root = new URL('../dist/server/', import.meta.url)
const origin = 'https://console.test'
const mf = new Miniflare(convertV4MiniflareOptions({
  name: 'board-test',
  compatibilityDate: '2026-08-26', compatibilityFlags: ['nodejs_compat'],
  modules: ['index.js', ...readdirSync(new URL('assets/', root)).filter(x => x.endsWith('.js')).map(x => 'assets/' + x)]
    .map(file => ({ type: 'ESModule', path: fileURLToPath(new URL(file, root)) })),
  durableObjects: { ORDER_BOARDS: { className: 'OrderBoard', useSQLite: true } },
  bindings: { ORDER_STAFF_ORIGINS: origin, ORDER_BFF_BASE_URL: 'https://sync.test', FIELD_CAFE_API_BASE_URL: 'https://staff.txcloud.app' },
  serviceBindings: {
    TXCLOUD_PROXY: async request => {
      const tenant = request.headers.get('x-operator-id')
      if (request.url !== 'https://staff.txcloud.app/v1/order-board' ||
          request.headers.get('Authorization') !== 'Bearer test-' + tenant) return new Response(null, { status: 403 })
      return Response.json({ stages: [] })
    },
  },
}))
const sockets = []
const post = (tenant, action, extra = {}) => mf.dispatchFetch('https://worker.test/api/order-staff/board/' + action, {
  method: 'POST', headers: { Origin: origin, Authorization: 'Bearer test-' + tenant, 'x-operator-id': tenant, ...extra },
})
async function connect(tenant) {
  const result = await post(tenant, 'ticket')
  assert.equal(result.status, 200)
  const { ticket } = await result.json()
  const url = new URL('/api/order-staff/board/events', await mf.ready)
  url.protocol = 'ws:'
  const socket = new WebSocket(url, ticket, { origin })
  sockets.push(socket)
  const messages = []
  socket.on('message', data => messages.push(data.toString()))
  await once(socket, 'message', { signal: AbortSignal.timeout(5000) })
  assert.deepEqual(messages, ['ready'])
  const replay = new WebSocket(url, ticket, { origin })
  await assert.rejects(once(replay, 'open', { signal: AbortSignal.timeout(5000) }), /403/)
  return { messages, socket }
}
try {
  assert.equal((await post('tn_a', 'ticket', { Origin: 'https://other.test' })).status, 403)
  assert.equal((await post('tn_b', 'ticket', { Authorization: 'Bearer test-tn_a' })).status, 403)
  const a = await connect('tn_a'), b = await connect('tn_a'), other = await connect('tn_b')
  assert.equal((await post('tn_a', 'changed', { Authorization: 'Bearer test-tn_b' })).status, 403)
  for (const event of ['changed', 'settings']) {
    const delivery = Promise.all([a, b].map(({ socket }) => once(socket, 'message', { signal: AbortSignal.timeout(5000) })))
    assert.equal((await post('tn_a', event)).status, 204)
    await delivery
  }
  assert.deepEqual(a.messages, ['ready', 'changed', 'settings'])
  assert.deepEqual(a.messages, b.messages)
  assert.deepEqual(other.messages, ['ready'])
  console.log('PASS: single-use tickets, two subscribers, isolated tenant, order and settings invalidations')
} finally {
  sockets.forEach(socket => socket.close())
  await mf.dispose()
}
