export type EntryMode = 'qr' | 'kiosk' | 'staff'

export interface OrderEntryPoint {
  storeName: string
  tableName: string | null
  entryMode: EntryMode
  idleTimeoutSecs: number
  idleWarningSecs: number
  sessionTtlSecs: number
}

export interface MenuCategory {
  id: string
  name: string
}

export interface MenuItem {
  id: string
  name: string
  description: string | null
  price: number
  categoryId: string | null
}

export interface Menu {
  categories: MenuCategory[]
  items: MenuItem[]
}

export interface OrderItem {
  productId: string
  name: string
  quantity: number
  amount: number
}

export interface Order {
  orderId: string
  status: string
  paymentStatus: string
  customerName: string | null
  totalAmount: number
  placedAt: string
  items: OrderItem[]
}

export interface PlaceOrderInput {
  idempotencyKey: string
  customerName?: string
  items: Array<{ productId: string; quantity: number }>
}

export type OrderFlowStep = 'idle' | 'loading' | 'menu' | 'confirm' | 'complete' | 'error'
export type Cart = Record<string, number>

export interface OrderFlowState {
  step: OrderFlowStep
  cart: Cart
  customerName: string
  placedOrder: Order | null
  error: string | null
}

export function initialOrderFlowState(step: OrderFlowStep = 'loading'): OrderFlowState {
  return { step, cart: {}, customerName: '', placedOrder: null, error: null }
}

export function changeQuantity(cart: Cart, productId: string, delta: number): Cart {
  const current = cart[productId] ?? 0
  const next = Math.min(99, Math.max(0, current + Math.trunc(delta)))
  const updated = { ...cart }
  if (next === 0) delete updated[productId]
  else updated[productId] = next
  return updated
}

export function cartLines(cart: Cart, items: MenuItem[]): Array<{ item: MenuItem; quantity: number }> {
  return items
    .filter((item) => (cart[item.id] ?? 0) > 0)
    .map((item) => ({ item, quantity: cart[item.id] }))
}

export function cartCount(cart: Cart): number {
  return Object.values(cart).reduce((sum, quantity) => sum + quantity, 0)
}

export function cartTotal(cart: Cart, items: MenuItem[]): number {
  return cartLines(cart, items).reduce((sum, line) => sum + line.item.price * line.quantity, 0)
}

export function transitionToConfirm(state: OrderFlowState): OrderFlowState {
  if (cartCount(state.cart) === 0) return { ...state, error: '商品を1つ以上選んでください。' }
  return { ...state, step: 'confirm', error: null }
}

export function transitionToComplete(state: OrderFlowState, order: Order): OrderFlowState {
  return { ...state, step: 'complete', cart: {}, placedOrder: order, error: null }
}

export function resetOrderFlow(step: OrderFlowStep = 'idle'): OrderFlowState {
  return initialOrderFlowState(step)
}

export function groupMenuItems(
  menuItems: MenuItem[],
  categories: Array<{ id: string; name: string }>,
): Array<{ id: string; name: string; items: MenuItem[] }> {
  const byCategory = new Map<string, MenuItem[]>()
  for (const item of menuItems) {
    const categoryId = item.categoryId ?? 'other'
    const current = byCategory.get(categoryId) ?? []
    current.push(item)
    byCategory.set(categoryId, current)
  }

  const groups: Array<{ id: string; name: string; items: MenuItem[] }> = []
  for (const category of categories) {
    const items = byCategory.get(category.id)
    if (items && items.length > 0) {
      groups.push({ id: category.id, name: category.name, items })
      byCategory.delete(category.id)
    }
  }
  for (const [id, items] of byCategory) {
    groups.push({ id, name: id === 'other' ? 'その他' : id, items })
  }
  return groups
}
