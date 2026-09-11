// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { proxyOrderRequest } from './bff-proxy'
afterEach(() => vi.unstubAllGlobals())
it('rejects cross-origin mutation and websocket connections before contacting the BFF', async () => {
  const fetch = vi.fn(); vi.stubGlobal('fetch', fetch)
  for (const init of [{ method: 'POST' }, { headers: { Upgrade: 'websocket', Origin: 'https://other.test' } }]) {
    expect((await proxyOrderRequest(new Request('https://cafe.test/api/order/group', init), 'https://bff.test')).status).toBe(403)
  }
  expect(fetch).not.toHaveBeenCalled()
})
it('forwards only the session cookie and the fixed public path, preserving the WebSocket response', async () => {
  const response = new Response('test')
  const fetch = vi.fn().mockResolvedValue(response); vi.stubGlobal('fetch', fetch)
  const result = await proxyOrderRequest(new Request('https://cafe.test/api/order/group/events', { headers: {
    Origin: 'https://cafe.test', Upgrade: 'websocket', Cookie: 'private=secret; __Host-field_order_session=a; __Host-field_order_session=b', Authorization: 'secret', 'X-Order-Member': 'forged',
  } }), 'https://bff.test')
  expect(result).toBe(response)
  const [url, init] = fetch.mock.calls[0]
  expect(url.toString()).toBe('https://bff.test/v1/group/events')
  expect(init.headers.get('Cookie')).toBe('__Host-field_order_session=a; __Host-field_order_session=b')
  expect(init.headers.has('Authorization')).toBe(false)
  expect(init.headers.has('X-Order-Member')).toBe(false)
})
