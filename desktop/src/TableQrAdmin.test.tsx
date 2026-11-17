import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import TableQrAdmin from './TableQrAdmin'
const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  stores: vi.fn(),
  getSettings: vi.fn(),
  putSettings: vi.fn(),
  create: vi.fn(),
  inspect: vi.fn(),
  end: vi.fn(),
  maintain: vi.fn(),
  store: { id: 'tn_test', name: 'テスト店舗' },
}))
vi.mock('./api', () => ({
  listPhysicalOrderStores: mocks.stores,
  listTableQrs: mocks.list,
  createTableQr: mocks.create,
  inspectTableVisitById: mocks.inspect,
  endTableVisitById: mocks.end,
  maintainTableQr: mocks.maintain,
  getStoreOrderingSettings: mocks.getSettings,
  putStoreOrderingSettings: mocks.putSettings,
  tableQrUrl: (token: string) => `https://cafe.test/o/${token}`,
}))
vi.mock('./auth/useCurrentStore', () => ({
  useCurrentStore: () => mocks.store,
}))
const entry = {
  id: `poe_${'1'.repeat(26)}`,
  storeId: 'bst_test',
  storeName: 'テスト店舗',
  tableName: '窓際',
  tableNumber: '5',
  mode: 'qr',
  enabled: true,
  requireStoreOrderingSettings: true,
}
const visit = {
  active: true,
  visitId: 'b'.repeat(32),
  members: 2,
  pending: false,
  storeName: 'テスト店舗',
  tableName: '窓際',
}
beforeEach(() => {
  vi.resetAllMocks()
  mocks.store = { id: 'tn_test', name: 'テスト店舗' }
  mocks.list.mockResolvedValue([entry])
  mocks.stores.mockResolvedValue([{ id: 'bst_test', name: '本店' }])
  mocks.getSettings.mockResolvedValue(null)
  mocks.create.mockResolvedValue({ ...entry, publicToken: 'q'.repeat(32) })
  mocks.inspect.mockResolvedValue(visit)
  mocks.end.mockResolvedValue({ ok: true })
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})
it('creates a printable QR without keeping the token in the list', async () => {
  render(<TableQrAdmin />)
  await screen.findByRole('button', { name: /窓際.*テスト店舗/ })
  fireEvent.click(screen.getByRole('button', { name: 'QRを発行' }))
  fireEvent.change(
    await screen.findByLabelText('店舗', { selector: '.table-qr-form select' }),
    { target: { value: 'bst_test' } },
  )
  fireEvent.change(screen.getByLabelText('卓名'), {
    target: { value: 'テラス' },
  })
  fireEvent.change(screen.getByLabelText('卓番号'), { target: { value: '8' } })
  fireEvent.click(screen.getByRole('button', { name: '発行する' }))
  expect(
    await screen.findByRole('button', { name: '印刷・PDF保存' }),
  ).toBeInTheDocument()
  expect(mocks.create).toHaveBeenCalledWith({
    storeId: 'bst_test',
    tableName: 'テラス',
    tableNumber: '8',
  })
  expect(screen.getByText(/このQRは発行時だけ表示/)).toBeInTheDocument()
})
it('uses the selected entry ID and visit ID after explicit confirmation', async () => {
  render(<TableQrAdmin />)
  fireEvent.click(await screen.findByRole('button', { name: '利用状況を確認' }))
  expect(await screen.findByText('2人が参加しています。')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '利用終了へ進む' }))
  expect(mocks.end).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'この卓の利用を終了' }))
  await screen.findByRole('status')
  expect(mocks.inspect).toHaveBeenCalledWith(entry.id)
  expect(mocks.end).toHaveBeenCalledWith(entry.id, visit.visitId)
})
it('does not offer to end an unresolved order', async () => {
  mocks.inspect.mockResolvedValue({ ...visit, pending: true })
  render(<TableQrAdmin />)
  fireEvent.click(await screen.findByRole('button', { name: '利用状況を確認' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('送信結果が未確認')
  expect(
    screen.queryByRole('button', { name: '利用終了へ進む' }),
  ).not.toBeInTheDocument()
})
it('drops an inspected visit when the staff switches stores', async () => {
  const view = render(<TableQrAdmin />)
  fireEvent.click(await screen.findByRole('button', { name: '利用状況を確認' }))
  await screen.findByText('2人が参加しています。')
  mocks.store = { id: 'tn_other', name: '別店舗' }
  mocks.list.mockResolvedValue([])
  view.rerender(<TableQrAdmin />)
  expect(
    screen.queryByRole('button', { name: '利用終了へ進む' }),
  ).not.toBeInTheDocument()
})

it('requires confirmation before reissuing and displays the new QR', async () => {
  mocks.maintain.mockResolvedValue({ publicToken: 'z'.repeat(32) })
  render(<TableQrAdmin />)
  await screen.findByRole('button', { name: '利用状況を確認' })
  fireEvent.click(screen.getByLabelText('その他の操作'))
  fireEvent.click(screen.getByRole('button', { name: 'QRを再発行' }))
  expect(mocks.maintain).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '確認して再発行' }))
  expect(await screen.findByText(/古い QR は使えません/)).toBeInTheDocument()
  expect(mocks.maintain).toHaveBeenCalledWith(entry.id, 'reissue')
  expect(
    screen.getByRole('link', { name: '注文画面を開く ↗' }),
  ).toHaveAttribute('href', `https://cafe.test/o/${'z'.repeat(32)}`)
})
it('requires confirmation before recovering a held QR', async () => {
  mocks.maintain.mockResolvedValue({ publicToken: 'r'.repeat(32) })
  render(<TableQrAdmin />)
  await screen.findByRole('button', { name: '利用状況を確認' })
  fireEvent.click(screen.getByLabelText('その他の操作'))
  fireEvent.click(screen.getByRole('button', { name: 'QRの復旧' }))
  expect(mocks.maintain).not.toHaveBeenCalled()
  fireEvent.click(
    screen.getByRole('button', { name: '確認して復旧して再発行' }),
  )
  expect(
    await screen.findByRole('button', { name: '印刷・PDF保存' }),
  ).toBeInTheDocument()
  expect(mocks.maintain).toHaveBeenCalledWith(entry.id, 'recover')
})

it('requires choosing a physical store before issuing a QR', async () => {
  render(<TableQrAdmin />)
  fireEvent.click(screen.getByRole('button', { name: 'QRを発行' }))
  await screen.findByText('本店', { selector: '.table-qr-form option' })
  fireEvent.change(screen.getByLabelText('卓名'), {
    target: { value: '窓際' },
  })
  fireEvent.change(screen.getByLabelText('卓番号'), { target: { value: '5' } })
  fireEvent.submit(
    screen.getByRole('button', { name: '発行する' }).closest('form')!,
  )
  expect(await screen.findByRole('alert')).toHaveTextContent(
    '店舗・卓名・卓番号',
  )
  expect(mocks.create).not.toHaveBeenCalled()
})

it('warns if an existing QR has no physical store association', async () => {
  mocks.list.mockResolvedValue([{ ...entry, storeId: null }])
  render(<TableQrAdmin />)
  expect(
    await screen.findByText(/物理店舗に紐付いていません/),
  ).toBeInTheDocument()
})

it('downloads the issued table QR as a PNG without reissuing it', async () => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(
    (callback) => callback(new Blob(['qr'], { type: 'image/png' })),
  )
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:table-qr')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  let downloaded: HTMLAnchorElement | undefined
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloaded = this
  })
  render(<TableQrAdmin />)
  fireEvent.click(screen.getByRole('button', { name: 'QRを発行' }))
  await screen.findByText('本店', { selector: '.table-qr-form option' })
  fireEvent.change(
    screen.getByLabelText('店舗', { selector: '.table-qr-form select' }),
    { target: { value: 'bst_test' } },
  )
  fireEvent.change(screen.getByLabelText('卓名'), {
    target: { value: '窓際' },
  })
  fireEvent.change(screen.getByLabelText('卓番号'), { target: { value: '5' } })
  fireEvent.click(screen.getByRole('button', { name: '発行する' }))
  fireEvent.click(await screen.findByRole('button', { name: 'QR画像を保存' }))
  expect(downloaded?.download).toBe('卓上QR-5.png')
  expect(downloaded?.href).toBe('blob:table-qr')
  expect(mocks.create).toHaveBeenCalledTimes(1)
  expect(
    screen.getByRole('link', { name: '注文画面を開く ↗' }),
  ).toHaveAttribute('href', `https://cafe.test/o/${'q'.repeat(32)}`)
})
