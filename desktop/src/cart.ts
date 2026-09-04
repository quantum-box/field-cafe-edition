/**
 * The cart behind the order pad: products with their choices.
 *
 * This mirrors `web/packages/ordering` line for line. The desktop app is its
 * own npm project (it ships inside Tauri), so the two cannot share a package
 * without coupling the Tauri build to the Worker workspace; keeping the same
 * names and rules here is what keeps a latte priced the same on both screens.
 */
import type { MenuEntry, PlaceOrderLine, ProductSelections, SelectionOption, SelectionVariant } from './api'

export interface CartLine {
  productId: string
  quantity: number
  variantId: string | null
  optionIds: string[]
  note: string
}

/** Keyed by product and choices; insertion order is display order. */
export type Cart = Record<string, CartLine>

export type SelectionsByProduct = Record<string, ProductSelections | undefined>

export const NO_SELECTIONS: ProductSelections = { variants: [], optionGroups: [] }
export const MAX_LINE_QUANTITY = 99
export const MAX_NOTE_LENGTH = 200

export interface LineChoice {
  variantId?: string | null
  optionIds?: string[]
}

export function hasChoices(selections: ProductSelections | null | undefined): boolean {
  return !!selections && (selections.variants.length > 0 || selections.optionGroups.length > 0)
}

export function lineKey(productId: string, choice: LineChoice = {}): string {
  const optionIds = [...(choice.optionIds ?? [])].sort()
  return `${productId}|${choice.variantId ?? ''}|${optionIds.join(',')}`
}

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

/** Takes one off the product, from whichever line of it was added last. */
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

export interface PricedLine {
  key: string
  line: CartLine
  item: MenuEntry
  variant: SelectionVariant | null
  options: SelectionOption[]
  unitPrice: number
  amount: number
}

export function describeChoices(line: Pick<PricedLine, 'variant' | 'options'>): string {
  return [line.variant?.name, ...line.options.map((option) => option.name)]
    .filter((name): name is string => !!name)
    .join(' / ')
}

export function cartLines(cart: Cart, items: MenuEntry[], selections: SelectionsByProduct = {}): PricedLine[] {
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
      item.price + (variant?.priceDelta ?? 0) + options.reduce((sum, option) => sum + option.priceDelta, 0),
    )
    lines.push({ key, line, item, variant, options, unitPrice, amount: unitPrice * line.quantity })
  }
  return lines
}

export function cartCount(cart: Cart): number {
  return Object.values(cart).reduce((sum, line) => sum + line.quantity, 0)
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

/** Whether a choice satisfies the product's rules, in words the counter can act on. */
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
      return min === 1 ? `${group.name}を選んでください。` : `${group.name}は${min}つ以上選んでください。`
    }
    const max = group.selectionType === 'single' ? 1 : group.maxSelect
    if (max > 0 && chosen > max) {
      return `${group.name}は${max}つまで選べます。`
    }
  }
  return null
}

/** Toggles one option within its group's rules; a single-choice group swaps. */
export function toggleOption(selections: ProductSelections, optionIds: string[], optionId: string): string[] {
  const group = selections.optionGroups.find((entry) => entry.options.some((option) => option.id === optionId))
  if (!group) return optionIds
  const inGroup = new Set(group.options.map((option) => option.id))
  const others = optionIds.filter((id) => !inGroup.has(id))
  const mine = optionIds.filter((id) => inGroup.has(id))
  if (mine.includes(optionId)) return [...others, ...mine.filter((id) => id !== optionId)]
  if (group.selectionType === 'single') return [...others, optionId]
  return [...others, ...mine, optionId]
}

/** `+80円` / `−50円` / nothing for a free choice. */
export function formatDelta(delta: number): string {
  if (delta === 0) return ''
  const yen = `${Math.abs(delta).toLocaleString('ja-JP')}円`
  return delta > 0 ? `+${yen}` : `−${yen}`
}
