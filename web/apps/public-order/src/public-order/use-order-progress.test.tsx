import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Order } from './api-contract'
import { useOrderProgress } from './use-order-progress'
import { getCurrentPublicOrder } from '../server/public-order.functions'
const shared = vi.hoisted(() => ({ snapshot: { order: null as unknown }, error: null }))
vi.mock('./use-shared-order', () => ({ useSharedOrder: () => shared }))
vi.mock('../server/public-order.functions', () => ({ getCurrentPublicOrder: vi.fn() }))
afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); shared.snapshot.order = null })
it('keeps adopted orders updating until an order arrives through the shared snapshot', async () => {
  vi.useFakeTimers()
  const initial = { orderId: 'adopted', status: 'placed' } as Order
  vi.mocked(getCurrentPublicOrder).mockResolvedValue({ ...initial, status: 'preparing' })
  const { result, rerender, unmount } = renderHook(() => useOrderProgress(initial, true, 'test'))
  await act(() => vi.advanceTimersByTimeAsync(15_000))
  expect(result.current.order?.status).toBe('preparing')
  shared.snapshot = { order: { id: 'adopted', status: 'ready', items: [] } }
  rerender()
  expect(result.current.order?.status).toBe('ready')
  await act(() => vi.advanceTimersByTimeAsync(30_000))
  expect(getCurrentPublicOrder).toHaveBeenCalledTimes(1)
  unmount()
})
