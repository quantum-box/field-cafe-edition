import type {
  EntryMode,
  Menu,
  Order,
  OrderEntryPoint,
} from '@field-cafe/ordering'

export type {
  EntryMode,
  Menu,
  MenuCategory,
  MenuItem,
  Order,
  OrderEntryPoint,
  OrderItem,
  PlaceOrderInput,
  PlaceOrderLine,
  ProductSelections,
  SelectionGroup,
  SelectionOption,
  SelectionVariant,
} from '@field-cafe/ordering'

export interface BootstrapData {
  realtime?: boolean
  visitEnded?: boolean
  entry: OrderEntryPoint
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

function numberValue(value: unknown, fallback = 0): number {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : fallback
}

function integerValue(value: unknown, fallback: number): number {
  const number = Math.trunc(numberValue(value, fallback))
  return Number.isSafeInteger(number) ? number : fallback
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function pick(object: JsonObject, ...keys: string[]): unknown {
  for (const key of keys) {
    if (key in object) return object[key]
  }
  return undefined
}

export function normalizeEntry(value: unknown): OrderEntryPoint {
  const outer = objectValue(value)
  const object = objectValue(outer.entry ?? outer.data ?? value)
  const rawMode = stringValue(pick(object, 'entryMode', 'entry_mode', 'mode'), 'qr')
  const entryMode: EntryMode = rawMode === 'kiosk' || rawMode === 'staff' ? rawMode : 'qr'
  const status = pick(object, 'orderingStatus', 'ordering_status')
  const orderingStatus = typeof status === 'string' && ['open', 'paused', 'outside_hours', 'unconfigured', 'unavailable', 'unmanaged'].includes(status)
    ? status as NonNullable<OrderEntryPoint['orderingStatus']> : undefined

  return {
    storeName: stringValue(pick(object, 'storeName', 'store_name', 'name'), 'Field Cafe'),
    tableName: nullableString(pick(object, 'tableName', 'table_name')),
    entryMode,
    ...(orderingStatus ? { orderingStatus } : {}),
    idleTimeoutSecs: Math.max(
      1,
      integerValue(pick(object, 'idleTimeoutSecs', 'idle_timeout_secs'), 90),
    ),
    idleWarningSecs: Math.max(
      1,
      integerValue(pick(object, 'idleWarningSecs', 'idle_warning_secs'), 30),
    ),
    sessionTtlSecs: Math.max(
      1,
      integerValue(pick(object, 'sessionTtlSecs', 'session_ttl_secs'), 12 * 60 * 60),
    ),
  }
}

export function normalizeMenu(value: unknown): Menu {
  const outer = objectValue(value)
  const object = objectValue(outer.menu ?? outer.data ?? value)
  const categories = arrayValue(object.categories)
    .map((category) => {
      const item = objectValue(category)
      return {
        id: stringValue(pick(item, 'id', 'categoryId', 'category_id')),
        name: stringValue(pick(item, 'name', 'title'), 'その他'),
      }
    })
    .filter((category) => category.id !== '')

  const items = arrayValue(object.items)
    .map((item) => {
      const product = objectValue(item)
      const images = pick(product, 'imageUrls', 'image_urls', 'image_ids')
      return {
        id: stringValue(pick(product, 'id', 'productId', 'product_id')),
        name: stringValue(pick(product, 'name', 'title')),
        description: nullableString(pick(product, 'description', 'detail')),
        ...(Array.isArray(images) ? {
          imageUrls: images.filter((url): url is string =>
            typeof url === 'string' && /^https?:\/\//.test(url)),
        } : {}),
        price: Math.max(0, integerValue(pick(product, 'price', 'amount'), 0)),
        categoryId: nullableString(pick(product, 'categoryId', 'category_id')),
      }
    })
    .filter((item) => item.id !== '' && item.name !== '')

  return { categories, items }
}

export function normalizeOrder(value: unknown): Order {
  const outer = objectValue(value)
  const object = objectValue(outer.order ?? outer.data ?? value)
  const items = arrayValue(object.items)
    .map((item) => {
      const line = objectValue(item)
      return {
        productId: stringValue(pick(line, 'productId', 'product_id')),
        name: stringValue(pick(line, 'name', 'productName', 'product_name'), '商品'),
        quantity: Math.max(1, integerValue(line.quantity, 1)),
        amount: Math.max(0, integerValue(pick(line, 'amount', 'subtotal', 'subtotalAmount'), 0)),
        variantName: nullableString(pick(line, 'variantName', 'variant_name')),
        options: arrayValue(line.options)
          .map((option) =>
            typeof option === 'string' ? option : stringValue(objectValue(option).name),
          )
          .filter((name) => name !== ''),
        note: nullableString(line.note),
      }
    })
    .filter((item) => item.productId !== '')

  return {
    orderId: stringValue(pick(object, 'orderId', 'order_id', 'id')),
    ...(nullableString(pick(object, 'orderNumber', 'order_number')) ? { orderNumber: nullableString(pick(object, 'orderNumber', 'order_number')) as string } : {}),
    status: stringValue(object.status, 'placed'),
    paymentStatus: stringValue(pick(object, 'paymentStatus', 'payment_status'), 'unpaid'),
    customerName: nullableString(pick(object, 'customerName', 'customer_name')),
    totalAmount: Math.max(0, integerValue(pick(object, 'totalAmount', 'total_amount'), 0)),
    placedAt: stringValue(pick(object, 'placedAt', 'placed_at', 'createdAt', 'created_at')),
    items,
  }
}

export function formatYen(value: number): string {
  return `${value.toLocaleString('ja-JP')}円`
}

export const SESSION_COOKIE_NAME = '__Host-field_order_session'

/** Read the public ordering session cookie out of a raw `Cookie` header. */
export function readSessionCookie(raw: string | undefined | null): string | null {
  if (!raw) return null
  let result: string | null = null
  for (const part of raw.split(';')) {
    const [name, ...valueParts] = part.trim().split('=')
    if (name !== SESSION_COOKIE_NAME) continue
    const value = valueParts.join('=').trim()
    if (result !== null || !/^[a-f0-9]{32}$/u.test(value)) return null
    result = value
  }
  return result
}

/**
 * Build the browser-facing session cookie.  This is used when the BFF mints
 * the session itself rather than forwarding one an upstream set.  The
 * `__Host-` prefix requires `Secure` and `Path=/` and forbids `Domain`.
 */
export function buildSessionCookie(value: string, maxAgeSecs: number): string {
  const maxAge = Math.max(0, Math.trunc(maxAgeSecs))
  return `${SESSION_COOKIE_NAME}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=Lax`
}

/** Sent when a session ends, so the next customer starts from nothing. */
export const CLEARED_SESSION_COOKIE = buildSessionCookie('', 0)
