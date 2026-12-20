// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest'
import { fieldRequest } from './field-client'
import { handleBoard } from './board-events'

const mocks = vi.hoisted(() => ({
  name: vi.fn(), fetch: vi.fn(), wait: vi.fn(),
}))
vi.mock('cloudflare:workers', () => ({
  env: {
    TACHYON_FIELD_API_BASE_URL: 'https://field.test', FIELD_CAFE_API_BASE_URL: 'https://staff.test',
    ORDER_BFF_BASE_URL: 'https://sync.test', ORDER_STAFF_ORIGINS: 'https://console.test',
    ORDER_BOARDS: { idFromName: mocks.name, get: () => ({ fetch: mocks.fetch }) },
  },
  waitUntil: mocks.wait,
}))

const checkout = '/v1/public/order-sessions/current/orders'
const key = '086c71e594c25b326b940a2ee087afbed6b4019dbd9a05dfb92e5264b2f64104'
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetAllMocks() })

it('routes an authorized native ticket and guest checkout to the same board, without passing credentials to the DO', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ stages: [] }))
    .mockResolvedValueOnce(Response.json({ id: 'order' }, { status: 201, headers: { 'x-order-board-key': key } })))
  mocks.fetch.mockResolvedValueOnce(Response.json({ ticket: 'test' })).mockResolvedValueOnce(new Response(null, { status: 204 }))
  const result = await handleBoard(new Request('https://worker.test/api/order-staff/board/ticket', {
    method: 'POST', headers: { Authorization: 'Bearer secret', 'x-operator-id': 'tn_alpha' },
  }))
  expect(result.status).toBe(200)
  await fieldRequest(checkout, { method: 'POST' }, 'guest')
  expect(mocks.name.mock.calls).toEqual([[key], [key]])
  expect(mocks.fetch.mock.calls).toEqual([['https://board/ticket', { method: 'POST' }], ['https://board/changed', { method: 'POST' }]])
  expect(mocks.wait).toHaveBeenCalledOnce()
})

it('never signals rejected requests, reads or unsupported upstreams', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({}, { status: 409, headers: { 'x-order-board-key': key } }))
    .mockResolvedValueOnce(Response.json({}, { headers: { 'x-order-board-key': key } }))
    .mockResolvedValueOnce(Response.json({})))
  await expect(fieldRequest(checkout, { method: 'POST' })).rejects.toMatchObject({ status: 409 })
  await fieldRequest('/v1/public/order-sessions/current/order')
  await fieldRequest(checkout, { method: 'POST' })
  expect(mocks.fetch).not.toHaveBeenCalled()
})

it('keeps a confirmed order successful when the board is unavailable', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ id: 'order' }, { headers: { 'x-order-board-key': key } })))
  mocks.fetch.mockRejectedValue(new Error('offline'))
  expect(await fieldRequest(checkout, { method: 'POST' })).toEqual({ id: 'order' })
  await mocks.wait.mock.calls[0][0]
})

it('sends only a confirmed card with staff line IDs and yen amounts, never the raw checkout', async () => {
  const store = 'a'.repeat(64)
  const result = {
    id: 'co_1', order_number: 'SK-123', status: 'placed', payment_status: 'unpaid',
    table_number: '4', created_at: '2026-12-20T13:05:27Z', total_nanodollar: 300000000,
    secret: 'private', items: [{ id: 'line', product_id: 'tea', product_name: '紅茶', quantity: 1,
      subtotal_nanodollar: 300000000, options: [{ name: 'ミルク' }] }],
  }
  const response = (order: unknown, header: string) => Response.json(order, { status: 201,
    headers: { 'x-order-board-key': key, 'x-order-board-created': header } })
  const fresh = '1797771927100.qr.' + store
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(result, fresh))
    .mockResolvedValueOnce(response({ ...result, checkout_url: 'https://pay.test/private' }, fresh))
    .mockResolvedValueOnce(response(result, '')))
  mocks.fetch.mockImplementation(async () => new Response(null, { status: 204 }))
  for (let i = 0; i < 3; i++) await fieldRequest(checkout, { method: 'POST', body: '{"customer_name":"Guest"}' }, 'private')
  const card = mocks.fetch.mock.calls[0][1].body
  expect(card).not.toContain('private')
  expect(JSON.parse(card)).toMatchObject({ type: 'created', storeKey: store, checkedOutMs: 1797771927100,
    order: { orderId: 'co_1', orderNumber: 'SK-123', channel: 'self', tableNumber: '4', totalAmount: 300,
      customerName: 'Guest', items: [{ itemId: 'line', name: '紅茶', amount: 300, options: ['ミルク'] }] } })
  expect(mocks.fetch.mock.calls.slice(1).map(([, init]) => init.body)).toEqual([undefined, undefined])
})

it('does not issue a card ticket on board settings permission alone', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.endsWith('/v1/order-board')
    ? Response.json({ stages: [] }) : new Response(null, { status: 403 })))
  const response = await handleBoard(new Request('https://worker.test/api/order-staff/board/ticket-v2', {
    method: 'POST', headers: { Authorization: 'Bearer secret', 'x-operator-id': 'tn_alpha' },
  }))
  expect(response.status).toBe(403)
  expect(mocks.fetch).not.toHaveBeenCalled()
})
