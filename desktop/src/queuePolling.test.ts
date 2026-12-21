import { describe, expect, test } from 'vitest'
import type { Order } from './api'
import { isClosed, mergeOrderChanges, nextCursor } from './queuePolling'

function order(orderId: string, status: string, placedAt: string, updatedAt = placedAt): Order {
  return {
    orderId,
    status,
    paymentStatus: 'unpaid',
    channel: 'self',
    tableNumber: null,
    customerName: null,
    totalAmount: 560,
    placedAt,
    updatedAt,
    items: [],
  }
}

describe('polling the queue for changes', () => {
  test('the cursor is the latest change seen, and never moves backwards', () => {
    const orders = [
      order('co_a', 'placed', '2026-09-04T01:00:00Z', '2026-09-04T01:05:00Z'),
      order('co_b', 'placed', '2026-09-04T01:02:00Z'),
    ]
    expect(nextCursor(orders)).toBe('2026-09-04T01:05:00Z')
    expect(nextCursor([order('co_c', 'placed', '2026-09-04T00:00:00Z')], '2026-09-04T01:05:00Z')).toBe(
      '2026-09-04T01:05:00Z',
    )
    expect(nextCursor([])).toBeNull()
  })

  test('retries a full read when a checklist could not be attached', () => {
    const missed = { ...order('co_a', 'ready', '2026-09-04T01:02:00Z'), servingUnavailable: true }
    expect(nextCursor([missed], '2026-09-04T01:00:00Z')).toBeNull()
  })

  test('a changed order replaces itself, a new one joins, a finished one leaves', () => {
    const current = [
      order('co_b', 'placed', '2026-09-04T01:02:00Z'),
      order('co_a', 'preparing', '2026-09-04T01:00:00Z'),
    ]
    const merged = mergeOrderChanges(
      current,
      [
        order('co_a', 'ready', '2026-09-04T01:00:00Z', '2026-09-04T01:06:00Z'),
        order('co_b', 'picked_up', '2026-09-04T01:02:00Z', '2026-09-04T01:07:00Z'),
        order('co_c', 'placed', '2026-09-04T01:08:00Z'),
      ],
      'open',
    )

    expect(merged.map((entry) => [entry.orderId, entry.status])).toEqual([
      ['co_c', 'placed'],
      ['co_a', 'ready'],
    ])
  })

  test('items added after handover bring the order back until they are served', () => {
    const items = ['oi_1', 'oi_2'].map((itemId) => ({ itemId, productId: itemId, name: itemId, variantName: null, quantity: 1, amount: 500, options: [], note: null }))
    const handedOver = (servedItemIds: string[]) => ({
      ...order('co_a', 'picked_up', '2026-09-04T01:00:00Z'),
      items,
      servedItemIds,
    })

    expect(isClosed(handedOver(['oi_1']))).toBe(false)
    expect(isClosed(handedOver(['oi_1', 'oi_2']))).toBe(true)
    expect(mergeOrderChanges([], [handedOver(['oi_1'])], 'open')).toHaveLength(1)
  })

  test('the full view keeps finished orders and the same row twice is harmless', () => {
    const current = [order('co_a', 'ready', '2026-09-04T01:00:00Z')]
    const done = order('co_a', 'picked_up', '2026-09-04T01:00:00Z', '2026-09-04T01:09:00Z')
    const merged = mergeOrderChanges(current, [done, done], 'all')

    expect(merged).toHaveLength(1)
    expect(merged[0].status).toBe('picked_up')
    expect(mergeOrderChanges(current, [], 'open')).toBe(current)
  })
})
