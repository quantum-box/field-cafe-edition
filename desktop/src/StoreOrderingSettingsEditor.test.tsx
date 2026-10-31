import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import StoreOrderingSettingsEditor from './StoreOrderingSettingsEditor'
const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }))
vi.mock('./api', () => ({ getStoreOrderingSettings: api.get, putStoreOrderingSettings: api.put }))
beforeEach(() => { vi.resetAllMocks(); api.get.mockResolvedValue(null); api.put.mockResolvedValue({ revision: 1 }) })
afterEach(cleanup)
it('starts closed and saves an explicitly entered schedule with its revision', async () => {
  render(<StoreOrderingSettingsEditor storeId="bst_test" />)
  expect(await screen.findByText(/受付設定は未登録/)).toBeInTheDocument()
  expect(screen.getByLabelText('注文受付を一時停止する')).toBeChecked()
  fireEvent.click(screen.getByRole('button', { name: '受付時間を追加' }))
  fireEvent.change(screen.getByLabelText('開始 1'), { target: { value: '10:00' } })
  fireEvent.change(screen.getByLabelText('終了 1'), { target: { value: '18:00' } })
  fireEvent.click(screen.getByRole('button', { name: '受付設定を保存' }))
  await screen.findByText('受付設定を保存しました。')
  expect(api.put).toHaveBeenCalledWith('bst_test', { paused: true, timezone: 'Asia/Tokyo', intervals: [{ weekday: 0, start_minute: 600, end_minute: 1080 }], expected_revision: 0 })
})
it('rejects an overnight interval rather than silently changing days', async () => {
  render(<StoreOrderingSettingsEditor storeId="bst_test" />)
  await screen.findByText(/受付設定は未登録/)
  fireEvent.click(screen.getByRole('button', { name: '受付時間を追加' }))
  fireEvent.change(screen.getByLabelText('開始 1'), { target: { value: '22:00' } })
  fireEvent.change(screen.getByLabelText('終了 1'), { target: { value: '02:00' } })
  fireEvent.click(screen.getByRole('button', { name: '受付設定を保存' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('日付をまたぐ場合')
  expect(api.put).not.toHaveBeenCalled()
})
