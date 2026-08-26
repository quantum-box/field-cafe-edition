import { describe, expect, it } from 'vitest'

import {
  cartCount,
  cartLines,
  cartTotal,
  changeQuantity,
  groupMenuItems,
  initialOrderFlowState,
  transitionToComplete,
  transitionToConfirm,
} from '@field-cafe/ordering'

const items = [
  { id: 'latte', name: 'ラテ', description: null, price: 560, categoryId: 'drink' },
  { id: 'toast', name: 'トースト', description: null, price: 420, categoryId: 'food' },
]

describe('order flow state machine', () => {
  it('clamps quantities and removes empty cart lines', () => {
    let cart = changeQuantity({}, 'latte', 1)
    cart = changeQuantity(cart, 'latte', 200)
    expect(cart).toEqual({ latte: 99 })
    cart = changeQuantity(cart, 'latte', -99)
    expect(cart).toEqual({})
  })

  it('calculates count and total from menu prices', () => {
    const cart = { latte: 2, toast: 1 }
    expect(cartCount(cart)).toBe(3)
    expect(cartTotal(cart, items)).toBe(1540)
    expect(cartLines(cart, items).map((line) => line.item.id)).toEqual(['latte', 'toast'])
  })

  it('does not enter confirmation with an empty cart', () => {
    const state = transitionToConfirm(initialOrderFlowState('menu'))
    expect(state.step).toBe('menu')
    expect(state.error).toContain('商品')
  })

  it('clears the cart only after a placed order is received', () => {
    const state = transitionToComplete(
      { ...initialOrderFlowState('confirm'), cart: { latte: 1 } },
      {
        orderId: 'co_12345678',
        status: 'placed',
        paymentStatus: 'unpaid',
        customerName: null,
        totalAmount: 560,
        placedAt: '2026-08-26T00:00:00Z',
        items: [{ productId: 'latte', name: 'ラテ', quantity: 1, amount: 560 }],
      },
    )
    expect(state.step).toBe('complete')
    expect(state.cart).toEqual({})
    expect(state.placedOrder?.orderId).toBe('co_12345678')
  })

  it('keeps category order and puts uncategorized items last', () => {
    expect(
      groupMenuItems(
        [...items, { id: 'soup', name: 'スープ', description: null, price: 380, categoryId: null }],
        [{ id: 'food', name: 'フード' }, { id: 'drink', name: 'ドリンク' }],
      ).map((group) => group.name),
    ).toEqual(['フード', 'ドリンク', 'その他'])
  })
})
