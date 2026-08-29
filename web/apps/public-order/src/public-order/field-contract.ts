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
import type { Menu, Order } from '@field-cafe/ordering'

/** `packages/value_object/src/nano_dollar.rs`: 1 JPY = 1,000,000 nanodollars. */
const NANODOLLARS_PER_JPY = 1_000_000

/** Workers KV refuses a shorter expiry, so nothing may be stored for less. */
export const MIN_SESSION_TTL_SECS = 60

export type OrderBackendName = 'cafe' | 'field'

/**
 * Which ordering backend this deployment talks to.
 *
 * Unset, misspelled, or anything but `field` means the Cafe API: the switch
 * has to be turned on deliberately, and a typo in a Worker variable must not
 * silently move a store's live orders onto an untried path.
 */
export function parseOrderBackend(value: string | undefined | null): OrderBackendName {
  return value?.trim().toLowerCase() === 'field' ? 'field' : 'cafe'
}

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
 * `GET /v1/public/order-sessions/current/menu`.
 *
 * Categories arrive with a `sort_order` the Cafe API used to apply before
 * answering; the board is grouped in that order here instead.  A product's
 * `publication_name` is the storefront-facing name when the ERP name differs,
 * which is the same precedence `src/menu.rs` applies.
 */
export function normalizeFieldMenu(value: unknown): Menu {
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
      const publicationName = nullableString(product.publication_name)
      return {
        id: stringValue(product.id),
        name: publicationName ?? stringValue(product.name),
        description: nullableString(product.description),
        price: Math.max(0, integerValue(product.list_price, 0)),
        categoryId: nullableString(product.category_id),
      }
    })
    .filter((item) => item.id !== '' && item.name !== '')

  return { categories, items }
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
      }
    })
    .filter((item) => item.productId !== '')

  return {
    orderId: stringValue(object.id),
    status: stringValue(object.status, 'placed'),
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
