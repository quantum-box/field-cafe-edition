import { expect, test } from 'vitest'
import { HttpApiError } from './api'
import { describeOrderError } from './orderErrors'

const names = { pd_cola: 'コーラ' }

test('names the product that is out of stock', () => {
  const error = new HttpApiError(409, '在庫切れの商品があります。', 'out_of_stock', { productId: 'pd_cola', available: 0, requested: 1 })
  expect(describeOrderError(error, names)).toBe('「コーラ」は在庫切れです。カートから外してから注文してください。')
})

test('says how many are left when some stock remains', () => {
  const error = new HttpApiError(409, '在庫が足りない商品があります（残り2点）。', 'out_of_stock', { productId: 'pd_cola', available: 2, requested: 3 })
  expect(describeOrderError(error, names)).toBe('「コーラ」の在庫が足りません（残り2点）。数量を減らしてから注文してください。')
})

test('falls back to the API message when the product is unknown', () => {
  const error = new HttpApiError(409, '在庫切れの商品があります。カートから外してから注文してください。', 'out_of_stock', { available: 0, requested: 1 })
  expect(describeOrderError(error, names)).toBe('在庫切れの商品があります。カートから外してから注文してください。')
})
