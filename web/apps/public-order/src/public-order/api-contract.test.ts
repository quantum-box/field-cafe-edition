import { describe, expect, it } from 'vitest'

import { normalizeEntry, normalizeMenu, normalizeOrder } from './api-contract'

describe('public order API contract normalization', () => {
  it('keeps the public ordering status without exposing the store id', () => {
    const entry = normalizeEntry({ store_name: '店舗', ordering_status: 'paused', store_id: 'private' })
    expect(entry.orderingStatus).toBe('paused')
    expect(entry).not.toHaveProperty('store_id')
  })
  it('keeps only display-safe entry point fields', () => {
    expect(
      normalizeEntry({
        storeName: 'Field Cafe',
        tableName: 'テーブル 3',
        entryMode: 'kiosk',
        idleTimeoutSecs: 90,
        idleWarningSecs: 30,
        tenantId: 'must-not-be-exposed',
      }),
    ).toEqual({
      storeName: 'Field Cafe',
      tableName: 'テーブル 3',
      entryMode: 'kiosk',
      idleTimeoutSecs: 90,
      idleWarningSecs: 30,
      sessionTtlSecs: 43200,
    })
  })

  it('normalizes the menu shape used by the shared order flow', () => {
    expect(
      normalizeMenu({
        categories: [{ id: 'drink', name: 'ドリンク' }],
        items: [
          { id: 'pd_latte', name: 'ラテ', description: null, price: 560, categoryId: 'drink' },
          { id: 'ignored', name: '', price: 0 },
        ],
      }),
    ).toEqual({
      categories: [{ id: 'drink', name: 'ドリンク' }],
      items: [{ id: 'pd_latte', name: 'ラテ', description: null, price: 560, categoryId: 'drink' }],
    })
  })
})

it('preserves the official order number from the Cafe gateway', () => {
  expect(normalizeOrder({ orderId: 'co_1', orderNumber: 'SK-9365b88f974fecba' }).orderNumber)
    .toBe('SK-9365b88f974fecba')
})
