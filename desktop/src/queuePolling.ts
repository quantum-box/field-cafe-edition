/**
 * How the counter's queue keeps up without re-reading everything.
 *
 * On a board notification or periodic check, Field answers "what changed
 * since this instant" (`updated_after`, tachyonfield#1139). The queue reads
 * the whole list once, then asks only for changes and folds them in here.
 */
import type { Order } from './api'

export type QueueScope = 'open' | 'all'

/**
 * お渡しのあとで足した品目を、まだ出していない注文か。お渡しのときにあった品目は、Field が
 * すべて「出した」として返す。だから、残る品目はあとから足したもの。
 */
export function hasLateItems(order: Pick<Order, 'status' | 'items' | 'servedItemIds'>): boolean {
  return (
    order.status === 'picked_up' &&
    order.items.some((item) => item.itemId && !order.servedItemIds?.includes(item.itemId))
  )
}

export function isClosed(order: Pick<Order, 'status' | 'items' | 'servedItemIds'>): boolean {
  return ['picked_up', 'delivered', 'cancelled'].includes(order.status) && !hasLateItems(order)
}

/** セットのある注文は一緒に頼んだ単品も含めて数える。単品だけなら従来どおり一括でお渡しできる。 */
export function remainingForHandover(order: Pick<Order, 'items' | 'servingParts' | 'servedItemIds'>): number {
  const sets = order.servingParts ?? {}
  if (!Object.values(sets).some(parts => parts.length > 1)) return 0
  return order.items.reduce((count, { itemId }) => {
    if (!itemId) return count
    const parts = sets[itemId]
    if (parts?.length) return count + parts.filter(part => !part.served).length
    return order.servedItemIds?.includes(itemId) ? count : count + 1
  }, 0)
}

/**
 * The cursor for the next delta read: the latest change seen so far. Field's
 * bound is inclusive at second precision, so the same row can come back once
 * more; merging by id makes that harmless.
 */
export function nextCursor(orders: Order[], previous: string | null = null): string | null {
  // 提供状況を取得できなかった注文は、次の読み取りで必ず取り直す。
  if (orders.some(order => order.servingUnavailable)) return null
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
    if (scope === 'open' && isClosed(change)) byId.delete(change.orderId)
    else byId.set(change.orderId, change)
  }
  return [...byId.values()].sort((left, right) => right.placedAt.localeCompare(left.placedAt))
}
