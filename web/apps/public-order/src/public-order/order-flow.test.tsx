import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { normalizeFieldOrder } from './field-contract'
import { OrderFlow } from '../routes/order-flow'
import { getCurrentPublicOrder, getPublicMenu } from '../server/public-order.functions'

const shared = vi.hoisted(() => ({
  snapshot: { order: null as unknown, cart: {}, members: 2, pending: false },
  connected: true, busy: false, error: null, retry: null, terminated: false,
}))
vi.mock('./use-shared-order', () => ({ useSharedOrder: () => shared }))
vi.mock('../server/public-order.functions', () => ({
  getCurrentPublicOrder: vi.fn(), getPublicMenu: vi.fn(), entryLabel: () => '検証店舗',
  createGuestSession: vi.fn(), getProductSelections: vi.fn(), placePublicOrder: vi.fn(), resetPublicSession: vi.fn(),
}))
vi.mock('@tanstack/react-router', () => ({ Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a> }))
vi.mock('./kiosk-idle', () => ({ useKioskIdleReset: () => ({ warningSecondsRemaining: null, markActivity: vi.fn() }) }))
const entry = { storeName: '検証店舗', tableName: '検証卓', entryMode: 'qr' as const, idleTimeoutSecs: 90, idleWarningSecs: 30, sessionTtlSecs: 3600 }
const menu = { categories: [], items: [{ id: 'coffee', name: '検証ラテ', description: null, price: 500, categoryId: null }] }
const placed = { id: 'co_previous', order_number: 'TEST-1', status: 'placed', items: [], total_nanodollar: 0 }
beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}) })
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.resetAllMocks(); shared.snapshot = { order: null, cart: {}, members: 2, pending: false } })

it('loads the menu when a restored shared order becomes the next cart', async () => {
  shared.snapshot = { ...shared.snapshot, order: placed }
  vi.mocked(getCurrentPublicOrder).mockResolvedValue(normalizeFieldOrder(placed))
  vi.mocked(getPublicMenu).mockResolvedValue(menu)
  const view = render(<OrderFlow publicToken="test" entry={entry} realtime />)
  await screen.findByRole('heading', { name: 'ご注文を受け付けました' })
  shared.snapshot = { ...shared.snapshot, order: null }
  view.rerender(<OrderFlow publicToken="test" entry={entry} realtime />)
  await screen.findByRole('heading', { name: 'メニューを選ぶ' })
  expect(screen.getByRole('heading', { name: '検証ラテ' })).toBeInTheDocument()
  expect(getCurrentPublicOrder).not.toHaveBeenCalled()
})

it('keeps a shared order visible when it arrives before the menu response', async () => {
  let resolveMenu!: (value: typeof menu) => void
  vi.mocked(getPublicMenu).mockImplementation(() => new Promise(resolve => { resolveMenu = resolve }))
  vi.mocked(getCurrentPublicOrder).mockResolvedValue(null)
  const view = render(<OrderFlow publicToken="test" entry={entry} realtime />)
  await waitFor(() => expect(getPublicMenu).toHaveBeenCalled())
  shared.snapshot = { ...shared.snapshot, order: placed }
  view.rerender(<OrderFlow publicToken="test" entry={entry} realtime />)
  await screen.findByRole('heading', { name: 'ご注文を受け付けました' })
  await act(async () => resolveMenu(menu))
  expect(screen.getByRole('heading', { name: 'ご注文を受け付けました' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'メニューを選ぶ' })).not.toBeInTheDocument()
})
