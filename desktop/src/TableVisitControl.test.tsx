import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import TableVisitControl from './TableVisitControl'
const mocks = vi.hoisted(() => ({ list: vi.fn(), inspect: vi.fn(), end: vi.fn(), store: { id: 'tn_test' } }))
vi.mock('./api', () => ({ listTableQrs: mocks.list, inspectTableVisitById: mocks.inspect, endTableVisitById: mocks.end }))
vi.mock('./auth/useCurrentStore', () => ({ useCurrentStore: () => mocks.store }))
const entry = { id: `poe_${'1'.repeat(26)}`, storeName: 'テスト店舗', tableName: 'テスト卓', tableNumber: '1', mode: 'qr', enabled: true }
const visit = { active: true, visitId: 'b'.repeat(32), members: 2, pending: false, storeName: 'テスト店舗', tableName: 'テスト卓' }
beforeEach(() => { vi.resetAllMocks(); mocks.store = { id: 'tn_test' }; mocks.list.mockResolvedValue([entry, { ...entry, id: 'stopped', enabled: false }]); mocks.inspect.mockResolvedValue(visit); mocks.end.mockResolvedValue({ ok: true }) })
afterEach(cleanup)
async function inspect() {
  fireEvent.click(screen.getByText('会計・退店後に卓の利用を終了する'))
  await screen.findByRole('option', { name: 'テスト店舗 · テスト卓' })
  fireEvent.change(screen.getByLabelText('店舗・卓'), { target: { value: entry.id } })
  fireEvent.click(screen.getByRole('button', { name: '卓を確認' }))
  await screen.findByText('2人が参加しています。')
}
it('selects an enabled table without a QR URL and ends exactly the inspected visit', async () => {
  render(<TableVisitControl />)
  await inspect()
  expect(screen.queryByLabelText('卓上QRのURL')).not.toBeInTheDocument()
  expect(screen.getAllByRole('option')).toHaveLength(2)
  expect(mocks.inspect).toHaveBeenCalledWith(entry.id)
  fireEvent.click(screen.getByRole('button', { name: '利用終了へ進む' }))
  expect(mocks.end).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'この卓の利用を終了' }))
  await screen.findByRole('status')
  expect(mocks.end).toHaveBeenCalledWith(entry.id, visit.visitId)
})
it('does not offer ending when an order result is uncertain', async () => {
  mocks.inspect.mockResolvedValue({ ...visit, pending: true })
  render(<TableVisitControl />)
  await inspect()
  expect(screen.getByRole('alert')).toHaveTextContent('送信結果が未確認')
  expect(screen.queryByRole('button', { name: '利用終了へ進む' })).not.toBeInTheDocument()
})
it('discards the previous table when the selected store changes', async () => {
  const view = render(<TableVisitControl />)
  await inspect()
  mocks.store = { id: 'tn_other' }; mocks.list.mockResolvedValue([])
  view.rerender(<TableVisitControl />)
  expect(screen.queryByText('2人が参加しています。')).not.toBeInTheDocument()
  expect(screen.getByLabelText('店舗・卓')).toHaveValue('')
})
it('ignores a late table list from the previous tenant', async () => {
  let resolveOld!: (entries: typeof entry[]) => void
  mocks.list.mockReset()
  mocks.list.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve })).mockResolvedValueOnce([])
  const view = render(<TableVisitControl />)
  mocks.store = { id: 'tn_other' }
  view.rerender(<TableVisitControl />)
  await act(async () => { resolveOld([entry]); await Promise.resolve() })
  fireEvent.click(screen.getByText('会計・退店後に卓の利用を終了する'))
  expect(screen.queryByRole('option', { name: 'テスト店舗 · テスト卓' })).not.toBeInTheDocument()
})
