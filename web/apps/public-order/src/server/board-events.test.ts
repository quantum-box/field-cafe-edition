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
