// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sharedCheckout } from './order-sync'
import { PublicOrderApiError } from './upstream'
const mocks = vi.hoisted(() => ({ sessions: new Map<string, unknown>(), read: vi.fn(), write: vi.fn() }))
vi.mock('cloudflare:workers', () => ({ env: {
  ORDER_BFF_BASE_URL: 'https://sync.test', ORDER_SYNC_SECRET: 'fixture-only-server-secret-0123456789',
  TACHYON_FIELD_API_BASE_URL: 'https://field.test',
} }))
vi.mock('./session-store', async original => ({
  ...await original<typeof import('./session-store')>(), readSession: mocks.read, writeSession: mocks.write,
}))
const context = { id: '1'.repeat(32), stored: {
  token: 'private-participant-token', publicToken: 'fixture-qr-token-01234567890123456789',
  expiresAt: '2999-01-01T00:00:00Z', sync: { tableId: 'a'.repeat(64), visitId: 'b'.repeat(32) },
} }
beforeEach(() => {
  vi.resetAllMocks(); mocks.sessions.clear()
  mocks.read.mockImplementation(async id => mocks.sessions.get(id) ?? null)
  mocks.write.mockImplementation(async (id, stored) => { mocks.sessions.set(id, stored) })
})
afterEach(() => vi.unstubAllGlobals())
const response = (body: unknown, status = 200) => Response.json(body, { status })

it('recovers a lost Field response using the same persisted reference, token, body and idempotency key', async () => {
  let record: any = { pending: null, order: null, revision: 3 }
  const submissions: { token: string; key: string; body: string }[] = []
  const syncPayloads: string[] = []
  let sessionStarts = 0
  const order = { id: 'order-one', status: 'placed', items: [] }
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const parsed = new URL(url), headers = new Headers(init.headers)
    if (parsed.host === 'sync.test') {
      expect(headers.get('Authorization')).toBe('Bearer fixture-only-server-secret-0123456789')
      expect(headers.has('Cookie')).toBe(false)
      syncPayloads.push(String(init.body ?? ''))
      if (parsed.pathname.endsWith('/checkout-record')) return response(record)
      if (parsed.pathname.endsWith('/checkout')) {
        const input = JSON.parse(String(init.body))
        record = { pending: { key: 'persisted-order-key', session_ref: input.sessionRef,
          body: { items: [{ product_id: 'coffee', quantity: 2 }] } }, order: null, revision: 4 }
        return response(record)
      }
      if (parsed.pathname.endsWith('/checkout-result')) {
        const input = JSON.parse(String(init.body))
        expect(input.key).toBe(record.pending.key)
        return response({ revision: 5, cart: {}, pending: false, order: input.order, members: 2, closed: false })
      }
    }
    if (parsed.pathname === '/v1/public/order-sessions') {
      sessionStarts++
      return response({ session_token: 'private-checkout-token', expires_at: '2999-01-01T00:00:00Z', entry_point: { entry_mode: 'qr' } }, 201)
    }
    if (parsed.pathname.endsWith('/current/orders')) {
      submissions.push({ token: headers.get('Authorization')!, key: headers.get('Idempotency-Key')!, body: String(init.body) })
      return submissions.length === 1 ? response({ message: 'response lost' }, 503) : response(order)
    }
    throw new Error(`Unexpected request: ${parsed.pathname}`)
  })
  vi.stubGlobal('fetch', fetch)
  await expect(sharedCheckout(context, { revision: 3 })).rejects.toMatchObject({ status: 503 })
  expect(await sharedCheckout(context, { revision: 999, customerName: 'ignored retry' })).toEqual(order)
  expect(sessionStarts).toBe(1)
  expect(mocks.write).toHaveBeenCalledTimes(1)
  expect(submissions).toHaveLength(2)
  expect(submissions[0]).toEqual(submissions[1])
  expect(submissions[0].token).toBe('OrderSession private-checkout-token')
  expect(syncPayloads.join('\n')).not.toContain('private-')
  expect(syncPayloads.join('\n')).not.toContain(context.stored.publicToken)
})

it('does not allocate a replacement when the canonical KV credential is temporarily missing', async () => {
  const fetch = vi.fn().mockResolvedValue(response({
    pending: { key: 'persisted-key', session_ref: 'c'.repeat(32), body: {} }, order: null, revision: 4,
  }))
  vi.stubGlobal('fetch', fetch)
  await expect(sharedCheckout(context, { revision: 3 })).rejects.toBeInstanceOf(PublicOrderApiError)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(String(fetch.mock.calls[0][0])).toContain('sync.test')
  expect(mocks.write).not.toHaveBeenCalled()
})
