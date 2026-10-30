import type { Cart, Menu } from '@field-cafe/ordering'

/** Preserve unavailable cart lines so the diner can see and remove them. */
export function reconcileMenu(previous: Menu, latest: Menu, cart: Cart): { menu: Menu; unavailable: boolean } {
  const byId = new Map(latest.items.map(item => [item.id, item]))
  const unavailable = new Set(Object.values(cart)
    .filter(line => byId.get(line.productId)?.orderable === false || !byId.has(line.productId))
    .map(line => line.productId))
  const missing = previous.items.filter(item => !byId.has(item.id) && unavailable.has(item.id))
    .map(item => ({ ...item, orderable: false }))
  return { menu: { ...latest, items: [...latest.items, ...missing] }, unavailable: unavailable.size > 0 }
}
