/**
 * How the counter's queue keeps up without re-reading everything.
 *
 * Field has no push channel for consumer orders, but it answers "what changed
 * since this instant" (`updated_after`, tachyonfield#1139). The queue reads
 * the whole list once, then asks only for changes and folds them in here.
 */
import type { Order } from './api'

export type QueueScope = 'open' | 'all'

export function isClosed(status: string): boolean {
  return status === 'picked_up' || status === 'delivered' || status === 'cancelled'
}

/**
 * The cursor for the next delta read: the latest change seen so far. Field's
 * bound is inclusive at second precision, so the same row can come back once
 * more; merging by id makes that harmless.
 */
export function nextCursor(orders: Order[], previous: string | null = null): string | null {
  let latest = previous
  for (const order of orders) {
    if (order.updatedAt && (!latest || order.updatedAt > latest)) latest = order.updatedAt
  }
  return latest
}

/**
 * Folds changed orders into the list the screen shows. A changed order
 * replaces its earlier self or joins the list; one that has just closed
 * leaves the working queue. Newest placed first, the way the full read
 * arrives.
 */
export function mergeOrderChanges(current: Order[], changes: Order[], scope: QueueScope): Order[] {
  if (changes.length === 0) return current
  const byId = new Map(current.map((order) => [order.orderId, order]))
  for (const change of changes) {
    if (scope === 'open' && isClosed(change.status)) byId.delete(change.orderId)
    else byId.set(change.orderId, change)
  }
  return [...byId.values()].sort((left, right) => right.placedAt.localeCompare(left.placedAt))
}
