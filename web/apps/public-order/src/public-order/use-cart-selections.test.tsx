import { act, renderHook, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { changeLineQuantity, type SelectionsByProduct } from '@field-cafe/ordering'
import { getProductSelections } from '../server/public-order.functions'
import { useCartSelections } from './use-cart-selections'
vi.mock('../server/public-order.functions', () => ({ getProductSelections: vi.fn() }))
afterEach(() => vi.resetAllMocks())
it('blocks pricing until remote choices load and allows explicit retry after a failure', async () => {
  const load = vi.mocked(getProductSelections)
  load.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ variants: [{ id: 'large', name: 'ラージ', priceDelta: 100 }], optionGroups: [] })
  const cart = changeLineQuantity({}, 'coffee', 1, { variantId: 'large', optionIds: [] })
  const { result } = renderHook(() => {
    const [selections, setSelections] = useState<SelectionsByProduct>({})
    return { ...useCartSelections(cart, selections, setSelections), selections }
  })
  expect(result.current.ready).toBe(false)
  await waitFor(() => expect(result.current.error).toBe(true))
  expect(load).toHaveBeenCalledTimes(1)
  await act(async () => result.current.retry())
  await waitFor(() => expect(result.current.ready).toBe(true))
  expect(result.current.selections.coffee?.variants[0].priceDelta).toBe(100)
  expect(result.current.error).toBe(false)
})
it('does not fetch the same product twice when another shared revision arrives', async () => {
  const load = vi.mocked(getProductSelections)
  let resolve!: (value: { variants: []; optionGroups: [] }) => void
  load.mockImplementation(() => new Promise(done => { resolve = done }))
  const { result, rerender } = renderHook(({ quantity }) => {
    const [selections, setSelections] = useState<SelectionsByProduct>({})
    return useCartSelections(changeLineQuantity({}, 'coffee', quantity), selections, setSelections)
  }, { initialProps: { quantity: 1 } })
  rerender({ quantity: 2 })
  expect(load).toHaveBeenCalledTimes(1)
  await act(async () => resolve({ variants: [], optionGroups: [] }))
  expect(result.current.ready).toBe(true)
})
