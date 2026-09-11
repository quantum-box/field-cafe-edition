import { env } from 'cloudflare:workers'
import { hashPublicToken } from './session-store'
import { tableControl } from './order-sync'
import { orderSyncEnabled } from './order-sync-config'
import { PublicOrderApiError, requestJson, trimOrigin } from './upstream'
import { inputBody } from './bff-proxy'

interface Inspection {
  active: boolean
  visitId?: string
  expiresAt?: number
  snapshot?: { members: number; pending: boolean; order: unknown; cart: Record<string, unknown> }
}

function qrToken(value: unknown, origin: string): string {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('invalid QR')
  const url = new URL(value)
  const match = /^\/o\/([A-Za-z0-9_-]{22,512})\/?$/u.exec(url.pathname)
  if (url.origin !== origin || !match || url.username || url.password) throw new Error('invalid QR')
  return match[1]
}

/** Staff credentials are forwarded to Field for both operator authorization and QR ownership. */
export async function handleOrderStaff(request: Request): Promise<Response> {
  const url = new URL(request.url)
  const origin = request.headers.get('Origin') ?? ''
  const settings = env as unknown as Record<string, string | undefined>
  const allowed = [url.origin, ...(settings.ORDER_STAFF_ORIGINS ?? '').split(',').map(value => value.trim())].filter(Boolean)
  if (!allowed.includes(origin)) return Response.json({ message: 'この接続元から操作できません。' }, { status: 403 })
  const headers = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin', 'Cache-Control': 'no-store' }
  if (!['/api/order-staff/inspect', '/api/order-staff/end'].includes(url.pathname)) {
    return Response.json({ message: '見つかりません。' }, { status: 404, headers })
  }
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: {
    ...headers, 'Access-Control-Allow-Methods': 'POST', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-operator-id',
  } })
  if (request.method !== 'POST') return Response.json({ message: 'POSTで送信してください。' }, { status: 405, headers })
  try {
    if (!orderSyncEnabled()) throw new PublicOrderApiError(503, 'sync_disabled', '卓の共有注文は準備中です。')
    const authorization = request.headers.get('Authorization') ?? ''
    const operator = request.headers.get('x-operator-id') ?? ''
    if (!/^Bearer [^\s]+$/u.test(authorization) || !/^tn_[A-Za-z0-9]{1,61}$/u.test(operator)) {
      throw new PublicOrderApiError(401, 'staff_required', '店舗を選んでサインインしてください。')
    }
    if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
      throw new PublicOrderApiError(415, 'json_required', 'JSON形式で送信してください。')
    }
    const input = await inputBody(request, 4096)
    if (Object.keys(input).some(key => !['qrUrl', 'visitId'].includes(key))) throw new Error('invalid body')
    const token = qrToken(input.qrUrl, url.origin)
    const upstreamHeaders = new Headers({ Authorization: authorization, 'x-operator-id': operator, 'Content-Type': 'application/json' })
    if (settings.FIELD_CAFE_PLATFORM_ID) upstreamHeaders.set('x-platform-id', settings.FIELD_CAFE_PLATFORM_ID)
    // Never authorize by matching display names, trusting an entry-point ID or decoding a guest token.
    const entry = await requestJson(`${trimOrigin(env.TACHYON_FIELD_API_BASE_URL, 'Fieldの接続先がありません。')}/v1/field/order-entry-points/resolve`, {
      method: 'POST', headers: upstreamHeaders, body: JSON.stringify({ public_token: token }), signal: AbortSignal.timeout(15_000),
    }) as { store_name?: string; table_name?: string; mode?: string; enabled?: boolean }
    if (entry.mode !== 'qr' || !entry.enabled) throw new PublicOrderApiError(404, 'not_table_qr', 'この卓上QRは利用できません。')
    const table = await hashPublicToken(token)
    if (url.pathname.endsWith('/end')) {
      if (typeof input.visitId !== 'string' || !/^[a-f0-9]{32}$/u.test(input.visitId)) throw new Error('invalid visit')
      await tableControl(table, 'end', input.visitId, {})
      return Response.json({ ok: true }, { headers })
    }
    const visit = await tableControl<Inspection>(table, 'inspect')
    return Response.json({
      storeName: entry.store_name ?? '', tableName: entry.table_name ?? '卓',
      active: visit.active, visitId: visit.visitId ?? null, expiresAt: visit.expiresAt ?? null,
      members: visit.snapshot?.members ?? 0, pending: visit.snapshot?.pending ?? false,
    }, { headers })
  } catch (error) {
    return Response.json({ message: error instanceof PublicOrderApiError ? error.message : '卓上QRのURLと操作内容を確認してください。' }, {
      status: error instanceof PublicOrderApiError ? error.status : 400, headers,
    })
  }
}
