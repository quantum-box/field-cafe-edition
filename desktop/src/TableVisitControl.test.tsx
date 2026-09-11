import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import TableVisitControl from './TableVisitControl'

const mocks = vi.hoisted(() => ({ inspect: vi.fn(), end: vi.fn(), store: { id: 'tn_test' } }))
vi.mock('./api', () => ({ inspectTableVisit: mocks.inspect, endTableVisit: mocks.end }))
vi.mock('./auth/useCurrentStore', () => ({ useCurrentStore: () => mocks.store }))
const qr = `https://fieldcafe.txcloud.app/o/${'q'.repeat(32)}`
const visit = { active: true, visitId: 'b'.repeat(32), members: 2, pending: false, storeName: 'テスト店舗', tableName: 'テスト卓' }
beforeEach(() => { vi.resetAllMocks(); mocks.store = { id: 'tn_test' }; mocks.inspect.mockResolvedValue(visit); mocks.end.mockResolvedValue({ ok: true }) })
afterEach(cleanup)
async function inspect() {
  fireEvent.click(screen.getByText('会計・退店後に卓の利用を終了する'))
  fireEvent.change(screen.getByLabelText('卓上QRのURL'), { target: { value: qr } })
  fireEvent.click(screen.getByRole('button', { name: '卓を確認' }))
  await screen.findByText('テスト店舗 · テスト卓')
}
it('requires inspection and confirmation, then ends exactly the inspected visit', async () => {
  render(<TableVisitControl />)
  await inspect()
  fireEvent.click(screen.getByRole('button', { name: '利用終了へ進む' }))
  expect(mocks.end).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'この卓の利用を終了' }))
  await screen.findByRole('status')
  expect(mocks.end).toHaveBeenCalledWith(qr, visit.visitId)
  expect(screen.queryByRole('button', { name: '利用終了へ進む' })).not.toBeInTheDocument()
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
  mocks.store = { id: 'tn_other' }
  view.rerender(<TableVisitControl />)
  expect(screen.queryByText('テスト店舗 · テスト卓')).not.toBeInTheDocument()
  expect(screen.getByLabelText('卓上QRのURL')).toHaveValue('')
})
