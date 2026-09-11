import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Order } from './api-contract'
import { useOrderProgress } from './use-order-progress'
import { getCurrentPublicOrder } from '../server/public-order.functions'
const shared = vi.hoisted(() => ({ snapshot: { order: null as unknown }, error: null, terminated: false }))
vi.mock('./use-shared-order', () => ({ useSharedOrder: () => shared }))
vi.mock('../server/public-order.functions', () => ({ getCurrentPublicOrder: vi.fn() }))
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); shared.snapshot.order = null; shared.terminated = false })
it('keeps existing individual orders on Field polling when synchronization is enabled for new sessions', async () => {
  vi.useFakeTimers()
  const initial = { orderId: 'individual', status: 'placed' } as Order
  vi.mocked(getCurrentPublicOrder).mockResolvedValue({ ...initial, status: 'preparing' })
  const { result, unmount } = renderHook(() => useOrderProgress(initial, false, 'test'))
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  expect(result.current.order?.status).toBe('preparing')
  unmount()
})
it('uses shared state and clears the previous order when the table starts another cart', async () => {
  vi.useFakeTimers()
  shared.snapshot.order = { id: 'shared', status: 'ready', items: [] }
  const { result, rerender, unmount } = renderHook(() => useOrderProgress(null, true, 'test'))
  expect(result.current.order?.status).toBe('ready')
  shared.snapshot = { order: null }
  rerender()
  expect(result.current.order).toBeNull()
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(getCurrentPublicOrder).not.toHaveBeenCalled()
  unmount()
})
it('does not restore the loader order after staff ends the visit', () => {
  shared.terminated = true
  const initial = { orderId: 'previous-visit', status: 'placed' } as Order
  const { result } = renderHook(() => useOrderProgress(initial, true, 'test'))
  expect(result.current.order).toBeNull()
  expect(result.current.terminated).toBe(true)
})
