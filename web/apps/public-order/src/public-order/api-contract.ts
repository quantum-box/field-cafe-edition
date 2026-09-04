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

  return {
    storeName: stringValue(pick(object, 'storeName', 'store_name', 'name'), 'Field Cafe'),
    tableName: nullableString(pick(object, 'tableName', 'table_name')),
    entryMode,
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
      return {
        id: stringValue(pick(product, 'id', 'productId', 'product_id')),
        name: stringValue(pick(product, 'name', 'title')),
        description: nullableString(pick(product, 'description', 'detail')),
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
  for (const part of raw.split(';')) {
    const [name, ...valueParts] = part.trim().split('=')
    if (name !== SESSION_COOKIE_NAME) continue
    const value = valueParts.join('=').trim()
    if (!value || /[;,\s\u0000-\u001f\u007f]/u.test(value)) return null
    return value
  }
  return null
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

/**
 * Forward only the public ordering session cookie.  Upstream is allowed to
 * return other cookies, but the public Worker must never reflect those into a
 * browser response.  The __Host- prefix also requires Secure and Path=/.
 */
export function sanitizeSessionSetCookie(value: string | null): string | null {
  if (!value) return null

  const start = value.indexOf(`${SESSION_COOKIE_NAME}=`)
  if (start < 0) return null
  const candidate = value.slice(start).split(`, ${SESSION_COOKIE_NAME}=`, 1)[0]
  const parts = candidate.split(';').map((part) => part.trim()).filter(Boolean)
  const pair = parts.shift()
  if (!pair || !pair.startsWith(`${SESSION_COOKIE_NAME}=`)) return null

  const cookieValue = pair.slice(`${SESSION_COOKIE_NAME}=`.length)
  if (/[,\s\u0000-\u001f\u007f]/u.test(cookieValue)) return null

  const attributes: string[] = []
  for (const part of parts) {
    const [name, ...rest] = part.split('=')
    const lowerName = name.toLowerCase()
    if (lowerName === 'domain') return null
    if (lowerName === 'path' && rest.join('=') === '/') {
      if (!attributes.includes('Path=/')) attributes.push('Path=/')
      continue
    }
    if (lowerName === 'secure' || lowerName === 'httponly') {
      const normalized = lowerName === 'secure' ? 'Secure' : 'HttpOnly'
      if (!attributes.includes(normalized)) attributes.push(normalized)
      continue
    }
    if (lowerName === 'samesite' && /^(lax|strict)$/iu.test(rest.join('='))) {
      const normalized = rest.join('=').toLowerCase() === 'strict' ? 'SameSite=Strict' : 'SameSite=Lax'
      if (!attributes.some((attribute) => attribute.startsWith('SameSite='))) attributes.push(normalized)
      continue
    }
    if (lowerName === 'max-age' && /^-?\d+$/u.test(rest.join('='))) {
      attributes.push(`Max-Age=${rest.join('=')}`)
      continue
    }
    if (lowerName === 'expires' && rest.length > 0 && !/[;\u0000-\u001f\u007f]/u.test(rest.join('='))) {
      attributes.push(`Expires=${rest.join('=')}`)
    }
  }

  if (!attributes.includes('Path=/')) attributes.unshift('Path=/')
  if (!attributes.includes('Secure')) attributes.push('Secure')
  if (!attributes.includes('HttpOnly')) attributes.push('HttpOnly')
  if (!attributes.some((attribute) => attribute.startsWith('SameSite='))) attributes.push('SameSite=Lax')
  return [pair, ...attributes].join('; ')
}
