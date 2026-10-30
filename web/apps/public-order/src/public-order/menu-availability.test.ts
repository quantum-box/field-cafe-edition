import { expect, it } from 'vitest'
import { changeLineQuantity, type Menu } from '@field-cafe/ordering'
import { reconcileMenu } from './menu-availability'

const old: Menu = { categories: [], items: [
  { id: 'coffee', name: 'Coffee', price: 100, description: null, categoryId: null },
  { id: 'cake', name: 'Cake', price: 200, description: null, categoryId: null },
] }
it('retains removed products in the cart as unavailable', () => {
  const cart = changeLineQuantity({}, 'coffee', 1)
  const result = reconcileMenu(old, { ...old, items: [old.items[1]] }, cart)
  expect(result.unavailable).toBe(true)
  expect(result.menu.items.find(item => item.id === 'coffee')?.orderable).toBe(false)
})
it('recognizes newly sold-out items without rejecting an available cart', () => {
  const cart = changeLineQuantity({}, 'coffee', 1)
  expect(reconcileMenu(old, old, cart).unavailable).toBe(false)
  expect(reconcileMenu(old, { ...old, items: [{ ...old.items[0], orderable: false }] }, cart).unavailable).toBe(true)
})

it('keeps a shared cart item removable even when neither menu contains it', () => {
  const cart = changeLineQuantity({}, 'unknown', 1)
  const result = reconcileMenu(old, old, cart)
  expect(result.unavailable).toBe(true)
  expect(result.menu.items.find(item => item.id === 'unknown')).toMatchObject({ name: '販売終了の商品', orderable: false })
})
