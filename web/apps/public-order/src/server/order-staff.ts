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
  if (!['/api/order-staff/inspect', '/api/order-staff/end', '/api/order-staff/stop', '/api/order-staff/reissue', '/api/order-staff/recover'].includes(url.pathname)) {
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
    if (operator !== 'tn_01m167tsq19ahrck76410d213n' || input.entryPointId !== 'poe_01m27rdg5advhp7xxeq8zvz3vr') {
      throw new PublicOrderApiError(404, 'test_qr_only', '検証用 QR のみ利用できます。')
    }
    if (Object.keys(input).some(key => !['qrUrl', 'entryPointId', 'visitId'].includes(key))) throw new Error('invalid body')
    const hasQr = typeof input.qrUrl === 'string'
    const hasId = typeof input.entryPointId === 'string'
    if (hasQr === hasId) throw new Error('choose one table identifier')
    const upstreamHeaders = new Headers({ Authorization: authorization, 'x-operator-id': operator, 'Content-Type': 'application/json' })
    if (settings.FIELD_CAFE_PLATFORM_ID) upstreamHeaders.set('x-platform-id', settings.FIELD_CAFE_PLATFORM_ID)
    const fieldOrigin = trimOrigin(env.TACHYON_FIELD_API_BASE_URL, 'Fieldの接続先がありません。')
    let entry: { id?: string; store_name?: string; table_name?: string; mode?: string; enabled?: boolean }
    let table: string
    if (hasId) {
      const id = input.entryPointId as string
      if (!/^poe_[0-9a-z]{26}$/u.test(id)) throw new Error('invalid entry point')
      const context = await requestJson(`${fieldOrigin}/v1/field/order-entry-points/${id}/sync-context`, {
        method: 'POST', headers: upstreamHeaders, signal: AbortSignal.timeout(15_000),
      }) as { entry_point?: typeof entry; sync_key?: string }
      if (!context.entry_point || context.entry_point.id !== id || !/^[a-f0-9]{64}$/u.test(context.sync_key ?? '')) {
        throw new PublicOrderApiError(502, 'invalid_context', '卓の状態を確認できませんでした。')
      }
      entry = context.entry_point
      table = context.sync_key as string
    } else {
      const token = qrToken(input.qrUrl, url.origin)
      // Field authenticates the caller and resolves token ownership.
      entry = await requestJson(`${fieldOrigin}/v1/field/order-entry-points/resolve`, {
        method: 'POST', headers: upstreamHeaders, body: JSON.stringify({ public_token: token }), signal: AbortSignal.timeout(15_000),
      }) as typeof entry
      table = await hashPublicToken(token)
    }
    if (entry.mode !== 'qr' || !entry.enabled) throw new PublicOrderApiError(404, 'not_table_qr', 'この卓上QRは利用できません。')
    if (url.pathname.endsWith('/stop') || url.pathname.endsWith('/reissue') || url.pathname.endsWith('/recover')) {
      if (!hasId || input.visitId !== undefined) throw new Error('invalid maintenance request')
      const operationId = crypto.randomUUID().replaceAll('-', '')
      try { await tableControl(table, 'maintenance-freeze', '', { operationId, ...(url.pathname.endsWith('/recover') ? { recover: true } : {}) }) }
      catch (error) {
        if (error instanceof PublicOrderApiError && error.code === 'upstream_rejected' && error.status >= 400 && error.status < 500) throw error
        throw new PublicOrderApiError(503, 'maintenance_uncertain', '卓の保留状態を確認できません。QR の復旧を実行してください。')
      }
      let result: unknown
      try {
        const action = url.pathname.endsWith('/stop') ? 'stop' : 'reissue'
        result = await requestJson(`${fieldOrigin}/v1/field/order-entry-points/${entry.id}/maintenance`, {
          method: 'POST', headers: upstreamHeaders, body: JSON.stringify({ expected_sync_key: table, action }), signal: AbortSignal.timeout(15_000),
        })
      } catch (error) {
        if (error instanceof PublicOrderApiError && error.code === 'upstream_rejected' && error.status >= 400 && error.status < 500 && error.status !== 409 && !url.pathname.endsWith('/recover')) {
          await tableControl(table, 'maintenance-thaw', '', { operationId })
          throw error
        }
        if (error instanceof PublicOrderApiError && error.status === 409) throw new PublicOrderApiError(409, 'maintenance_conflict', '卓または注文の状態が変わりました。注文を確認し、必要なら QR の復旧を実行してください。')
        throw new PublicOrderApiError(503, 'maintenance_uncertain', '操作結果を確認できないため、この卓を保留しました。QR の復旧を実行してください。')
      }
      // A failed retire leaves the old table frozen, which is safe. Never discard a newly minted token.
      let warning: string | undefined
      try { await tableControl(table, 'maintenance-retire', '', { operationId }) }
      catch { warning = '以前の卓の後処理を確認できません。管理者に連絡してください。' }
      if (url.pathname.endsWith('/stop')) return Response.json({ ok: true, warning }, { headers })
      const minted = result as typeof entry & { public_token?: string }
      if (minted.id !== entry.id || !/^[A-Za-z0-9_-]{22,512}$/u.test(minted.public_token ?? '')) {
        throw new PublicOrderApiError(502, 'invalid_minted_qr', '再発行結果を確認できません。卓の一覧から確認してください。')
      }
      return Response.json({ publicToken: minted.public_token, warning }, { headers })
    }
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
