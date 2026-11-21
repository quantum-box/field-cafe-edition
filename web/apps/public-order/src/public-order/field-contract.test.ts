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
  normalizeFieldSelections,
  sessionTtlSeconds,
} from './field-contract'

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

  it('marks an unorderable item outside its sale period, and only that one', () => {
    const now = Date.parse('2026-12-26T00:00:00Z')
    const menu = normalizeFieldMenu({
      categories: [],
      products: {
        items: [
          { id: 'pd_ended', name: '季節のラテ', list_price: 600, orderable: false,
            sale_starts_at: '2026-11-30T15:00:00+00:00', sale_ends_at: '2026-12-25T15:00:00+00:00' },
          { id: 'pd_sold_out', name: 'ブレンド', list_price: 400, orderable: false,
            sale_starts_at: null, sale_ends_at: null },
          { id: 'pd_upcoming', name: '春のタルト', list_price: 700, orderable: false,
            sale_starts_at: '2027-02-28T15:00:00+00:00', sale_ends_at: null },
          { id: 'pd_now', name: '冬のスープ', list_price: 500, orderable: true,
            sale_starts_at: '2026-11-30T15:00:00+00:00', sale_ends_at: '2027-01-31T15:00:00+00:00' },
        ],
      },
    }, now)
    expect(menu.items.map((item) => [item.id, item.outsideSalePeriod ?? false])).toEqual([
      ['pd_ended', true],
      ['pd_sold_out', false],
      ['pd_upcoming', true],
      ['pd_now', false],
    ])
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
      items: [
        {
          productId: 'pd_latte',
          name: 'カフェラテ',
          quantity: 2,
          amount: 1120,
          variantName: null,
          options: [],
          note: null,
        },
      ],
    })
  })

  it('uses the order reference Field gives the customer', () => {
    expect(normalizeFieldOrder({ id: 'co_1', order_number: 'SK-9365b88f974fecba', items: [] }).orderNumber)
      .toBe('SK-9365b88f974fecba')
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

describe("the Field API's selections response", () => {
  it('prices choices in yen, keeps the sign, and orders them for display', () => {
    const selections = normalizeFieldSelections({
      product_id: 'pd_latte',
      variants: [
        { id: 'var_l', code: 'L', name: 'Lサイズ', price_delta_nanodollar: 80_000_000 },
        { id: 'var_s', code: 'S', name: 'Sサイズ', price_delta_nanodollar: -50_000_000 },
      ],
      option_groups: [
        {
          id: 'grp_topping',
          name: 'トッピング',
          selection_type: 'multiple',
          required: false,
          min_select: 0,
          max_select: 2,
          sort_order: 2,
          options: [
            { id: 'opt_whip', name: 'ホイップ', price_delta_nanodollar: 50_000_000, sort_order: 1 },
          ],
        },
        {
          id: 'grp_milk',
          name: 'ミルク',
          selection_type: 'single',
          required: true,
          min_select: 1,
          max_select: 1,
          sort_order: 1,
          options: [
            { id: 'opt_oat', name: 'オーツミルク', price_delta_nanodollar: 80_000_000, sort_order: 2 },
            { id: 'opt_cow', name: '牛乳', price_delta_nanodollar: 0, sort_order: 1 },
          ],
        },
        // A group nothing can be chosen from is not offered.
        { id: 'grp_empty', name: '空', selection_type: 'single', options: [] },
      ],
    })

    expect(selections.variants.map((variant) => [variant.name, variant.priceDelta])).toEqual([
      ['Lサイズ', 80],
      ['Sサイズ', -50],
    ])
    expect(selections.optionGroups.map((group) => group.name)).toEqual(['ミルク', 'トッピング'])
    expect(selections.optionGroups[0]).toMatchObject({
      selectionType: 'single',
      required: true,
      minSelect: 1,
      maxSelect: 1,
    })
    expect(selections.optionGroups[0].options.map((option) => option.name)).toEqual([
      '牛乳',
      'オーツミルク',
    ])
  })

  it('answers an unusable body with no choices rather than throwing', () => {
    expect(normalizeFieldSelections(null)).toEqual({ variants: [], optionGroups: [] })
  })
})

describe("the Field API's order lines with choices", () => {
  it('carries the chosen variant, options and note by name', () => {
    const order = normalizeFieldOrder({
      id: 'cor_2',
      status: 'placed',
      payment_status: 'unpaid',
      total_nanodollar: 720_000_000,
      created_at: '2026-09-04T01:00:00Z',
      items: [
        {
          product_id: 'pd_latte',
          product_name: 'カフェラテ',
          quantity: 1,
          subtotal_nanodollar: 720_000_000,
          variant_id: 'var_l',
          variant_name: 'Lサイズ',
          options: [
            { option_id: 'opt_oat', group_id: 'grp_milk', group_name: 'ミルク', name: 'オーツミルク', price_delta_nanodollar: 80_000_000 },
          ],
          note: '氷少なめ',
        },
        { product_id: 'pd_scone', product_name: 'スコーン', quantity: 1, subtotal_nanodollar: 320_000_000 },
      ],
    })

    expect(order.items[0]).toMatchObject({
      variantName: 'Lサイズ',
      options: ['オーツミルク'],
      note: '氷少なめ',
      amount: 720,
    })
    // A plain line reads back as one.
    expect(order.items[1]).toMatchObject({ variantName: null, options: [], note: null })
  })
})

it('preserves Field stock availability for the QR menu', () => {
  const menu = normalizeFieldMenu({ categories: [], products: { items: [
    { id: 'pd_sold', name: '売切れ商品', list_price: 400, orderable: false },
    { id: 'pd_open', name: '販売中の商品', list_price: 500, orderable: true },
    { id: 'pd_old', name: '旧形式', list_price: 600 },
  ] } })
  expect(menu.items.map(item => item.orderable)).toEqual([false, true, undefined])
})

it('only carries secure hosted checkout links into the public UI', () => {
  expect(normalizeFieldOrder({ id: 'co_test', checkout_url: 'https://checkout.stripe.com/test', items: [] }).checkoutUrl).toBe('https://checkout.stripe.com/test')
  expect(normalizeFieldOrder({ id: 'co_test', checkout_url: 'javascript:alert(1)', items: [] }).checkoutUrl).toBeUndefined()
})

it('keeps public product photos for the QR menu and ignores opaque image ids', () => {
  const menu = normalizeFieldMenu({ categories: [], products: { items: [{ id: 'pd_photo', name: 'ラテ', list_price: 580, image_ids: ['https://field.example/photo', 'img_internal'] }] } })
  expect(menu.items[0].imageUrls).toEqual(['https://field.example/photo'])
})
