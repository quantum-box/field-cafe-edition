import type { Cart, Menu } from '@field-cafe/ordering'

/** Preserve unavailable cart lines so the diner can see and remove them. */
export function reconcileMenu(previous: Menu, latest: Menu, cart: Cart): { menu: Menu; unavailable: boolean } {
  const byId = new Map(latest.items.map(item => [item.id, item]))
  const unavailable = new Set(Object.values(cart)
    .filter(line => byId.get(line.productId)?.orderable === false || !byId.has(line.productId))
    .map(line => line.productId))
  const previousById = new Map(previous.items.map(item => [item.id, item]))
  const missing = [...unavailable].filter(id => !byId.has(id)).map(id => ({
    ...(previousById.get(id) ?? { id, name: '販売終了の商品', description: null, price: 0, categoryId: null }),
    orderable: false,
  }))
  return { menu: { ...latest, items: [...latest.items, ...missing] }, unavailable: unavailable.size > 0 }
}
