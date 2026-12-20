import { env } from 'cloudflare:workers'
import { orderSyncEnabled } from './order-sync-config'
import { hashPublicToken } from './session-store'
import { requestJson, trimOrigin } from './upstream'

function board(key: string) {
  return env.ORDER_BOARDS.get(env.ORDER_BOARDS.idFromName(key))
}

export async function notifyBoard(key: string, event: 'changed' | 'settings' = 'changed', card?: string) {
  if (!orderSyncEnabled()) return
  const response = await board(key).fetch(`https://board/${event}`, { method: 'POST', body: card })
  if (!response.ok) throw new Error('Board unavailable')
}

/** The bearer stays on the authenticated HTTP request. The upgrade uses a single-use ticket. */
export async function handleBoard(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const origin = request.headers.get('Origin')
  const headers = new Headers({ Vary: 'Origin', 'Cache-Control': 'no-store' })
  const reply = (status: number) => new Response(null, { status, headers })
  if (origin !== null) {
    if (!env.ORDER_STAFF_ORIGINS.split(',').map(s => s.trim()).includes(origin)) return reply(403)
    headers.set('Access-Control-Allow-Origin', origin)
  }
  if (!orderSyncEnabled()) return reply(503)
  if (url.search) return reply(400)
  const action = url.pathname.slice('/api/order-staff/board/'.length)
  if (action === 'events') {
    if (request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return reply(426)
    const ticket = request.headers.get('Sec-WebSocket-Protocol') ?? ''
    const match = /^board2?\.([a-f0-9]{64})\.[a-f0-9-]{36}$/u.exec(ticket)
    if (!match) return reply(403)
    try {
      const id = env.ORDER_BOARDS.idFromString(match[1])
      return await env.ORDER_BOARDS.get(id).fetch('https://board/events', {
        headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': ticket },
      })
    } catch { return reply(403) }
  }
  const cards = action === 'ticket-v2'
  if (!cards && action !== 'ticket' && action !== 'changed' && action !== 'settings') return reply(404)
  if (request.method === 'OPTIONS') {
    headers.set('Access-Control-Allow-Methods', 'POST')
    headers.set('Access-Control-Allow-Headers', 'Authorization, x-operator-id')
    return reply(204)
  }
  if (request.method !== 'POST') return reply(405)
  const authorization = request.headers.get('Authorization') ?? ''
  const operator = request.headers.get('x-operator-id') ?? ''
  if (!/^Bearer \S+$/u.test(authorization) || !/^tn_[A-Za-z0-9]{1,61}$/u.test(operator)) return reply(401)
  let stores: Record<string, string> = {}
  try {
    const api = trimOrigin(env.FIELD_CAFE_API_BASE_URL, '店舗サービスの接続先がありません。')
    const read = (path: string) => requestJson(api + path, {
      headers: { Authorization: authorization, 'x-operator-id': operator },
      signal: AbortSignal.timeout(8000),
    })
    // Card subscriptions require order read access. Resolve only stores
    // returned by the same authenticated API, once per connection.
    const [settings, orders, locations] = await Promise.all([
      read('/v1/order-board') as Promise<{ stages?: unknown }>,
      cards ? read('/v1/orders?updatedAfter=' + encodeURIComponent(new Date().toISOString())) as Promise<{ orders?: unknown }> : null,
      cards ? read('/v1/order-stores') : null,
    ])
    if (!Array.isArray(settings?.stages)) return reply(403)
    if (cards) {
      if (!Array.isArray(orders?.orders) || !Array.isArray(locations)) return reply(403)
      stores = Object.fromEntries(await Promise.all(locations.map(async ({ id }) =>
        [await hashPublicToken('field-order-store:v1:' + id), id])))
    }
  } catch { return reply(403) }
  const key = await hashPublicToken(`field-order-board:v1:${operator}`)
  if (cards || action === 'ticket') {
    const response = await board(key).fetch('https://board/' + action, { method: 'POST' })
    if (!response.ok) return reply(503)
    const result = await response.json<{ ticket: string }>()
    return Response.json(cards ? { ticket: result.ticket, stores } : result, { headers })
  }
  await notifyBoard(key, action)
  return reply(204)
}
