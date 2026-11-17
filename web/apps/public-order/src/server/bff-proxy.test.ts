// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { proxyOrderRequest } from './bff-proxy'
const mocks = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('cloudflare:workers', () => ({ env: {
  ORDER_BFF_BASE_URL: 'https://sync.test', ORDER_SYNC_SECRET: 'fixture-only-server-secret-0123456789',
} }))
vi.mock('./session-store', async original => ({ ...await original<typeof import('./session-store')>(), readSession: mocks.read }))
const id = '1'.repeat(32), table = 'a'.repeat(64), visit = 'b'.repeat(32)
const session = { token: 'private-field-token', expiresAt: '2999-01-01T00:00:00Z', sync: { tableId: table, visitId: visit } }
beforeEach(() => { vi.resetAllMocks(); mocks.read.mockResolvedValue(session) })
afterEach(() => vi.unstubAllGlobals())

it('rejects cross-origin mutation and websocket connections before contacting the BFF', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  for (const init of [{ method: 'POST' }, { headers: { Upgrade: 'websocket', Origin: 'https://other.test' } }]) {
    expect((await proxyOrderRequest(new Request('https://cafe.test/api/order/group', init))).status).toBe(403)
  }
  expect(fetch).not.toHaveBeenCalled()
})
it('accepts only the public production origin when the platform forwards to its Worker host', async () => {
  const worker = 'https://fieldcafe.quantum-box.workers.dev/api/order/group/cart'
  for (const origin of ['https://evil.test', 'https://fieldcafe.txcloud.app.evil.test']) {
    expect((await proxyOrderRequest(new Request(worker, { method: 'POST', headers: { Origin: origin } }))).status).toBe(403)
  }
  const accepted = await proxyOrderRequest(new Request(worker, { method: 'POST', headers: { Origin: 'https://fieldcafe.txcloud.app' } }))
  expect(accepted.status).toBe(401) // Passed origin validation; no session cookie was supplied.
  const otherWorker = await proxyOrderRequest(new Request('https://other.workers.dev/api/order/group/cart', {
    method: 'POST', headers: { Origin: 'https://fieldcafe.txcloud.app' },
  }))
  expect(otherWorker.status).toBe(403)
})
it('authenticates the server and replaces forged headers with verified membership, never forwarding Field credentials', async () => {
  const response = new Response('test')
  const fetch = vi.fn().mockResolvedValue(response); vi.stubGlobal('fetch', fetch)
  const result = await proxyOrderRequest(new Request('https://cafe.test/api/order/group/events', { headers: {
    Origin: 'https://cafe.test', Upgrade: 'websocket', Cookie: `private=secret; __Host-field_order_session=${id}`,
    Authorization: 'forged-secret', 'X-Order-Member': 'forged', 'X-Order-Visit': 'forged',
  } }))
  expect(result).toBe(response)
  const [url, init] = fetch.mock.calls[0]
  expect(url.toString()).toBe(`https://sync.test/internal/tables/${table}/events`)
  expect(init.headers.has('Cookie')).toBe(false)
  expect(init.headers.get('Authorization')).toBe('Bearer fixture-only-server-secret-0123456789')
  expect(init.headers.get('X-Order-Member')).toMatch(/^[a-f0-9]{64}$/u)
  expect(init.headers.get('X-Order-Visit')).toBe(visit)
  expect(JSON.stringify([...init.headers])).not.toContain('private-field-token')
})
it.each(['/checkout-result', '/checkout-rejected', '/end', '/inspect', '/invite', '/join', '/../internal'])('does not expose privileged or retired route %s', async path => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  const result = await proxyOrderRequest(new Request(`https://cafe.test/api/order/group${path}`, {
    method: 'POST', headers: { Origin: 'https://cafe.test' },
  }))
  expect(result.status).toBe(404)
  expect(fetch).not.toHaveBeenCalled()
})
it('rejects duplicate cookies and a browser-supplied session reference', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  expect((await proxyOrderRequest(new Request('https://cafe.test/api/order/group', { headers: {
    Cookie: `__Host-field_order_session=${id}; __Host-field_order_session=${id}`,
  } }))).status).toBe(401)
  expect((await proxyOrderRequest(new Request('https://cafe.test/api/order/group/checkout', {
    method: 'POST', headers: { Origin: 'https://cafe.test', 'Content-Type': 'application/json', Cookie: `__Host-field_order_session=${id}` },
    body: JSON.stringify({ revision: 1, sessionRef: 'attacker' }),
  }))).status).toBe(400)
  expect(fetch).not.toHaveBeenCalled()
})
