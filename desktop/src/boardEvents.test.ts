import { afterEach, expect, it, vi } from 'vitest'
import { signalBoard, watchBoard } from './boardEvents'
import { selectStore, setTokens } from './auth/session'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); setTokens(null) })

it('refreshes on ready and change, reconnects with a fresh ticket and stops on cleanup', async () => {
  vi.useFakeTimers()
  setTokens({ accessToken: 'access', idToken: 'id', expiresAt: Date.now() + 3600_000 })
  selectStore({ id: 'tn_test', name: 'test' })
  const fetch = vi.fn(async () => Response.json({ ticket: 'one-time' }))
  vi.stubGlobal('fetch', fetch)
  const sockets: Socket[] = []
  class Socket {
    onmessage?: (event: { data: string }) => void
    onclose?: () => void
    close = vi.fn()
    constructor(readonly url: string, readonly protocol: string) { sockets.push(this) }
  }
  vi.stubGlobal('WebSocket', Socket)
  const controller = new AbortController(), refresh = vi.fn(), status = vi.fn()
  watchBoard('tn_test', controller.signal, refresh, status)
  await vi.advanceTimersByTimeAsync(0)
  expect(sockets[0].url).toMatch(/^wss:.*\/board\/events$/)
  expect(sockets[0].protocol).toBe('one-time')
  sockets[0].onmessage?.({ data: 'ready' })
  sockets[0].onmessage?.({ data: 'changed' })
  expect(refresh.mock.calls).toEqual([[true], [false]])
  sockets[0].onclose?.()
  expect(status.mock.calls).toEqual([[true], [false]])
  await vi.advanceTimersByTimeAsync(1000)
  expect(fetch).toHaveBeenCalledTimes(2)
  controller.abort()
  expect(sockets[1].close).toHaveBeenCalled()
  sockets[1].onmessage?.({ data: 'changed' })
  expect(refresh).toHaveBeenCalledTimes(2)
})

it('only signals writes and does not include order or item IDs', () => {
  const fetch = vi.fn().mockResolvedValue(new Response())
  vi.stubGlobal('fetch', fetch)
  for (const [path, method] of [['/v1/orders', 'GET'], ['/v1/orders/private/board-served', 'POST'], ['/v1/menu', 'POST'], ['/v1/order-board', 'PUT']]) {
    signalBoard(path, method, 'tn_test', 'Bearer test')
  }
  expect(fetch.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['changed', 'settings'])
  expect(JSON.stringify(fetch.mock.calls)).not.toContain('private')
})
