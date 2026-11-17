// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
import { fieldOrderingBackend } from './field-backend'

const mocks = vi.hoisted(() => ({
  read: vi.fn(), write: vi.fn(), request: vi.fn(), header: vi.fn(),
}))
vi.mock('cloudflare:workers', () => ({ env: { TACHYON_FIELD_API_BASE_URL: 'https://field.test' } }))
vi.mock('@tanstack/react-start/server', () => ({
  getRequestHeader: () => '__Host-field_order_session=0123456789abcdef0123456789abcdef',
  setResponseHeader: mocks.header,
}))
vi.mock('./session-store', () => ({
  readSession: mocks.read, writeSession: mocks.write,
  deleteSession: vi.fn(), newSessionId: () => '0123456789abcdef0123456789abcdef',
  hashPublicToken: async (token: string) => `hash:${token}`,
}))
vi.mock('./upstream', async (original) => ({
  ...await original<typeof import('./upstream')>(), requestJson: mocks.request,
}))
beforeEach(() => { vi.resetAllMocks() })

it('resumes the same unexpired QR and uses its Field token without creating a session', async () => {
  mocks.read.mockResolvedValue({ token: 'test-token', publicTokenHash: 'hash:qr-a', expiresAt: '2999-01-01T00:00:00Z' })
  mocks.request.mockResolvedValue({ categories: [], products: { items: [], has_more: false } })
  const backend = fieldOrderingBackend()
  expect(await backend.resumeSession('qr-a')).toBe(true)
  await backend.menu()
  expect(mocks.request.mock.calls[0][1].headers.get('Authorization')).toBe('OrderSession test-token')
  expect(mocks.write).not.toHaveBeenCalled()
  expect(mocks.header).not.toHaveBeenCalled()
})

it.each([
  null,
  { token: 'test', expiresAt: '2999-01-01T00:00:00Z' },
  { token: 'test', publicTokenHash: 'hash:qr-b', expiresAt: '2999-01-01T00:00:00Z' },
  { token: 'test', publicTokenHash: 'hash:qr-a', expiresAt: '2000-01-01T00:00:00Z' },
  { token: 'test', publicTokenHash: 'hash:qr-a', expiresAt: 'invalid' },
])('rejects missing, legacy, different-QR or expired sessions: %j', async (stored) => {
  mocks.read.mockResolvedValue(stored)
  expect(await fieldOrderingBackend().resumeSession('qr-a')).toBe(false)
  expect(mocks.request).not.toHaveBeenCalled()
})

it('binds newly created sessions to the printed QR', async () => {
  mocks.request.mockResolvedValue({ session_token: 'new-test-token', expires_at: '2999-01-01T00:00:00Z', entry_point: {} })
  await fieldOrderingBackend().startSession('qr-a')
  expect(mocks.write.mock.calls[0][1]).toEqual({ token: 'new-test-token', expiresAt: '2999-01-01T00:00:00Z', publicTokenHash: 'hash:qr-a', publicToken: 'qr-a', entryMode: 'qr' })
})

it('loads every QR menu page before using it for cart availability', async () => {
  mocks.read.mockResolvedValue({ token: 'test-token', expiresAt: '2999-01-01T00:00:00Z' })
  mocks.request.mockResolvedValueOnce({ categories: [], products: { has_more: true, items: [{ id: 'pd_a', name: 'A', list_price: 100, orderable: true }] } })
    .mockResolvedValueOnce({ categories: [], products: { has_more: false, items: [{ id: 'pd_b', name: 'B', list_price: 200, orderable: false }] } })
  const menu = await fieldOrderingBackend().menu()
  expect(menu.items.map(item => [item.id, item.orderable])).toEqual([['pd_a', true], ['pd_b', false]])
  expect(mocks.request.mock.calls[0][0]).toContain('limit=100&offset=0')
  expect(mocks.request.mock.calls[1][0]).toContain('limit=100&offset=100')
})
it('rejects a malformed or unbounded menu instead of silently marking items unavailable', async () => {
  mocks.read.mockResolvedValue({ token: 'test-token', expiresAt: '2999-01-01T00:00:00Z' })
  mocks.request.mockResolvedValueOnce({ products: { items: [] } })
  await expect(fieldOrderingBackend().menu()).rejects.toThrow('メニューを確認できません')
  mocks.request.mockResolvedValue({ categories: [], products: { items: [], has_more: true } })
  await expect(fieldOrderingBackend().menu()).rejects.toThrow('メニューの全件を確認できません')
  expect(mocks.request).toHaveBeenCalledTimes(21)
})

it('forwards online checkout with the fixed QR return target and keeps the hosted URL', async () => {
  const publicToken = 'a'.repeat(32)
  mocks.read.mockResolvedValue({ token: 'test-token', publicToken, expiresAt: '2999-01-01T00:00:00Z' })
  mocks.request.mockResolvedValue({ id: 'co_test', status: 'pending', items: [], checkout_url: 'https://checkout.stripe.com/test' })
  const order = await fieldOrderingBackend().placeOrder({ idempotencyKey: 'payment-test', paymentMethod: 'online', items: [{productId:'coffee',quantity:1}] })
  const body = JSON.parse(mocks.request.mock.calls[0][1].body)
  expect(body.online_payment).toEqual({success_url:`https://fieldcafe.txcloud.app/o/${publicToken}/status`,cancel_url:`https://fieldcafe.txcloud.app/o/${publicToken}/status`})
  expect(order.checkoutUrl).toBe('https://checkout.stripe.com/test')
})
