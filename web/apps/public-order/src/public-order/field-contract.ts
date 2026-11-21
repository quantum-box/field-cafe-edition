import { normalizeOrderAppearance } from '../../../../../shared/order-design'
/**
 * The Field API's own public ordering shapes, read into the types the order
 * flow already renders.
 *
 * Field speaks snake_case and prices orders in nanodollars, while this app's
 * screens were written against the Cafe API's camelCase yen. Everything that
 * translates between the two lives here, so the difference stops at this file
 * and `OrderFlow` keeps rendering the same `Menu` and `Order` it always did.
 *
 * Two gaps are deliberate rather than accidental:
 *
 * - Field's `PublicOrderResponse` carries no `customer_name`. The submission
 *   knows the name the diner typed, so `normalizeFieldOrder` accepts it; a
 *   later read of the same order has no way to recover it and reports `null`.
 *   Nothing on screen shows it, so this changes no pixel.
 * - Field prices the menu in whole yen (`list_price`) but the order in
 *   nanodollars. Only the second needs converting.
 */
import type { Menu, Order, ProductSelections, SelectionGroup } from '@field-cafe/ordering'

/** `packages/value_object/src/nano_dollar.rs`: 1 JPY = 1,000,000 nanodollars. */
const NANODOLLARS_PER_JPY = 1_000_000

/** Workers KV refuses a shorter expiry, so nothing may be stored for less. */
export const MIN_SESSION_TTL_SECS = 60

type JsonObject = Record<string, unknown>

function objectValue(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' ? (value as JsonObject) : {}
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function integerValue(value: unknown, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value)
  const truncated = Math.trunc(Number.isFinite(number) ? number : fallback)
  return Number.isSafeInteger(truncated) ? truncated : fallback
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

/** Whole yen, rounded down the same way the Rust gateway does. */
export function yenFromNanodollar(value: unknown): number {
  return Math.max(0, Math.trunc(integerValue(value, 0) / NANODOLLARS_PER_JPY))
}

/**
 * Field publishes a product's sale period (期間限定メニュー) next to
 * `orderable`. When an item cannot be ordered and now is outside that period,
 * the board says 「販売期間外」 rather than 「売切れ」.  The period is
 * `[sale_starts_at, sale_ends_at)` in UTC.
 */
function outsideSalePeriod(startsAt: unknown, endsAt: unknown, now: number): boolean {
  const start = typeof startsAt === 'string' ? Date.parse(startsAt) : NaN
  const end = typeof endsAt === 'string' ? Date.parse(endsAt) : NaN
  return (!Number.isNaN(start) && now < start) || (!Number.isNaN(end) && end <= now)
}

/**
 * `GET /v1/public/order-sessions/current/menu`.
 *
 * Categories arrive with a `sort_order` the Cafe API used to apply before
 * answering; the board is grouped in that order here instead.  A product's
 * `publication_name` is the storefront-facing name when the ERP name differs,
 * which is the same precedence `src/menu.rs` applies.
 */
export function normalizeFieldMenu(value: unknown, now: number = Date.now()): Menu {
  const object = objectValue(value)

  const categories = arrayValue(object.categories)
    .map((entry) => {
      const category = objectValue(entry)
      return {
        id: stringValue(category.id),
        name: stringValue(category.name, 'その他'),
        sortOrder: integerValue(category.sort_order, 0),
      }
    })
    .filter((category) => category.id !== '')
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map(({ id, name }) => ({ id, name }))

  const items = arrayValue(objectValue(object.products).items)
    .map((entry) => {
      const product = objectValue(entry)
      const images = product.image_ids
      const publicationName = nullableString(product.publication_name)
      return {
        id: stringValue(product.id),
        name: publicationName ?? stringValue(product.name),
        description: nullableString(product.description),
        ...(Array.isArray(images) ? {
          imageUrls: images.filter((url): url is string =>
            typeof url === 'string' && /^https?:\/\//.test(url)),
        } : {}),
        price: Math.max(0, integerValue(product.list_price, 0)),
        categoryId: nullableString(product.category_id),
        ...(typeof product.orderable === 'boolean' ? { orderable: product.orderable } : {}),
        ...(product.orderable === false && outsideSalePeriod(product.sale_starts_at, product.sale_ends_at, now)
          ? { outsideSalePeriod: true }
          : {}),
      }
    })
    .filter((item) => item.id !== '' && item.name !== '')

  return { categories, items, ...(object.appearance ? { appearance: normalizeOrderAppearance(object.appearance) } : {}) }
}

/**
 * `GET …/current/menu/products/{id}/selections`.
 *
 * Field prices choices in nanodollars (`price_delta_nanodollar`) and lists
 * them in storage order; the sheet gets whole yen in display order. Negative
 * deltas are allowed — a smaller size can cost less — so only the sign of
 * the final unit price is clamped, in `cartLines`.
 */
export function normalizeFieldSelections(value: unknown): ProductSelections {
  const object = objectValue(value)

  const variants = arrayValue(object.variants)
    .map((entry) => {
      const variant = objectValue(entry)
      return {
        id: stringValue(variant.id),
        name: stringValue(variant.name),
        priceDelta: signedYenFromNanodollar(variant.price_delta_nanodollar),
      }
    })
    .filter((variant) => variant.id !== '' && variant.name !== '')

  const optionGroups: SelectionGroup[] = arrayValue(object.option_groups)
    .map((entry) => {
      const group = objectValue(entry)
      const options = arrayValue(group.options)
        .map((optionEntry) => {
          const option = objectValue(optionEntry)
          return {
            id: stringValue(option.id),
            name: stringValue(option.name),
            priceDelta: signedYenFromNanodollar(option.price_delta_nanodollar),
            sortOrder: integerValue(option.sort_order, 0),
          }
        })
        .filter((option) => option.id !== '' && option.name !== '')
        .sort((left, right) => left.sortOrder - right.sortOrder)
        .map(({ id, name, priceDelta }) => ({ id, name, priceDelta }))
      const selectionType: SelectionGroup['selectionType'] =
        stringValue(group.selection_type) === 'multiple' ? 'multiple' : 'single'
      return {
        id: stringValue(group.id),
        name: stringValue(group.name),
        selectionType,
        required: group.required === true,
        minSelect: Math.max(0, integerValue(group.min_select, 0)),
        maxSelect: Math.max(0, integerValue(group.max_select, 0)),
        sortOrder: integerValue(group.sort_order, 0),
        options,
      }
    })
    .filter((group) => group.id !== '' && group.name !== '' && group.options.length > 0)
    .sort((left, right) => left.sortOrder - right.sortOrder)
    .map(({ sortOrder: _sortOrder, ...group }) => group)

  return { variants, optionGroups }
}

/** A price delta keeps its sign; only totals are clamped at zero. */
function signedYenFromNanodollar(value: unknown): number {
  return Math.trunc(integerValue(value, 0) / NANODOLLARS_PER_JPY)
}

/**
 * `POST …/current/orders` and `GET …/current/order`.
 *
 * `customerName` is only known on the way in; see the note at the top of this
 * file for why a read cannot recover it.
 */
export function normalizeFieldOrder(value: unknown, customerName?: string | null): Order {
  const object = objectValue(value)

  const items = arrayValue(object.items)
    .map((entry) => {
      const line = objectValue(entry)
      return {
        productId: stringValue(line.product_id),
        name: stringValue(line.product_name, '商品'),
        quantity: Math.max(1, integerValue(line.quantity, 1)),
        amount: yenFromNanodollar(line.subtotal_nanodollar),
        variantName: nullableString(line.variant_name),
        // `PublicSelectedOptionResponse`: the kitchen reads names.
        options: arrayValue(line.options)
          .map((option) => stringValue(objectValue(option).name))
          .filter((name) => name !== ''),
        note: nullableString(line.note),
      }
    })
    .filter((item) => item.productId !== '')

  return {
    orderId: stringValue(object.id),
    ...(nullableString(object.order_number) ? { orderNumber: nullableString(object.order_number) as string } : {}),
    status: stringValue(object.status, 'placed'),
    ...(typeof object.checkout_url === 'string' && object.checkout_url.startsWith('https://') ? { checkoutUrl: object.checkout_url } : {}),
    paymentStatus: stringValue(object.payment_status, 'unpaid'),
    customerName: nullableString(customerName),
    totalAmount: yenFromNanodollar(object.total_nanodollar),
    placedAt: stringValue(object.created_at),
    items,
  }
}

/**
 * How long the BFF should hold a session, and how long the browser cookie
 * beside it should live.
 *
 * Field's `expires_at` is authoritative; the entry point's advertised TTL is
 * only a fallback for an answer without a usable timestamp. The floor is KV's,
 * not a policy: an already-expired session still has to be storable long
 * enough for the next request to find it and be told it is over.
 */
export function sessionTtlSeconds(
  expiresAt: string,
  fallbackSecs: number,
  nowMs: number = Date.now(),
): number {
  const parsed = Date.parse(expiresAt)
  const remaining = Number.isFinite(parsed) ? Math.round((parsed - nowMs) / 1000) : fallbackSecs
  return Math.max(MIN_SESSION_TTL_SECS, Math.trunc(remaining))
}
