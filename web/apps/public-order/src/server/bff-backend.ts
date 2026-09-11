import { env } from 'cloudflare:workers'
import { getRequestHeader, setResponseHeader } from '@tanstack/react-start/server'
import { normalizeEntry, readSessionCookie, SESSION_COOKIE_NAME } from '../public-order/api-contract'
import { normalizeFieldMenu, normalizeFieldOrder, normalizeFieldSelections } from '../public-order/field-contract'
import type { OrderingBackend } from './ordering-backend'
import { requestJson, trimOrigin } from './upstream'

/** Request-local transport; the Rust BFF owns the Field credential and session mapping. */
export function bffOrderingBackend(): OrderingBackend {
  let cookie = readSessionCookie(getRequestHeader('Cookie'))
  const call = async (path: string, body?: unknown): Promise<unknown> => {
    const headers = new Headers({ Accept: 'application/json' })
    if (cookie) headers.set('Cookie', `${SESSION_COOKIE_NAME}=${cookie}`)
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    return requestJson(`${trimOrigin(env.ORDER_BFF_BASE_URL, '注文サービスが準備中です。')}/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, (response) => {
      const next = response.headers.get('Set-Cookie')
      if (next) {
        cookie = readSessionCookie(next)
        setResponseHeader('Set-Cookie', next)
      }
    })
  }
  return {
    async entryPoint(token) { return normalizeEntry(await call(`/entry-points/${encodeURIComponent(token)}`)) },
    async resumeSession(token) {
      const result = await call(`/session?publicToken=${encodeURIComponent(token)}`) as { active: boolean }
      return result.active === true
    },
    async startSession(publicToken) {
      const result = await call('/sessions', { publicToken }) as { entry_point: unknown; expires_at: string }
      return { entry: normalizeEntry(result.entry_point), expiresAt: result.expires_at }
    },
    async menu() { return normalizeFieldMenu(await call('/menu')) },
    async productSelections(id) { return normalizeFieldSelections(await call(`/selections/${encodeURIComponent(id)}`)) },
    async currentOrder() { return normalizeFieldOrder(await call('/order')) },
    async placeOrder(input) {
      // Legacy kiosk uses a private cart. The BFF still serializes checkout in its Durable Object.
      const headers = new Headers({ 'Content-Type': 'application/json', 'Idempotency-Key': input.idempotencyKey })
      if (cookie) headers.set('Cookie', `${SESSION_COOKIE_NAME}=${cookie}`)
      const result = await requestJson(`${trimOrigin(env.ORDER_BFF_BASE_URL, '注文サービスが準備中です。')}/v1/orders`, {
        method: 'POST', headers, body: JSON.stringify({
          ...(input.customerName ? { customer_name: input.customerName } : {}),
          items: input.items.map(line => ({ product_id: line.productId, quantity: line.quantity,
            ...(line.variantId ? { variant_id: line.variantId } : {}),
            ...(line.optionIds?.length ? { option_ids: line.optionIds } : {}),
            ...(line.note ? { note: line.note } : {}),
          })),
        }),
      })
      return normalizeFieldOrder(result, input.customerName ?? null)
    },
    async endSession() { await call('/session/reset', {}) },
  }
}
