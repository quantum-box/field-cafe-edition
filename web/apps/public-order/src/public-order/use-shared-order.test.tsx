import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { changeLineQuantity } from '@field-cafe/ordering'
import { useSharedOrder } from './use-shared-order'
class Socket {
  static current: Socket
  constructor() { Socket.current = this }
  static OPEN = 1; static CLOSED = 3; readyState = 1
  onopen: (() => void) | null = null; onmessage: ((e: { data: string }) => void) | null = null
  close() {} send() {}
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })
it('serializes clicks and retries an uncertain operation with the original operation ID', async () => {
  const initial = { revision: 0, cart: {}, pending: false, order: null, members: 1, closed: false }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(initial)).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(Response.json({ ...initial, revision: 1 }))
  vi.stubGlobal('fetch', fetch); vi.stubGlobal('WebSocket', Socket)
  const { result, unmount } = renderHook(() => useSharedOrder(true, 'test'))
  await waitFor(() => expect(result.current.snapshot).not.toBeNull())
  await act(async () => {
    result.current.changeCart(cart => changeLineQuantity(cart, 'coffee', 1))
    result.current.changeCart(cart => changeLineQuantity(cart, 'coffee', 1))
  })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(result.current.retry).not.toBeNull()
  const original = fetch.mock.calls[1][1].body
  await act(async () => result.current.retry?.())
  expect(fetch.mock.calls[2][1].body).toBe(original)
  expect(result.current.retry).toBeNull()
  unmount()
})

it('stops updates and reconnects after the server ends membership', async () => {
  vi.useFakeTimers()
  const initial = { revision: 0, cart: {}, pending: false, order: null, members: 1, closed: false }
  const fetch = vi.fn().mockResolvedValue(Response.json(initial))
  vi.stubGlobal('fetch', fetch); vi.stubGlobal('WebSocket', Socket)
  const { result, unmount } = renderHook(() => useSharedOrder(true, 'test'))
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  await act(async () => { Socket.current.onmessage?.({ data: JSON.stringify({ type: 'session-ended' }) }) })
  expect(result.current.snapshot).toBeNull()
  expect(result.current.error).toContain('利用が終了')
  expect(result.current.terminated).toBe(true)
  await act(async () => {
    result.current.changeCart(cart => changeLineQuantity(cart, 'coffee', 1))
    await vi.advanceTimersByTimeAsync(60_000)
  })
  expect(fetch).toHaveBeenCalledTimes(1)
  unmount(); vi.useRealTimers()
})
it('rejects checkout when another diner changed the cart during availability refresh', async () => {
  const initial = { revision: 0, cart: {}, pending: false, order: null, members: 2, closed: false }
  const fetch = vi.fn().mockResolvedValue(Response.json(initial))
  vi.stubGlobal('fetch', fetch); vi.stubGlobal('WebSocket', Socket)
  const { result, unmount } = renderHook(() => useSharedOrder(true, 'test'))
  await waitFor(() => expect(result.current.snapshot?.revision).toBe(0))
  await act(async () => { Socket.current.onmessage?.({ data: JSON.stringify({ ...initial, revision: 1 }) }) })
  await expect(result.current.checkout('', 0)).rejects.toThrow('カートが変更')
  expect(fetch).toHaveBeenCalledTimes(1)
  unmount()
})
