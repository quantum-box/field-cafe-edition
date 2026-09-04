/**
 * The original backend: the Field Cafe Axum API.
 *
 * The Cafe API is itself a session boundary here — it sets the `__Host-`
 * cookie, keeps the guest session and the idempotency record in its own
 * MySQL, and calls Field with `FIELD_CAFE_STORE_TOKEN`. This Worker's job is
 * only to pass the cookie in both directions and to refuse to reflect any
 * other cookie the upstream might set.
 *
 * Nothing here is new. It is the code that used to live inline in
 * `public-order.functions.ts`, moved behind `OrderingBackend` so a second
 * implementation can stand beside it.
 */
import { env } from 'cloudflare:workers'
import { NO_SELECTIONS } from '@field-cafe/ordering'
import { getRequest, getRequestHeader, setResponseHeader } from '@tanstack/react-start/server'

import {
  normalizeEntry,
  normalizeMenu,
  normalizeOrder,
  readSessionCookie,
  sanitizeSessionSetCookie,
  SESSION_COOKIE_NAME,
  type Menu,
  type Order,
  type OrderEntryPoint,
  type PlaceOrderInput,
  type ProductSelections,
} from '../public-order/api-contract'
import type { OrderingBackend, StartedSession } from './ordering-backend'
import { requestJson, trimOrigin } from './upstream'

function apiBaseUrl(): string {
  return trimOrigin(env.FIELD_CAFE_API_BASE_URL, '注文サービスが準備中です。')
}

export function cafeOrderingBackend(): OrderingBackend {
  /** Set by `startSession`, so a later call in the same request can use it. */
  let mintedCookie: string | null = null

  function sessionCookieHeader(): string | undefined {
    if (mintedCookie) return mintedCookie
    const value = readSessionCookie(getRequestHeader('Cookie'))
    return value ? `${SESSION_COOKIE_NAME}=${value}` : undefined
  }

  function headers(hasBody: boolean, extra?: HeadersInit): Headers {
    const result = new Headers({ Accept: 'application/json' })
    if (hasBody) result.set('Content-Type', 'application/json')

    const cookie = sessionCookieHeader()
    if (cookie) result.set('Cookie', cookie)

    // The Axum public API verifies state-changing requests by Origin.  The
    // browser's origin is preferred; SSR requests have no Origin header, so use
    // the public Worker origin instead of inventing a cross-site origin.
    const origin = getRequestHeader('Origin')?.trim() || new URL(getRequest().url).origin
    if (origin) result.set('Origin', origin)

    for (const [name, value] of new Headers(extra)) result.set(name, value)
    return result
  }

  async function call(
    path: string,
    init: RequestInit & { headers?: HeadersInit } = {},
  ): Promise<unknown> {
    return requestJson(
      `${apiBaseUrl()}${path}`,
      { ...init, headers: headers(init.body !== undefined, init.headers) },
      (response) => {
        const cookie = sanitizeSessionSetCookie(response.headers.get('set-cookie'))
        if (!cookie) return
        setResponseHeader('Set-Cookie', cookie)
        // A reset answers with the same cookie emptied out. Remembering that
        // would send `__Host-field_order_session=` upstream on a later call in
        // the same request, which reads as a malformed session rather than as
        // no session at all.
        const pair = cookie.split(';', 1)[0]
        mintedCookie = pair.length > SESSION_COOKIE_NAME.length + 1 ? pair : null
      },
    )
  }

  return {
    name: 'cafe',

    async entryPoint(publicToken: string): Promise<OrderEntryPoint> {
      return normalizeEntry(
        await call(`/v1/public/order-entry-points/${encodeURIComponent(publicToken)}`),
      )
    },

    async startSession(publicToken: string): Promise<StartedSession> {
      const body = await call('/v1/public/order-sessions', {
        method: 'POST',
        body: JSON.stringify({ publicToken }),
      })
      const object = body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : {}
      return {
        entry: normalizeEntry(body),
        expiresAt: typeof object.expiresAt === 'string' ? object.expiresAt : '',
      }
    },

    async menu(): Promise<Menu> {
      return normalizeMenu(await call('/v1/public/order-sessions/current/menu'))
    },

    async productSelections(): Promise<ProductSelections> {
      // The Cafe API never offered choices; a plain line is all this path
      // can place, so the sheet has nothing to ask.
      return NO_SELECTIONS
    },

    async placeOrder(input: PlaceOrderInput): Promise<Order> {
      return normalizeOrder(
        await call('/v1/public/order-sessions/current/orders', {
          method: 'POST',
          headers: { 'Idempotency-Key': input.idempotencyKey },
          body: JSON.stringify({
            ...(input.customerName ? { customerName: input.customerName } : {}),
            items: input.items,
          }),
        }),
      )
    },

    async currentOrder(): Promise<Order> {
      return normalizeOrder(await call('/v1/public/order-sessions/current/order'))
    },

    async endSession(): Promise<void> {
      // The Cafe API answers with its own clearing Set-Cookie, which the
      // response hook above forwards.
      await call('/v1/public/order-sessions/current/reset', { method: 'POST' })
    },
  }
}
