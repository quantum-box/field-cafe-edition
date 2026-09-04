import { describe, expect, it } from 'vitest'

import {
  cartCount,
  cartLines,
  cartTotal,
  changeLineQuantity,
  changeQuantity,
  describeChoices,
  groupMenuItems,
  initialOrderFlowState,
  lineKey,
  orderLines,
  productQuantity,
  removeOneOfProduct,
  selectionError,
  setLineNote,
  toggleOption,
  transitionToComplete,
  transitionToConfirm,
  type ProductSelections,
} from '@field-cafe/ordering'

const items = [
  { id: 'latte', name: 'ラテ', description: null, price: 560, categoryId: 'drink' },
  { id: 'toast', name: 'トースト', description: null, price: 420, categoryId: 'food' },
]

const latteChoices: ProductSelections = {
  variants: [
    { id: 'var_s', name: 'S', priceDelta: -50 },
    { id: 'var_l', name: 'L', priceDelta: 80 },
  ],
  optionGroups: [
    {
      id: 'grp_milk',
      name: 'ミルク',
      selectionType: 'single',
      required: true,
      minSelect: 1,
      maxSelect: 1,
      options: [
        { id: 'opt_cow', name: '牛乳', priceDelta: 0 },
        { id: 'opt_oat', name: 'オーツミルク', priceDelta: 80 },
      ],
    },
    {
      id: 'grp_topping',
      name: 'トッピング',
      selectionType: 'multiple',
      required: false,
      minSelect: 0,
      maxSelect: 2,
      options: [
        { id: 'opt_whip', name: 'ホイップ', priceDelta: 50 },
        { id: 'opt_shot', name: 'ショット追加', priceDelta: 100 },
        { id: 'opt_syrup', name: 'シロップ', priceDelta: 30 },
      ],
    },
  ],
}

describe('order flow state machine', () => {
  it('clamps quantities and removes empty cart lines', () => {
    let cart = changeLineQuantity({}, 'latte', 1)
    cart = changeLineQuantity(cart, 'latte', 200)
    expect(cart[lineKey('latte')].quantity).toBe(99)
    cart = changeLineQuantity(cart, 'latte', -99)
    expect(cart).toEqual({})
  })

  it('keeps a latte with oat milk apart from a plain one', () => {
    let cart = changeLineQuantity({}, 'latte', 1)
    cart = changeLineQuantity(cart, 'latte', 1, { variantId: 'var_l', optionIds: ['opt_oat'] })
    cart = changeLineQuantity(cart, 'latte', 1, { variantId: 'var_l', optionIds: ['opt_oat'] })

    expect(Object.keys(cart)).toHaveLength(2)
    expect(productQuantity(cart, 'latte')).toBe(3)
    // The board's "−" takes from the line added last.
    cart = removeOneOfProduct(cart, 'latte')
    expect(cart[lineKey('latte', { variantId: 'var_l', optionIds: ['opt_oat'] })].quantity).toBe(1)
    expect(cart[lineKey('latte')].quantity).toBe(1)
  })

  it('does not care which order the options were ticked in', () => {
    expect(lineKey('latte', { optionIds: ['opt_whip', 'opt_shot'] })).toBe(
      lineKey('latte', { optionIds: ['opt_shot', 'opt_whip'] }),
    )
  })

  it('prices each line from the menu plus its choices', () => {
    let cart = changeLineQuantity({}, 'latte', 2, { variantId: 'var_l', optionIds: ['opt_oat', 'opt_whip'] })
    cart = changeLineQuantity(cart, 'toast', 1)
    const lines = cartLines(cart, items, { latte: latteChoices })

    expect(lines[0].unitPrice).toBe(560 + 80 + 80 + 50)
    expect(lines[0].amount).toBe(770 * 2)
    expect(describeChoices(lines[0])).toBe('L / オーツミルク / ホイップ')
    expect(cartCount(cart)).toBe(3)
    expect(cartTotal(cart, items, { latte: latteChoices })).toBe(770 * 2 + 420)
  })

  it('never prices a line below zero even with a generous discount', () => {
    const cheap: ProductSelections = {
      variants: [{ id: 'var_free', name: 'サービス', priceDelta: -1000 }],
      optionGroups: [],
    }
    const cart = changeLineQuantity({}, 'toast', 1, { variantId: 'var_free' })
    expect(cartLines(cart, items, { toast: cheap })[0].unitPrice).toBe(0)
  })

  it('sends ids and a trimmed note, never a price', () => {
    let cart = changeLineQuantity({}, 'latte', 1, { variantId: 'var_l', optionIds: ['opt_oat'] })
    const key = lineKey('latte', { variantId: 'var_l', optionIds: ['opt_oat'] })
    cart = setLineNote(cart, key, '  氷少なめ  ')
    cart = changeLineQuantity(cart, 'toast', 2)

    expect(orderLines(cart)).toEqual([
      { productId: 'latte', quantity: 1, variantId: 'var_l', optionIds: ['opt_oat'], note: '氷少なめ' },
      { productId: 'toast', quantity: 2 },
    ])
  })

  it('keeps the note when the quantity changes and caps its length', () => {
    let cart = changeLineQuantity({}, 'toast', 1)
    const key = lineKey('toast')
    cart = setLineNote(cart, key, 'あ'.repeat(300))
    cart = changeQuantity(cart, key, 1)
    expect(cart[key].note).toHaveLength(200)
    expect(cart[key].quantity).toBe(2)
  })

  it('refuses to confirm an empty cart', () => {
    const state = transitionToConfirm(initialOrderFlowState('menu'))
    expect(state.step).toBe('menu')
    expect(state.error).toContain('商品')
  })

  it('moves to complete and clears the cart once an order exists', () => {
    const cart = changeLineQuantity({}, 'latte', 1)
    const state = transitionToComplete(
      { ...initialOrderFlowState('confirm'), cart },
      {
        orderId: 'o1',
        status: 'placed',
        paymentStatus: 'unpaid',
        customerName: null,
        totalAmount: 560,
        placedAt: '2026-09-04T00:00:00Z',
        items: [],
      },
    )
    expect(state.step).toBe('complete')
    expect(state.cart).toEqual({})
  })

  it('groups menu items by category and keeps loose items visible', () => {
    const groups = groupMenuItems(
      [...items, { id: 'soup', name: 'スープ', description: null, price: 380, categoryId: null }],
      [
        { id: 'drink', name: 'ドリンク' },
        { id: 'food', name: 'フード' },
      ],
    )
    expect(groups.map((group) => group.name)).toEqual(['ドリンク', 'フード', 'その他'])
  })
})

describe('choosing on one item', () => {
  it('insists on a variant and a required group, in words', () => {
    expect(selectionError(latteChoices, { variantId: null, optionIds: [] })).toBe(
      'サイズまたは種類を選んでください。',
    )
    expect(selectionError(latteChoices, { variantId: 'var_l', optionIds: [] })).toBe(
      'ミルクを選んでください。',
    )
    expect(selectionError(latteChoices, { variantId: 'var_l', optionIds: ['opt_cow'] })).toBeNull()
  })

  it('caps a multiple-choice group at its maximum', () => {
    expect(
      selectionError(latteChoices, {
        variantId: 'var_s',
        optionIds: ['opt_cow', 'opt_whip', 'opt_shot', 'opt_syrup'],
      }),
    ).toBe('トッピングは2つまで選べます。')
  })

  it('swaps within a single group and toggles within a multiple one', () => {
    let optionIds = toggleOption(latteChoices, [], 'opt_cow')
    optionIds = toggleOption(latteChoices, optionIds, 'opt_oat')
    expect(optionIds).toEqual(['opt_oat'])

    optionIds = toggleOption(latteChoices, optionIds, 'opt_whip')
    optionIds = toggleOption(latteChoices, optionIds, 'opt_shot')
    expect(optionIds).toEqual(['opt_oat', 'opt_whip', 'opt_shot'])

    optionIds = toggleOption(latteChoices, optionIds, 'opt_whip')
    expect(optionIds).toEqual(['opt_oat', 'opt_shot'])

    // An id no group owns changes nothing.
    expect(toggleOption(latteChoices, optionIds, 'opt_unknown')).toEqual(optionIds)
  })
})
