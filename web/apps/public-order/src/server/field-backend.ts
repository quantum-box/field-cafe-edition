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
import { env } from 'cloudflare:workers'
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
  sessionTtlSeconds,
} from '../public-order/field-contract'
import type { OrderingBackend, StartedSession } from './ordering-backend'
import { deleteSession, hashPublicToken, newSessionId, readSession, writeSession } from './session-store'
import { PublicOrderApiError, requestJson, trimOrigin } from './upstream'

function fieldBaseUrl(): string {
  return trimOrigin(env.TACHYON_FIELD_API_BASE_URL, '注文サービスが準備中です。')
}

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

function objectValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

export function fieldOrderingBackend(): OrderingBackend {
  /** Held for this request only; see `orderingBackend`. */
  let sessionToken: string | null = null

  async function call(path: string, init: RequestInit = {}, token?: string): Promise<unknown> {
    const headers = new Headers({ Accept: 'application/json' })
    if (init.body !== undefined) headers.set('Content-Type', 'application/json')
    for (const [name, value] of new Headers(init.headers)) headers.set(name, value)
    // `OrderSession` rather than `Bearer` so nothing upstream that reads this
    // header can mistake a diner's session for a staff credential.
    if (token) headers.set('Authorization', `OrderSession ${token}`)

    return requestJson(`${fieldBaseUrl()}${path}`, { ...init, headers })
  }

  /** The Field token behind the browser's cookie, or a 401. */
  async function authorize(): Promise<string> {
    if (sessionToken) return sessionToken
    const sessionId = readSessionCookie(getRequestHeader('Cookie'))
    if (!sessionId) throw noSession()
    const stored = await readSession(sessionId)
    if (!stored) throw noSession()
    sessionToken = stored.token
    return stored.token
  }

  return {
    async resumeSession(publicToken: string): Promise<boolean> {
      const sessionId = readSessionCookie(getRequestHeader('Cookie'))
      if (!sessionId) return false
      const stored = await readSession(sessionId)
      if (!stored || !(Date.parse(stored.expiresAt) > Date.now()) ||
          stored.publicTokenHash !== await hashPublicToken(publicToken)) return false
      sessionToken = stored.token
      return true
    },
    async entryPoint(publicToken: string): Promise<OrderEntryPoint> {
      return normalizeEntry(
        await call(`/v1/public/order-entry-points/${encodeURIComponent(publicToken)}`),
      )
    },

    async startSession(publicToken: string): Promise<StartedSession> {
      const body = objectValue(
        await call('/v1/public/order-sessions', {
          method: 'POST',
          body: JSON.stringify({ public_token: publicToken }),
        }),
      )
      const token = typeof body.session_token === 'string' ? body.session_token : ''
      if (!token) {
        throw new PublicOrderApiError(
          502,
          'invalid_upstream_response',
          '注文サービスの応答を読み取れません。',
        )
      }

      const entry = normalizeEntry(body.entry_point)
      const expiresAt = typeof body.expires_at === 'string' ? body.expires_at : ''
      const ttlSecs = sessionTtlSeconds(expiresAt, entry.sessionTtlSecs)

      const sessionId = newSessionId()
      await writeSession(sessionId, { token, expiresAt, publicTokenHash: await hashPublicToken(publicToken) }, ttlSecs)
      setResponseHeader('Set-Cookie', buildSessionCookie(sessionId, ttlSecs))
      sessionToken = token

      return { entry, expiresAt }
    },

    async menu(): Promise<Menu> {
      const token = await authorize()
      return normalizeFieldMenu(
        await call('/v1/public/order-sessions/current/menu', {}, token),
      )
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
      const token = await authorize()
      const body = await call(
        '/v1/public/order-sessions/current/orders',
        {
          method: 'POST',
          headers: { 'Idempotency-Key': input.idempotencyKey },
          body: JSON.stringify({
            ...(input.customerName ? { customer_name: input.customerName } : {}),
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
        sessionToken = null
        await deleteSession(sessionId)
      }
    },
  }
}
