import { describe, expect, it } from 'vitest'

import {
  normalizeEntry,
  buildSessionCookie,
  readSessionCookie,
  CLEARED_SESSION_COOKIE,
} from './api-contract'
import {
  normalizeFieldMenu,
  normalizeFieldOrder,
  parseOrderBackend,
  sessionTtlSeconds,
} from './field-contract'

describe('ordering backend selection', () => {
  it('needs the switch to be thrown deliberately', () => {
    expect(parseOrderBackend('field')).toBe('field')
    expect(parseOrderBackend(' FIELD ')).toBe('field')
    // A typo must not move a store's live orders onto the untried path.
    expect(parseOrderBackend('feild')).toBe('cafe')
    expect(parseOrderBackend(undefined)).toBe('cafe')
    expect(parseOrderBackend('')).toBe('cafe')
  })
})

describe("the Field API's entry point response", () => {
  it('reads the snake_case shape the Field API answers with', () => {
    expect(
      normalizeEntry({
        store_name: 'Field Cafe',
        table_name: '12番テーブル',
        entry_mode: 'kiosk',
        idle_timeout_secs: 90,
        idle_warning_secs: 30,
        session_ttl_secs: 43200,
      }),
    ).toEqual({
      storeName: 'Field Cafe',
      tableName: '12番テーブル',
      entryMode: 'kiosk',
      idleTimeoutSecs: 90,
      idleWarningSecs: 30,
      sessionTtlSecs: 43200,
    })
  })
})

describe("the Field API's menu response", () => {
  const response = {
    categories: [
      { id: 'cat_food', name: 'フード', slug: 'food', sort_order: 2, parent_id: null },
      { id: 'cat_drink', name: 'ドリンク', slug: 'drink', sort_order: 1, parent_id: null },
      { id: '', name: '名前のないカテゴリ', sort_order: 0 },
    ],
    products: {
      items: [
        {
          id: 'pd_latte',
          name: 'カフェラテ (ERP)',
          publication_name: 'カフェラテ',
          description: 'エスプレッソとミルク',
          list_price: 560,
          category_id: 'cat_drink',
        },
        { id: 'pd_scone', name: 'スコーン', list_price: 320, category_id: 'cat_food' },
        { id: '', name: '不完全な商品', list_price: 100 },
      ],
      limit: 50,
      offset: 0,
      has_more: false,
    },
  }

  it('groups the board in the order the categories are sorted in', () => {
    // The Cafe API sorted by sort_order before answering; the board must not
    // change shape just because a different server assembled it.
    expect(normalizeFieldMenu(response).categories).toEqual([
      { id: 'cat_drink', name: 'ドリンク' },
      { id: 'cat_food', name: 'フード' },
    ])
  })

  it('prefers the storefront name and prices in whole yen', () => {
    expect(normalizeFieldMenu(response).items).toEqual([
      {
        id: 'pd_latte',
        name: 'カフェラテ',
        description: 'エスプレッソとミルク',
        price: 560,
        categoryId: 'cat_drink',
      },
      {
        id: 'pd_scone',
        name: 'スコーン',
        description: null,
        price: 320,
        categoryId: 'cat_food',
      },
    ])
  })

  it('answers an unusable body with an empty board rather than throwing', () => {
    expect(normalizeFieldMenu(null)).toEqual({ categories: [], items: [] })
  })
})

describe("the Field API's order response", () => {
  const response = {
    id: 'cor_01j9',
    status: 'placed',
    payment_status: 'unpaid',
    fulfillment_method: 'dine_in',
    table_number: '12',
    items: [
      {
        id: 'coi_1',
        product_id: 'pd_latte',
        product_name: 'カフェラテ',
        quantity: 2,
        unit_price_nanodollar: 560_000_000,
        subtotal_nanodollar: 1_120_000_000,
      },
      { id: 'coi_2', product_id: '', product_name: '欠けた明細', quantity: 1 },
    ],
    subtotal_nanodollar: 1_120_000_000,
    total_nanodollar: 1_120_000_000,
    created_at: '2026-08-28T02:00:00+00:00',
  }

  it('converts nanodollars to the yen the screens print', () => {
    expect(normalizeFieldOrder(response, 'やまだ')).toEqual({
      orderId: 'cor_01j9',
      status: 'placed',
      paymentStatus: 'unpaid',
      customerName: 'やまだ',
      totalAmount: 1120,
      placedAt: '2026-08-28T02:00:00+00:00',
      items: [{ productId: 'pd_latte', name: 'カフェラテ', quantity: 2, amount: 1120 }],
    })
  })

  it('reports no calling name when reading an order back', () => {
    // Field's public order response carries no customer_name, and a later read
    // has no way to recover the one the diner typed.
    expect(normalizeFieldOrder(response).customerName).toBeNull()
  })
})

describe('the session the BFF hands the browser', () => {
  it("takes its lifetime from Field's expiry, never below the KV floor", () => {
    const now = Date.parse('2026-08-28T00:00:00Z')
    expect(sessionTtlSeconds('2026-08-28T12:00:00Z', 60, now)).toBe(43200)
    // An expiry already in the past still has to satisfy KV's 60s minimum.
    expect(sessionTtlSeconds('2026-08-27T23:00:00Z', 43200, now)).toBe(60)
    expect(sessionTtlSeconds('not a timestamp', 3600, now)).toBe(3600)
  })

  it('carries nothing but an opaque id, under host-only attributes', () => {
    const cookie = buildSessionCookie('0123456789abcdef0123456789abcdef', 43200)

    expect(cookie).toBe(
      '__Host-field_order_session=0123456789abcdef0123456789abcdef; Max-Age=43200; Path=/; Secure; HttpOnly; SameSite=Lax',
    )
    expect(cookie).not.toContain('Domain=')
    expect(readSessionCookie(`a=1; ${cookie.split(';')[0]}; b=2`)).toBe(
      '0123456789abcdef0123456789abcdef',
    )
    expect(readSessionCookie('other=1')).toBeNull()
    expect(readSessionCookie(undefined)).toBeNull()
  })

  it('ends by emptying the same cookie', () => {
    expect(CLEARED_SESSION_COOKIE).toContain('__Host-field_order_session=;')
    expect(CLEARED_SESSION_COOKIE).toContain('Max-Age=0')
  })
})
