import { describe, expect, it } from 'vitest'

import { normalizeEntry, normalizeMenu } from './api-contract'

describe('public order API contract normalization', () => {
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
