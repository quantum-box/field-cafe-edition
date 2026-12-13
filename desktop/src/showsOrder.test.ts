import { describe, expect, it } from 'vitest'
import { showsOrder } from './OrderStorePicker'

describe('showsOrder', () => {
  it('shows every order until a store is chosen', () => {
    expect(showsOrder({ storeId: 'sto_a' }, '')).toBe(true)
  })

  it('shows the chosen store and orders without a store, not other stores', () => {
    expect(showsOrder({ storeId: 'sto_a' }, 'sto_a')).toBe(true)
    expect(showsOrder({ storeId: null }, 'sto_a')).toBe(true)
    expect(showsOrder({}, 'sto_a')).toBe(true)
    expect(showsOrder({ storeId: 'sto_b' }, 'sto_a')).toBe(false)
  })
})
