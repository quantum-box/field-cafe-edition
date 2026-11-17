import { readSessionCookie } from '../public-order/api-contract'
import { readSession } from './session-store'
import { refreshSharedOrder, sharedCheckout, syncEvents, syncRequest } from './order-sync'
import { PublicOrderApiError } from './upstream'

const MAX_BODY = 1_048_576
export async function inputBody(request: Request, maximumBytes = MAX_BODY): Promise<Record<string, unknown>> {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    throw new PublicOrderApiError(415, 'json_required', 'JSON形式で送信してください。')
  }
  const reader = request.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > maximumBytes) {
          await reader.cancel()
          throw new PublicOrderApiError(413, 'body_too_large', '送信内容が大きすぎます。')
        }
        chunks.push(value)
      }
    } finally { reader.releaseLock() }
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  const input = JSON.parse(new TextDecoder().decode(bytes))
  if (!input || Array.isArray(input) || typeof input !== 'object') throw new Error('invalid body')
  return input
}

/** Same-origin guest operations. Internal result/visit-control routes are never exposed. */
export async function proxyOrderRequest(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const websocket = request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
  const origin = request.headers.get('Origin')
  // The platform proxy forwards the public host to this specific Worker host.
  const publicProductionOrigin = url.origin === 'https://fieldcafe.quantum-box.workers.dev' && origin === 'https://fieldcafe.txcloud.app'
  if ((request.method !== 'GET' || websocket) && origin !== url.origin && !publicProductionOrigin) {
    return Response.json({ message: 'この接続元から注文できません。' }, { status: 403 })
  }
  const action = url.pathname.slice('/api/order/group'.length)
  const allowed = url.pathname.startsWith('/api/order/group') && (
    (request.method === 'GET' && ['', '/events', '/status'].includes(action)) ||
    (request.method === 'POST' && ['/cart', '/checkout', '/next'].includes(action)))
  if (!allowed || url.search) return Response.json({ message: '見つかりません。' }, { status: 404 })
  try {
    const id = readSessionCookie(request.headers.get('Cookie'))
    const stored = id ? await readSession(id) : null
    if (!id || !stored?.sync || !(Date.parse(stored.expiresAt) > Date.now())) {
      throw new PublicOrderApiError(401, 'no_session', 'この卓の利用は終了しています。QRコードから開き直してください。')
    }
    const context = { id, stored }
    if (action === '/events') {
      if (!websocket) return Response.json({ message: 'WebSocket接続が必要です。' }, { status: 426 })
      return syncEvents(context)
    }
    let result: unknown
    if (request.method === 'GET') result = action === '/status' ? await refreshSharedOrder(context) : await syncRequest(context, 'snapshot')
    else {
      const input = await inputBody(request)
      if (action === '/checkout') {
        if (!Number.isSafeInteger(input.revision) || Number(input.revision) < 0 ||
            (input.paymentMethod !== undefined && !['in_store', 'online'].includes(String(input.paymentMethod))) ||
            (input.customerName !== undefined && (typeof input.customerName !== 'string' || input.customerName.length > 100 || /\p{Cc}/u.test(input.customerName))) ||
            Object.keys(input).some(key => !['revision', 'customerName', 'paymentMethod'].includes(key))) {
          throw new PublicOrderApiError(400, 'invalid_checkout', '注文内容を確認してください。')
        }
        result = await sharedCheckout(context, input as { revision: number; customerName?: string; paymentMethod?: 'in_store' | 'online' })
      } else if (action === '/next') {
        if (!Number.isSafeInteger(input.revision) || Object.keys(input).some(key => key !== 'revision')) {
          throw new PublicOrderApiError(400, 'invalid_revision', '最新の注文内容を確認してください。')
        }
        result = await syncRequest(context, 'next', { revision: input.revision })
      } else result = await syncRequest(context, 'cart', input)
    }
    return Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
  } catch (error) {
    return Response.json({ message: error instanceof PublicOrderApiError ? error.message : '操作を処理できませんでした。' }, {
      status: error instanceof PublicOrderApiError ? error.status : error instanceof SyntaxError ? 400 : 502,
      headers: { 'Cache-Control': 'no-store' },
    })
  }
}
