import { env, waitUntil } from 'cloudflare:workers'
import { createdCard } from './board-created'
import { notifyBoard } from './board-events'
import { normalizeEntry, type OrderEntryPoint } from '../public-order/api-contract'
import { sessionTtlSeconds } from '../public-order/field-contract'
import { hashPublicToken, type StoredSession } from './session-store'
import { PublicOrderApiError, requestJson, trimOrigin } from './upstream'

export async function fieldRequest(path: string, init: RequestInit = {}, token?: string): Promise<unknown> {
  const headers = new Headers({ Accept: 'application/json' })
  if (init.body !== undefined) headers.set('Content-Type', 'application/json')
  for (const [name, value] of new Headers(init.headers)) headers.set(name, value)
  if (token) headers.set('Authorization', `OrderSession ${token}`)
  const checkout = init.method === 'POST' && path === '/v1/public/order-sessions/current/orders'
  let key: string | null = null
  let created: string | null = null
  const result = await requestJson(`${trimOrigin(env.TACHYON_FIELD_API_BASE_URL, '注文サービスが準備中です。')}${path}`, {
    ...init, headers, signal: AbortSignal.timeout(15_000),
  }, response => {
    if (!checkout || !response.ok) return
    key = response.headers.get('x-order-board-key')
    created = response.headers.get('x-order-board-created')
  })
  if (key && /^[a-f0-9]{64}$/u.test(key)) {
    let card: string | undefined
    try { card = createdCard(created, result, init.body) } catch { /* fall back to invalidation */ }
    waitUntil(notifyBoard(key, 'changed', card).catch(() => console.warn('Order board notification unavailable')))
  }
  return result
}

export async function prepareFieldSession(publicToken: string): Promise<{
  stored: StoredSession; entry: OrderEntryPoint; ttlSecs: number
}> {
  const data = await fieldRequest('/v1/public/order-sessions', {
    method: 'POST', body: JSON.stringify({ public_token: publicToken }),
  }) as Record<string, unknown> | null
  if (!data || typeof data.session_token !== 'string' || !data.session_token ||
      typeof data.expires_at !== 'string' || !(Date.parse(data.expires_at) > Date.now())) {
    throw new PublicOrderApiError(502, 'invalid_upstream_response', '注文サービスの応答を読み取れません。')
  }
  const entry = normalizeEntry(data.entry_point)
  return {
    stored: { token: data.session_token, expiresAt: data.expires_at,
      publicTokenHash: await hashPublicToken(publicToken), publicToken, entryMode: entry.entryMode },
    entry, ttlSecs: sessionTtlSeconds(data.expires_at, entry.sessionTtlSecs),
  }
}
