import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useOrderAlerts } from './useOrderAlerts'
import type { Order } from './api'
afterEach(() => vi.unstubAllGlobals())
it('ignores the initial backlog and announces new orders only once', () => {
  const one = { orderId: 'one', status: 'placed', items: [] as Order['items'] } as Order,
    two = { orderId: 'two', status: 'placed', items: [] as Order['items'] } as Order
  const view = renderHook(
    ({ orders }) => useOrderAlerts('tenant', orders, true),
    { initialProps: { orders: [one] } },
  )
  expect(view.result.current.message).toBe('')
  view.rerender({ orders: [two, one] })
  expect(view.result.current.message).toContain('1件')
  view.rerender({ orders: [{ ...two, status: 'preparing' }, one] })
  expect(view.result.current.message).toContain('1件')
})
it('announces items added to an order already on the board once', () => {
  const order = (...itemIds: string[]) =>
    ({ orderId: 'one', status: 'preparing', items: itemIds.map((itemId) => ({ itemId })) }) as Order
  const view = renderHook(
    ({ orders }) => useOrderAlerts('tenant', orders, true),
    { initialProps: { orders: [order('latte')] } },
  )
  expect(view.result.current.message).toBe('')
  view.rerender({ orders: [order('latte', 'cake')] })
  expect(view.result.current.message).toBe('1件の注文に品目が追加されました')
})
it('announces a handed-over order that comes back with an item still to be made', () => {
  const handedOver = (orderId: string, servedItemIds: string[]) =>
    ({
      orderId,
      status: 'picked_up',
      servedItemIds,
      items: [{ itemId: 'latte' }, { itemId: 'cake' }],
    }) as unknown as Order
  const view = renderHook(
    ({ orders }) => useOrderAlerts('tenant', orders, true),
    { initialProps: { orders: [] as Order[] } },
  )
  view.rerender({ orders: [handedOver('done', ['latte', 'cake'])] })
  expect(view.result.current.message).toBe('')
  view.rerender({ orders: [handedOver('done', ['latte', 'cake']), handedOver('late', ['latte'])] })
  expect(view.result.current.message).toBe('1件の注文に品目が追加されました')
})
it('unlocks sound only after a user action', async () => {
  const start = vi.fn(),
    stop = vi.fn(),
    close = vi.fn()
  class Audio {
    state = 'running'
    currentTime = 0
    destination = {}
    resume = vi.fn()
    close = close
    createOscillator = () => ({
      connect: vi.fn(),
      frequency: { value: 0 },
      start,
      stop,
    })
    createGain = () => ({
      connect: vi.fn(),
      gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    })
  }
  vi.stubGlobal('AudioContext', Audio)
  const view = renderHook(
    ({ orders }) => useOrderAlerts('tenant', orders, true),
    { initialProps: { orders: [] as Order[] } },
  )
  expect(start).not.toHaveBeenCalled()
  await act(() => view.result.current.toggle())
  view.rerender({ orders: [{ orderId: 'one', status: 'placed', items: [] as Order['items'] } as Order] })
  expect(start).toHaveBeenCalledOnce()
  view.unmount()
  expect(close).toHaveBeenCalledOnce()
})
