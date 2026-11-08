import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useOrderAlerts } from './useOrderAlerts'
import type { Order } from './api'
afterEach(() => vi.unstubAllGlobals())
it('ignores the initial backlog and announces new orders only once', () => {
  const one = { orderId: 'one', status: 'placed' } as Order,
    two = { orderId: 'two', status: 'placed' } as Order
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
  view.rerender({ orders: [{ orderId: 'one', status: 'placed' } as Order] })
  expect(start).toHaveBeenCalledOnce()
  view.unmount()
  expect(close).toHaveBeenCalledOnce()
})
