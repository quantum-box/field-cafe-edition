// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import { handleOrderStaff } from './order-staff'
import { PublicOrderApiError } from './upstream'

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), control: vi.fn() }))
vi.mock('cloudflare:workers', () => ({ env: {
  ORDER_BFF_BASE_URL: 'https://sync.test', ORDER_SYNC_SECRET: 'fixture-only-server-secret-0123456789',
  ORDER_STAFF_ORIGINS: 'https://console.test', TACHYON_FIELD_API_BASE_URL: 'https://field.test',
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
  const [, init] = mocks.resolve.mock.calls[0]
  expect(init.headers.get('Authorization')).toBe('Bearer staff-user-token')
  expect(init.headers.get('x-operator-id')).toBe('tn_store')
  expect(init.headers.get('x-platform-id')).toBe('tn_platform')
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
