export type EntryMode = 'qr' | 'kiosk' | 'staff'

export interface OrderEntryPoint {
  storeName: string
  tableName: string | null
  entryMode: EntryMode
  idleTimeoutSecs: number
  idleWarningSecs: number
  sessionTtlSecs: number
  orderingStatus?: 'open' | 'paused' | 'outside_hours' | 'unconfigured' | 'unavailable' | 'unmanaged'
}

export interface MenuCategory {
  id: string
  name: string
}

export interface MenuItem {
  imageUrls?: string[]
  id: string
  name: string
  description: string | null
  price: number
  categoryId: string | null
  /** Explicit false means the current stock cannot be ordered. */
  orderable?: boolean
  /** True when the item is unorderable because now is outside its sale period (期間限定). */
  outsideSalePeriod?: boolean
}

export interface Menu {
  appearance?: { layout: 'cards' | 'list' | 'categories' | 'large'; palette: 'standard' | 'warm' | 'forest' | 'blue' }
  categories: MenuCategory[]
  items: MenuItem[]
}

/** A size or kind of one product. `priceDelta` is whole yen on top of the list price. */
export interface SelectionVariant {
  id: string
  name: string
  priceDelta: number
}

export interface SelectionOption {
  id: string
  name: string
  priceDelta: number
}

/** A named set of choices on a product, e.g. "ミルク" or "トッピング". */
export interface SelectionGroup {
  id: string
  name: string
  selectionType: 'single' | 'multiple'
  required: boolean
  minSelect: number
  maxSelect: number
  options: SelectionOption[]
}

/**
 * Everything a guest can choose on one product. Prices live here, so the
 * screen can add them up; the order sends back ids only and Field prices it
 * again from the same catalogue.
 */
export interface ProductSelections {
  variants: SelectionVariant[]
  optionGroups: SelectionGroup[]
}

export const NO_SELECTIONS: ProductSelections = { variants: [], optionGroups: [] }

export function hasChoices(selections: ProductSelections | null | undefined): boolean {
  return !!selections && (selections.variants.length > 0 || selections.optionGroups.length > 0)
}

export interface OrderItem {
  productId: string
  name: string
  quantity: number
  amount: number
  variantName: string | null
  options: string[]
  note: string | null
}

export interface Order {
  orderId: string
  orderNumber?: string
  status: string
  paymentStatus: string
  checkoutUrl?: string | null
  customerName: string | null
  totalAmount: number
  placedAt: string
  items: OrderItem[]
}

export interface PlaceOrderLine {
  productId: string
  quantity: number
  variantId?: string
  optionIds?: string[]
  note?: string
}

export interface PlaceOrderInput {
  idempotencyKey: string
  paymentMethod?: 'in_store' | 'online'
  customerName?: string
  items: PlaceOrderLine[]
}

export type OrderFlowStep = 'idle' | 'loading' | 'menu' | 'confirm' | 'complete' | 'error'

/** One line in the cart: a product with a particular set of choices. */
export interface CartLine {
  productId: string
  quantity: number
  variantId: string | null
  optionIds: string[]
  note: string
}

/**
 * Keyed by product and choices, so a latte with oat milk and a latte without
 * are two lines with their own quantities. Insertion order is display order.
 */
export type Cart = Record<string, CartLine>

export interface OrderFlowState {
  step: OrderFlowStep
  cart: Cart
  customerName: string
  placedOrder: Order | null
  error: string | null
}

export const MAX_LINE_QUANTITY = 99
export const MAX_NOTE_LENGTH = 200

export function initialOrderFlowState(step: OrderFlowStep = 'loading'): OrderFlowState {
  return { step, cart: {}, customerName: '', placedOrder: null, error: null }
}

export interface LineChoice {
  variantId?: string | null
  optionIds?: string[]
}

/** Stable identity of a product-with-choices, independent of option order. */
export function lineKey(productId: string, choice: LineChoice = {}): string {
  const optionIds = [...(choice.optionIds ?? [])].sort()
  return `${productId}|${choice.variantId ?? ''}|${optionIds.join(',')}`
}

/**
 * Adds `delta` to the line for this product and choice, creating it on the
 * way up and dropping it at zero. Quantities are clamped so a stuck button
 * cannot order a hundred of anything.
 */
export function changeLineQuantity(
  cart: Cart,
  productId: string,
  delta: number,
  choice: LineChoice = {},
): Cart {
  const key = lineKey(productId, choice)
  const current = cart[key]?.quantity ?? 0
  const next = Math.min(MAX_LINE_QUANTITY, Math.max(0, current + Math.trunc(delta)))
  const updated = { ...cart }
  if (next === 0) {
    delete updated[key]
    return updated
  }
  updated[key] = {
    productId,
    variantId: choice.variantId ?? null,
    optionIds: [...(choice.optionIds ?? [])],
    note: cart[key]?.note ?? '',
    quantity: next,
  }
  return updated
}

/** Same as `changeLineQuantity`, for a line the cart already has. */
export function changeQuantity(cart: Cart, key: string, delta: number): Cart {
  const line = cart[key]
  if (!line) return cart
  return changeLineQuantity(cart, line.productId, delta, line)
}

export function setLineNote(cart: Cart, key: string, note: string): Cart {
  const line = cart[key]
  if (!line) return cart
  return { ...cart, [key]: { ...line, note: note.slice(0, MAX_NOTE_LENGTH) } }
}

/**
 * Takes one off the product, whichever line of it was added last. The menu
 * board shows a single count per product; the confirm step is where lines
 * are told apart.
 */
export function removeOneOfProduct(cart: Cart, productId: string): Cart {
  const keys = Object.keys(cart).filter((key) => cart[key].productId === productId)
  const last = keys[keys.length - 1]
  return last ? changeQuantity(cart, last, -1) : cart
}

export function productQuantity(cart: Cart, productId: string): number {
  return Object.values(cart)
    .filter((line) => line.productId === productId)
    .reduce((sum, line) => sum + line.quantity, 0)
}

export type SelectionsByProduct = Record<string, ProductSelections | undefined>

export interface PricedLine {
  key: string
  line: CartLine
  item: MenuItem
  variant: SelectionVariant | null
  options: SelectionOption[]
  /** Whole yen for one, choices included. */
  unitPrice: number
  amount: number
}

/** Names the choices on a line the way a ticket would: `L / オーツミルク`. */
export function describeChoices(line: Pick<PricedLine, 'variant' | 'options'>): string {
  return [line.variant?.name, ...line.options.map((option) => option.name)]
    .filter((name): name is string => !!name)
    .join(' / ')
}

export function cartLines(
  cart: Cart,
  items: MenuItem[],
  selections: SelectionsByProduct = {},
): PricedLine[] {
  const byId = new Map(items.map((item) => [item.id, item]))
  const lines: PricedLine[] = []
  for (const [key, line] of Object.entries(cart)) {
    const item = byId.get(line.productId)
    if (!item || line.quantity <= 0) continue
    const choices = selections[line.productId] ?? NO_SELECTIONS
    const variant = choices.variants.find((entry) => entry.id === line.variantId) ?? null
    const options = choices.optionGroups
      .flatMap((group) => group.options)
      .filter((option) => line.optionIds.includes(option.id))
    const unitPrice = Math.max(
      0,
      item.price +
        (variant?.priceDelta ?? 0) +
        options.reduce((sum, option) => sum + option.priceDelta, 0),
    )
    lines.push({ key, line, item, variant, options, unitPrice, amount: unitPrice * line.quantity })
  }
  return lines
}

export function cartCount(cart: Cart): number {
  return Object.values(cart).reduce((sum, line) => sum + line.quantity, 0)
}

export function cartTotal(
  cart: Cart,
  items: MenuItem[],
  selections: SelectionsByProduct = {},
): number {
  return cartLines(cart, items, selections).reduce((sum, line) => sum + line.amount, 0)
}

/** What the cart sends: ids and notes, never prices. */
export function orderLines(cart: Cart): PlaceOrderLine[] {
  return Object.values(cart)
    .filter((line) => line.quantity > 0)
    .map((line) => {
      const note = line.note.trim()
      return {
        productId: line.productId,
        quantity: line.quantity,
        ...(line.variantId ? { variantId: line.variantId } : {}),
        ...(line.optionIds.length > 0 ? { optionIds: [...line.optionIds] } : {}),
        ...(note ? { note } : {}),
      }
    })
}

/**
 * Whether a choice satisfies the product's rules, in words a guest can act
 * on. Field checks the same rules again; this only spares the round trip.
 */
export function selectionError(
  selections: ProductSelections,
  choice: { variantId: string | null; optionIds: string[] },
): string | null {
  if (selections.variants.length > 0 && !choice.variantId) {
    return 'サイズまたは種類を選んでください。'
  }
  for (const group of selections.optionGroups) {
    const chosen = group.options.filter((option) => choice.optionIds.includes(option.id)).length
    const min = group.required ? Math.max(1, group.minSelect) : group.minSelect
    if (chosen < min) {
      return min === 1
        ? `${group.name}を選んでください。`
        : `${group.name}は${min}つ以上選んでください。`
    }
    const max = group.selectionType === 'single' ? 1 : group.maxSelect
    if (max > 0 && chosen > max) {
      return `${group.name}は${max}つまで選べます。`
    }
  }
  return null
}

/** Toggles one option within its group's rules; a single-choice group swaps. */
export function toggleOption(
  selections: ProductSelections,
  optionIds: string[],
  optionId: string,
): string[] {
  const group = selections.optionGroups.find((entry) =>
    entry.options.some((option) => option.id === optionId),
  )
  if (!group) return optionIds
  const inGroup = new Set(group.options.map((option) => option.id))
  const others = optionIds.filter((id) => !inGroup.has(id))
  const mine = optionIds.filter((id) => inGroup.has(id))
  if (mine.includes(optionId)) return [...others, ...mine.filter((id) => id !== optionId)]
  if (group.selectionType === 'single') return [...others, optionId]
  return [...others, ...mine, optionId]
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
