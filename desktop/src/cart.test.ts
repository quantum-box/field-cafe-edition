import { describe, expect, test } from 'vitest'
import type { ProductSelections } from './api'
import {
  cartLines,
  changeLineQuantity,
  describeChoices,
  lineKey,
  orderLines,
  productQuantity,
  removeOneOfProduct,
  selectionError,
  setLineNote,
  toggleOption,
} from './cart'

const items = [
  { id: 'pd_latte', name: 'カフェラテ', description: null, price: 560, categoryId: 'cat_drink' },
  { id: 'pd_toast', name: 'トースト', description: null, price: 420, categoryId: 'cat_food' },
]

const latte: ProductSelections = {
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
      id: 'grp_top',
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

describe('the cart behind the order pad', () => {
  test('keeps a latte with oat milk apart from a plain one', () => {
    let cart = changeLineQuantity({}, 'pd_latte', 1)
    cart = changeLineQuantity(cart, 'pd_latte', 2, { variantId: 'var_l', optionIds: ['opt_oat'] })

    expect(Object.keys(cart)).toHaveLength(2)
    expect(productQuantity(cart, 'pd_latte')).toBe(3)
    cart = removeOneOfProduct(cart, 'pd_latte')
    expect(cart[lineKey('pd_latte', { variantId: 'var_l', optionIds: ['opt_oat'] })].quantity).toBe(1)
  })

  test('prices a line from the menu plus its choices, never below zero', () => {
    let cart = changeLineQuantity({}, 'pd_latte', 2, { variantId: 'var_l', optionIds: ['opt_oat', 'opt_whip'] })
    cart = changeLineQuantity(cart, 'pd_toast', 1)
    const lines = cartLines(cart, items, { pd_latte: latte })

    expect(lines[0].unitPrice).toBe(770)
    expect(lines[0].amount).toBe(1540)
    expect(describeChoices(lines[0])).toBe('L / オーツミルク / ホイップ')
    expect(lines[1].amount).toBe(420)

    const free: ProductSelections = { variants: [{ id: 'v', name: '無料', priceDelta: -1000 }], optionGroups: [] }
    const cheap = changeLineQuantity({}, 'pd_toast', 1, { variantId: 'v' })
    expect(cartLines(cheap, items, { pd_toast: free })[0].unitPrice).toBe(0)
  })

  test('sends ids and a trimmed note, never a price', () => {
    let cart = changeLineQuantity({}, 'pd_latte', 1, { variantId: 'var_l', optionIds: ['opt_oat'] })
    cart = setLineNote(cart, lineKey('pd_latte', { variantId: 'var_l', optionIds: ['opt_oat'] }), ' 氷少なめ ')
    cart = changeLineQuantity(cart, 'pd_toast', 2)

    expect(orderLines(cart)).toEqual([
      { productId: 'pd_latte', quantity: 1, variantId: 'var_l', optionIds: ['opt_oat'], note: '氷少なめ' },
      { productId: 'pd_toast', quantity: 2 },
    ])
  })

  test('explains what is still missing before the order is sent', () => {
    expect(selectionError(latte, { variantId: null, optionIds: [] })).toBe('サイズまたは種類を選んでください。')
    expect(selectionError(latte, { variantId: 'var_s', optionIds: [] })).toBe('ミルクを選んでください。')
    expect(
      selectionError(latte, { variantId: 'var_s', optionIds: ['opt_cow', 'opt_whip', 'opt_shot', 'opt_syrup'] }),
    ).toBe('トッピングは2つまで選べます。')
    expect(selectionError(latte, { variantId: 'var_s', optionIds: ['opt_cow'] })).toBeNull()
  })

  test('swaps within a single group and toggles within a multiple one', () => {
    let optionIds = toggleOption(latte, ['opt_cow'], 'opt_oat')
    expect(optionIds).toEqual(['opt_oat'])
    optionIds = toggleOption(latte, optionIds, 'opt_whip')
    optionIds = toggleOption(latte, optionIds, 'opt_whip')
    expect(optionIds).toEqual(['opt_oat'])
  })
})
