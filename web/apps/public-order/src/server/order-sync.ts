import { onlinePaymentReturn } from './payment-return'
import { env } from 'cloudflare:workers'
import type { GroupSnapshot } from '../public-order/use-shared-order'
import { fieldRequest, prepareFieldSession } from './field-client'
import type { FieldSessionContext } from './field-backend'
import { hashPublicToken, newSessionId, readSession, writeSession } from './session-store'
import { orderSyncSecret } from './order-sync-config'
import { fetchUpstream, PublicOrderApiError, requestJson, trimOrigin } from './upstream'

type Action = 'join' | 'snapshot' | 'cart' | 'checkout' | 'checkout-record' | 'checkout-result' | 'checkout-rejected' | 'next' | 'leave' | 'events' | 'inspect' | 'end' | 'maintenance-freeze' | 'maintenance-thaw' | 'maintenance-retire'
interface PendingOrder { key: string; session_ref: string; body: Record<string, unknown> }
interface CheckoutRecord { pending: PendingOrder | null; order: Record<string, unknown> | null; revision: number }
const HEX_64 = /^[a-f0-9]{64}$/u
const HEX_32 = /^[a-f0-9]{32}$/u

function noGroup(): PublicOrderApiError {
  return new PublicOrderApiError(401, 'no_group', 'この卓の利用は終了しています。QRコードから開き直してください。')
}

/** Only server modules may use this transport; never proxy an arbitrary browser path. */
async function transport(table: string, action: Action, member: string, visit: string, body?: unknown) {
  if (!HEX_64.test(table) || (member && !HEX_64.test(member)) || (visit && !HEX_32.test(visit))) throw noGroup()
  const base = new URL(trimOrigin(env.ORDER_BFF_BASE_URL, '注文同期が準備中です。'))
  if (base.protocol !== 'https:' && base.hostname !== '127.0.0.1') {
    throw new PublicOrderApiError(503, 'invalid_sync_origin', '注文同期の設定が正しくありません。')
  }
  base.pathname = `/internal/tables/${table}/${action}`
  base.search = ''
  base.hash = ''
  const headers = new Headers({ Accept: 'application/json', Authorization: `Bearer ${orderSyncSecret()}` })
  if (member) headers.set('X-Order-Member', member)
  if (visit) headers.set('X-Order-Visit', visit)
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  if (action === 'events') headers.set('Upgrade', 'websocket')
  return { url: base.toString(), init: { method: body === undefined ? 'GET' : 'POST', headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: 'manual',
  } satisfies RequestInit }
}

export async function tableControl<T>(table: string, action: 'inspect' | 'end' | 'maintenance-freeze' | 'maintenance-thaw' | 'maintenance-retire', visit = '', body?: unknown): Promise<T> {
  const { url, init } = await transport(table, action, '', visit, body)
  return await requestJson(url, { ...init, signal: AbortSignal.timeout(15_000) }) as T
}

export async function joinTable(context: FieldSessionContext): Promise<void> {
  const { stored, id } = context
  if (stored.entryMode !== 'qr' || !stored.publicTokenHash) return
  const { url, init } = await transport(stored.publicTokenHash, 'join', await hashPublicToken(id), '', {
    expiresAt: Date.parse(stored.expiresAt),
  })
  const result = await requestJson(url, init) as { visitId: string; expiresAt: number }
  if (!HEX_32.test(result.visitId) || !(result.expiresAt > Date.now())) throw noGroup()
  stored.sync = { tableId: stored.publicTokenHash, visitId: result.visitId }
}

export async function syncRequest<T>(context: FieldSessionContext, action: Exclude<Action, 'join' | 'inspect' | 'end'>, body?: unknown): Promise<T> {
  const sync = context.stored.sync
  if (!sync || !(Date.parse(context.stored.expiresAt) > Date.now())) throw noGroup()
  const { url, init } = await transport(sync.tableId, action, await hashPublicToken(context.id), sync.visitId, body)
  return await requestJson(url, { ...init, signal: AbortSignal.timeout(15_000) }) as T
}

export async function syncEvents(context: FieldSessionContext): Promise<Response> {
  const sync = context.stored.sync
  if (!sync) throw noGroup()
  const { url, init } = await transport(sync.tableId, 'events', await hashPublicToken(context.id), sync.visitId)
  return fetchUpstream(url, init)
}

async function checkoutToken(context: FieldSessionContext, pending: PendingOrder): Promise<string> {
  if (!HEX_32.test(pending.session_ref)) throw noGroup()
  const stored = await readSession(pending.session_ref)
  if (!stored) throw new PublicOrderApiError(503, 'session_not_visible', '注文の準備を確認中です。同じ注文を再確認してください。')
  if (!stored.sync || stored.sync.tableId !== context.stored.sync?.tableId ||
      stored.sync.visitId !== context.stored.sync?.visitId || !(Date.parse(stored.expiresAt) > Date.now())) throw noGroup()
  return stored.token
}

async function recordResult(context: FieldSessionContext, record: CheckoutRecord, order: unknown): Promise<GroupSnapshot> {
  if (!record.pending) throw noGroup()
  try {
    return await syncRequest<GroupSnapshot>(context, 'checkout-result', {
      key: record.pending.key, revision: record.revision, order,
    })
  } catch (error) {
    if (!(error instanceof PublicOrderApiError) || error.status !== 409) throw error
    const current = await syncRequest<CheckoutRecord>(context, 'checkout-record')
    if (current.pending?.key !== record.pending.key) throw error
    // A concurrent result is already authoritative; do not overwrite it with an older read.
    if (current.order) return syncRequest<GroupSnapshot>(context, 'snapshot')
    return syncRequest<GroupSnapshot>(context, 'checkout-result', {
      key: record.pending.key, revision: current.revision, order,
    })
  }
}

export async function sharedCheckout(context: FieldSessionContext, input: { revision: number; customerName?: string; paymentMethod?: 'in_store' | 'online' }): Promise<unknown> {
  let record = await syncRequest<CheckoutRecord>(context, 'checkout-record')
  if (record.order) return record.order
  if (!record.pending) {
    const publicToken = context.stored.publicToken
    if (!publicToken) throw noGroup()
    // Every candidate has a durable UI-side credential before DO may select it.
    // Losers have no order; they expire. Their credentials never enter the BFF.
    const candidate = await prepareFieldSession(publicToken)
    candidate.stored.sync = context.stored.sync
    const sessionRef = newSessionId()
    await writeSession(sessionRef, candidate.stored, candidate.ttlSecs)
    record = await syncRequest<CheckoutRecord>(context, 'checkout', { ...input, sessionRef, ...(input.paymentMethod === 'online' ? { onlinePayment: onlinePaymentReturn(publicToken) } : {}) })
    if (record.order) return record.order
  }
  if (!record.pending) throw new PublicOrderApiError(502, 'missing_checkout', '注文確定の記録を確認できません。')
  const token = await checkoutToken(context, record.pending)
  const order = await fieldRequest('/v1/public/order-sessions/current/orders', {
    method: 'POST', headers: { 'Idempotency-Key': record.pending.key }, body: JSON.stringify(record.pending.body),
  }, token)
  return (await recordResult(context, record, order)).order
}

export async function refreshSharedOrder(context: FieldSessionContext): Promise<GroupSnapshot> {
  const record = await syncRequest<CheckoutRecord>(context, 'checkout-record')
  if (record.pending) {
    const token = await checkoutToken(context, record.pending)
    try {
      const order = await fieldRequest('/v1/public/order-sessions/current/order', {}, token)
      return await recordResult(context, record, order)
    } catch (error) {
      if (!(error instanceof PublicOrderApiError) || error.status !== 404 || record.order) throw error
    }
    // Only Field's explicit durable terminal state proves that no order exists.
    // An absent order, timeout, 4xx or malformed reply is never enough.
    const attempt = await fieldRequest('/v1/public/order-sessions/current/order-attempt', {
      headers: { 'Idempotency-Key': record.pending.key },
    }, token) as { state?: unknown } | null
    if (attempt?.state === 'not_created') {
      return syncRequest<GroupSnapshot>(context, 'checkout-rejected', {
        key: record.pending.key, sessionRef: record.pending.session_ref, revision: record.revision,
      })
    }
  }
  return syncRequest<GroupSnapshot>(context, 'snapshot')
}
