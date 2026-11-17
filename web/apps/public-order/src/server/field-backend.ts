import { onlinePaymentReturn } from './payment-return'
/**
 * The Field API backend (PLT-3972 / PLT-3994).
 *
 * Everything the Cafe API used to own for a public order — the entry point,
 * the guest session, the idempotency record — is Field's now, and this Worker
 * is the BFF the design doc draws: it terminates the browser's `__Host-`
 * cookie and holds the Field session token on the server side.
 *
 *     browser ──__Host-field_order_session──▶ this Worker ──OrderSession──▶ Field
 *
 * The order body is deliberately tiny. Field's `PlacePublicOrderRequest` is
 * `deny_unknown_fields`, so sending `table_number` or `sales_channel_detail`
 * is a 400, not an ignored field: the store, the seat, the entry mode and the
 * fulfillment method are all resolved from the token behind the QR. That is
 * the whole point of the move — none of them can be talked into changing from
 * the browser, and no store bearer sits behind this route to be stolen.
 */
import { getRequestHeader, setResponseHeader } from '@tanstack/react-start/server'

import {
  buildSessionCookie,
  CLEARED_SESSION_COOKIE,
  normalizeEntry,
  readSessionCookie,
  type Menu,
  type Order,
  type OrderEntryPoint,
  type PlaceOrderInput,
  type ProductSelections,
} from '../public-order/api-contract'
import {
  normalizeFieldMenu,
  normalizeFieldOrder,
  normalizeFieldSelections,
} from '../public-order/field-contract'
import type { OrderingBackend, StartedSession } from './ordering-backend'
import { deleteSession, hashPublicToken, newSessionId, readSession, writeSession, type StoredSession } from './session-store'
import { PublicOrderApiError } from './upstream'
import { fieldRequest as call, prepareFieldSession } from './field-client'

/**
 * The same 401 Field answers with, raised before the round trip when this
 * Worker can already see there is no session to present.
 */
function noSession(): PublicOrderApiError {
  return new PublicOrderApiError(
    401,
    'no_session',
    '注文セッションがありません。QRコードから注文を開始してください。',
  )
}

export interface FieldSessionContext { id: string; stored: StoredSession }
export interface FieldBackend extends OrderingBackend { context(): Promise<FieldSessionContext> }

export function fieldOrderingBackend(
  sessionStarted?: (context: FieldSessionContext, entry: OrderEntryPoint) => Promise<void>,
): FieldBackend {
  let current: FieldSessionContext | null = null
  async function context(): Promise<FieldSessionContext> {
    if (current) return current
    const id = readSessionCookie(getRequestHeader('Cookie'))
    const stored = id ? await readSession(id) : null
    if (!id || !stored || !(Date.parse(stored.expiresAt) > Date.now())) throw noSession()
    return current = { id, stored }
  }

  /** The Field token behind the browser's cookie, or a 401. */
  async function authorize(): Promise<string> {
    return (await context()).stored.token
  }

  return {
    context,
    async resumeSession(publicToken: string): Promise<boolean> {
      const sessionId = readSessionCookie(getRequestHeader('Cookie'))
      if (!sessionId) return false
      const stored = await readSession(sessionId)
      if (!stored || !(Date.parse(stored.expiresAt) > Date.now()) ||
          stored.publicTokenHash !== await hashPublicToken(publicToken)) return false
      current = { id: sessionId, stored }
      return true
    },
    async entryPoint(publicToken: string): Promise<OrderEntryPoint> {
      return normalizeEntry(
        await call(`/v1/public/order-entry-points/${encodeURIComponent(publicToken)}`),
      )
    },

    async startSession(publicToken: string): Promise<StartedSession> {
      const { stored, entry, ttlSecs } = await prepareFieldSession(publicToken)
      const sessionId = newSessionId()
      const next = { id: sessionId, stored }
      await sessionStarted?.(next, entry)
      await writeSession(sessionId, stored, ttlSecs)
      setResponseHeader('Set-Cookie', buildSessionCookie(sessionId, ttlSecs))
      current = next
      return { entry, expiresAt: stored.expiresAt }
    },

    async menu(): Promise<Menu> {
      const token = await authorize()
      const items = new Map<string, Menu['items'][number]>()
      const categories = new Map<string, Menu['categories'][number]>()
      const pageSize = 100
      for (let page = 0; page < 20; page++) {
        const response = await call(`/v1/public/order-sessions/current/menu?limit=${pageSize}&offset=${page * pageSize}`, {}, token)
        const envelope = response as { products?: { items?: unknown; has_more?: unknown } } | null
        if (!envelope || !Array.isArray(envelope.products?.items) || typeof envelope.products?.has_more !== 'boolean') {
          throw new PublicOrderApiError(502, 'invalid_menu', 'メニューを確認できませんでした。')
        }
        const normalized = normalizeFieldMenu(response)
        for (const item of normalized.items) items.set(item.id, item)
        for (const category of normalized.categories) categories.set(category.id, category)
        if (!envelope.products.has_more) return { categories: [...categories.values()], items: [...items.values()], appearance: normalized.appearance }
      }
      throw new PublicOrderApiError(502, 'menu_too_large', 'メニューの全件を確認できませんでした。スタッフにお声がけください。')
    },

    async productSelections(productId: string): Promise<ProductSelections> {
      const token = await authorize()
      return normalizeFieldSelections(
        await call(
          `/v1/public/order-sessions/current/menu/products/${encodeURIComponent(productId)}/selections`,
          {},
          token,
        ),
      )
    },

    async placeOrder(input: PlaceOrderInput): Promise<Order> {
      if ((await context()).stored.sync) {
        throw new PublicOrderApiError(503, 'sync_unavailable', 'この卓の共有注文を確認できません。スタッフにお声がけください。')
      }
      const token = await authorize()
      const body = await call(
        '/v1/public/order-sessions/current/orders',
        {
          method: 'POST',
          headers: { 'Idempotency-Key': input.idempotencyKey },
          body: JSON.stringify({
            ...(input.customerName ? { customer_name: input.customerName } : {}),
            ...(input.paymentMethod === 'online' ? { online_payment: onlinePaymentReturn((await context()).stored.publicToken ?? '') } : {}),
            // `PublicOrderLine`: ids and a note, never a price. The three
            // choice fields are `Option` upstream, so they are sent only when
            // chosen and the body stays what it was for a plain line.
            items: input.items.map((item) => ({
              product_id: item.productId,
              quantity: item.quantity,
              ...(item.variantId ? { variant_id: item.variantId } : {}),
              ...(item.optionIds && item.optionIds.length > 0 ? { option_ids: item.optionIds } : {}),
              ...(item.note ? { note: item.note } : {}),
            })),
          }),
        },
        token,
      )
      // Field does not echo the calling name back, and this is the only moment
      // it is known. See `field-contract.ts`.
      return normalizeFieldOrder(body, input.customerName ?? null)
    },

    async currentOrder(): Promise<Order> {
      if ((await context()).stored.sync) {
        throw new PublicOrderApiError(503, 'sync_unavailable', 'この卓の共有注文を確認できません。スタッフにお声がけください。')
      }
      const token = await authorize()
      return normalizeFieldOrder(
        await call('/v1/public/order-sessions/current/order', {}, token),
      )
    },

    async endSession(): Promise<void> {
      const sessionId = readSessionCookie(getRequestHeader('Cookie'))
      // The browser stops holding a session either way. An upstream that is
      // unreachable must not leave the next customer looking at this one's cart.
      setResponseHeader('Set-Cookie', CLEARED_SESSION_COOKIE)
      if (!sessionId) return

      const stored = await readSession(sessionId)
      try {
        if (stored) {
          await call('/v1/public/order-sessions/current/reset', { method: 'POST' }, stored.token)
        }
      } finally {
        current = null
        await deleteSession(sessionId)
      }
    },
  }
}
