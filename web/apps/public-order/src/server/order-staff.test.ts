// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import { handleOrderStaff } from './order-staff'
import { PublicOrderApiError } from './upstream'

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), control: vi.fn() }))
vi.mock('cloudflare:workers', () => ({ env: {
  ORDER_BFF_BASE_URL: 'https://sync.test', ORDER_SYNC_SECRET: 'fixture-only-server-secret-0123456789',
  ORDER_STAFF_ORIGINS: 'https://console.test', TACHYON_FIELD_API_BASE_URL: 'https://field.test', FIELD_CAFE_API_BASE_URL: 'https://cafe-api.test',
  FIELD_CAFE_PLATFORM_ID: 'tn_platform',
} }))
vi.mock('./upstream', async original => ({ ...await original<typeof import('./upstream')>(), requestJson: mocks.resolve }))
vi.mock('./order-sync', () => ({ tableControl: mocks.control }))
const visitId = 'b'.repeat(32)
function request(action = 'inspect', body: unknown = { qrUrl: `https://cafe.test/o/${'q'.repeat(32)}` }, origin = 'https://console.test') {
  return new Request(`https://cafe.test/api/order-staff/${action}`, { method: 'POST', headers: {
    Origin: origin, Authorization: 'Bearer staff-user-token', 'x-operator-id': 'tn_store', 'Content-Type': 'application/json',
  }, body: JSON.stringify(body) })
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.resolve.mockResolvedValue({ store_name: 'テスト店舗', table_name: 'テスト卓', mode: 'qr', enabled: true })
  mocks.control.mockResolvedValue({ active: true, visitId, snapshot: { members: 2, pending: false, order: { private: 'hidden' } } })
})
it('requires Field to verify staff access and QR ownership before inspecting a visit', async () => {
  const response = await handleOrderStaff(request())
  expect(response.status).toBe(200)
  const [endpoint, init] = mocks.resolve.mock.calls[0]
  expect(endpoint).toBe('https://cafe-api.test/v1/table-qrs/resolve')
  expect(init.headers.get('Authorization')).toBe('Bearer staff-user-token')
  expect(init.headers.get('x-operator-id')).toBe('tn_store')
  expect(init.headers.has('x-platform-id')).toBe(false)
  expect(mocks.control).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/u), 'inspect')
  const result = await response.json() as { members: number }
  expect(result.members).toBe(2)
  expect(JSON.stringify(result)).not.toMatch(/hidden|staff-user-token|public_token/u)
})
it('does not access the BFF when Field rejects a different tenant or the staff credential', async () => {
  for (const status of [401, 403, 404]) {
    mocks.resolve.mockRejectedValueOnce(new PublicOrderApiError(status, 'denied', 'アクセスできません'))
    expect((await handleOrderStaff(request('end', { qrUrl: `https://cafe.test/o/${'q'.repeat(32)}`, visitId }))).status).toBe(status)
  }
  expect(mocks.control).not.toHaveBeenCalled()
})
it('pins ending to the inspected visit and preserves a stale-visit rejection', async () => {
  mocks.control.mockRejectedValueOnce(new PublicOrderApiError(409, 'visit_changed', '利用が変わりました'))
  expect((await handleOrderStaff(request('end', { qrUrl: `https://cafe.test/o/${'q'.repeat(32)}`, visitId }))).status).toBe(409)
  expect(mocks.control).toHaveBeenCalledWith(expect.any(String), 'end', visitId, {})
})
it('rejects a foreign origin, foreign QR host and caller-selected table', async () => {
  expect((await handleOrderStaff(request('inspect', {}, 'https://attacker.test'))).status).toBe(403)
  expect((await handleOrderStaff(request('inspect', { qrUrl: `https://other.test/o/${'q'.repeat(32)}` }))).status).toBe(400)
  expect((await handleOrderStaff(request('inspect', { qrUrl: `https://cafe.test/o/${'q'.repeat(32)}`, tableId: 'forged' }))).status).toBe(400)
  expect(mocks.resolve).not.toHaveBeenCalled()
  expect(mocks.control).not.toHaveBeenCalled()
})
it('uses an authorized Field entry point ID without exposing its synchronization key', async () => {
  const id = `poe_${'1'.repeat(26)}`
  const key = 'a'.repeat(64)
  mocks.resolve.mockResolvedValueOnce({ entry_point: { id, store_name: '店舗', table_name: '5番', mode: 'qr', enabled: true }, sync_key: key })
  const response = await handleOrderStaff(request('inspect', { entryPointId: id }))
  expect(response.status).toBe(200)
  expect(mocks.resolve.mock.calls[0][0]).toBe(`https://cafe-api.test/v1/table-qrs/${id}/sync-context`)
  expect(mocks.control).toHaveBeenCalledWith(key, 'inspect')
  expect(JSON.stringify(await response.json())).not.toContain(key)
})
it('rejects forged or ambiguous entry point contexts before reaching the BFF', async () => {
  const id = `poe_${'1'.repeat(26)}`
  expect((await handleOrderStaff(request('inspect', { entryPointId: '../forged' }))).status).toBe(400)
  expect((await handleOrderStaff(request('inspect', { entryPointId: id, qrUrl: `https://cafe.test/o/${'q'.repeat(32)}` }))).status).toBe(400)
  mocks.resolve.mockResolvedValueOnce({ entry_point: { id: `poe_${'2'.repeat(26)}`, mode: 'qr', enabled: true }, sync_key: 'a'.repeat(64) })
  expect((await handleOrderStaff(request('inspect', { entryPointId: id }))).status).toBe(502)
  expect(mocks.control).not.toHaveBeenCalled()
})

it('freezes the old table before reissuing and never exposes its sync key', async () => {
  const id = `poe_${'1'.repeat(26)}`
  const key = 'a'.repeat(64)
  mocks.resolve.mockResolvedValueOnce({ entry_point: { id, mode: 'qr', enabled: true }, sync_key: key })
    .mockResolvedValueOnce({ id, mode: 'qr', enabled: true, public_token: 'x'.repeat(32) })
  const response = await handleOrderStaff(request('reissue', { entryPointId: id }))
  expect(response.status).toBe(200)
  const operationId = mocks.control.mock.calls[0][3].operationId
  expect(mocks.control.mock.calls.map(call => call[1])).toEqual(['maintenance-freeze', 'maintenance-retire'])
  expect(mocks.control.mock.calls[1][3]).toEqual({ operationId })
  expect(mocks.resolve.mock.calls[1][0]).toMatch(/\/maintenance$/u)
  expect(JSON.parse(mocks.resolve.mock.calls[1][1].body)).toEqual({ expected_sync_key: key, action: 'reissue' })
  expect(JSON.stringify(await response.json())).not.toContain(key)
})
it('thaws on a definite Field rejection but leaves an uncertain mutation frozen', async () => {
  const id = `poe_${'1'.repeat(26)}`
  const context = { entry_point: { id, mode: 'qr', enabled: true }, sync_key: 'a'.repeat(64) }
  mocks.resolve.mockResolvedValueOnce(context).mockRejectedValueOnce(new PublicOrderApiError(400, 'upstream_rejected', 'invalid'))
  expect((await handleOrderStaff(request('stop', { entryPointId: id }))).status).toBe(400)
  expect(mocks.control.mock.calls.map(call => call[1])).toEqual(['maintenance-freeze', 'maintenance-thaw'])
  mocks.control.mockClear()
  mocks.resolve.mockResolvedValueOnce(context).mockRejectedValueOnce(new PublicOrderApiError(502, 'upstream_unavailable', 'unavailable'))
  expect((await handleOrderStaff(request('stop', { entryPointId: id }))).status).toBe(503)
  expect(mocks.control.mock.calls.map(call => call[1])).toEqual(['maintenance-freeze'])
})
it('returns a minted token even when retiring the frozen old table fails', async () => {
  const id = `poe_${'1'.repeat(26)}`
  mocks.resolve.mockResolvedValueOnce({ entry_point: { id, mode: 'qr', enabled: true }, sync_key: 'a'.repeat(64) })
    .mockResolvedValueOnce({ id, mode: 'qr', enabled: true, public_token: 'x'.repeat(32) })
  mocks.control.mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error('offline'))
  const body = await (await handleOrderStaff(request('reissue', { entryPointId: id }))).json() as { publicToken: string; warning: string }
  expect(body.publicToken).toBe('x'.repeat(32))
  expect(body.warning).toBeTruthy()
})
it('does not mutate Field when the freeze result is unknown', async () => {
  const id = `poe_${'1'.repeat(26)}`
  mocks.resolve.mockResolvedValueOnce({ entry_point: { id, mode: 'qr', enabled: true }, sync_key: 'a'.repeat(64) })
  mocks.control.mockRejectedValueOnce(new PublicOrderApiError(502, 'upstream_unavailable', 'unavailable'))
  const response = await handleOrderStaff(request('stop', { entryPointId: id }))
  expect(response.status).toBe(503)
  expect((await response.json() as { message: string }).message).toContain('QR の復旧')
  expect(mocks.resolve).toHaveBeenCalledTimes(1)
})

it('keeps a conflict frozen and allows a recovery to take ownership', async () => {
  const id = `poe_${'1'.repeat(26)}`, key = 'a'.repeat(64)
  const context = { entry_point: { id, mode: 'qr', enabled: true }, sync_key: key }
  mocks.resolve.mockResolvedValueOnce(context).mockRejectedValueOnce(new PublicOrderApiError(409, 'upstream_rejected', 'changed'))
  expect((await handleOrderStaff(request('stop', { entryPointId: id }))).status).toBe(409)
  expect(mocks.control.mock.calls.map(call => call[1])).toEqual(['maintenance-freeze'])
  mocks.control.mockClear()
  mocks.resolve.mockResolvedValueOnce(context).mockResolvedValueOnce({ id, mode: 'qr', enabled: true, public_token: 'x'.repeat(32) })
  expect((await handleOrderStaff(request('recover', { entryPointId: id }))).status).toBe(200)
  expect(mocks.control.mock.calls[0][3]).toEqual({ operationId: expect.any(String), recover: true })
  expect(JSON.parse(mocks.resolve.mock.calls.at(-1)![1].body)).toEqual({ expected_sync_key: key, action: 'reissue' })
})
it('does not thaw during recovery even when Field rejects the request', async () => {
  const id = `poe_${'1'.repeat(26)}`
  mocks.resolve.mockResolvedValueOnce({ entry_point: { id, mode: 'qr', enabled: true }, sync_key: 'a'.repeat(64) })
    .mockRejectedValueOnce(new PublicOrderApiError(400, 'upstream_rejected', 'invalid'))
  expect((await handleOrderStaff(request('recover', { entryPointId: id }))).status).toBe(503)
  expect(mocks.control.mock.calls.map(call => call[1])).toEqual(['maintenance-freeze'])
})
