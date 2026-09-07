import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Order } from './api-contract'
import { useOrderStatus } from './use-order-status'

afterEach(() => { vi.useRealTimers() })

it('refreshes the order, retains it on network failure, and stops on unmount', async () => {
  vi.useFakeTimers()
  const placed = { orderId: 'test-order', status: 'placed' } as Order
  const ready = { ...placed, status: 'ready' }
  const fetchOrder = vi.fn().mockResolvedValueOnce(ready).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(ready)
  const { result, unmount } = renderHook(() => useOrderStatus(placed, fetchOrder))
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  expect(result.current.order?.status).toBe('ready')
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  expect(result.current.order).toBe(ready)
  expect(result.current.error).toContain('再試行')
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  expect(result.current.error).toBeNull()
  unmount()
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  expect(fetchOrder).toHaveBeenCalledTimes(3)
})

it('does not overlap a slow request', async () => {
  vi.useFakeTimers()
  const fetchOrder = vi.fn(() => new Promise<Order | null>(() => {}))
  const { unmount } = renderHook(() => useOrderStatus(null, fetchOrder))
  await act(() => vi.advanceTimersByTimeAsync(60_000))
  expect(fetchOrder).toHaveBeenCalledTimes(1)
  unmount()
})
