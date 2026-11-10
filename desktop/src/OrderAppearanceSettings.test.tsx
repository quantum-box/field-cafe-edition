import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import OrderAppearanceSettings from './OrderAppearanceSettings'
import { useOrderAppearance } from './orderAppearance'
import { fetchOrderAppearance, putOrderAppearance } from './api'

vi.mock('./api', () => ({ fetchOrderAppearance: vi.fn(), putOrderAppearance: vi.fn() }))
vi.mock('./auth/useCurrentStore', () => ({ useCurrentStore: () => ({ id: 'tenant-a' }) }))
afterEach(() => { cleanup(); vi.resetAllMocks(); localStorage.clear() })

test('loads server settings and saves the selected design with its revision', async () => {
  localStorage.setItem('field-cafe.order-appearance.v1', JSON.stringify({ layout: 'large', palette: 'blue' }))
  vi.mocked(fetchOrderAppearance).mockResolvedValue({ layout: 'cards', palette: 'forest', revision: 4 })
  vi.mocked(putOrderAppearance).mockResolvedValue({ layout: 'list', palette: 'standard', revision: 5 })
  render(<OrderAppearanceSettings />)
  await waitFor(() => expect(screen.getByRole('button', { name: '表示設定を保存' })).toBeEnabled())
  expect(screen.getByLabelText('メニューの並び方')).toHaveValue('cards')
  fireEvent.click(screen.getByRole('radio', { name: /B コンパクト一覧/, hidden: true }))
  expect(putOrderAppearance).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '表示設定を保存' }))
  await screen.findByText('表示設定を保存しました。')
  expect(putOrderAppearance).toHaveBeenCalledWith({ layout: 'list', palette: 'standard', expectedRevision: 4 })
})

test('failed save is visible and keeps the draft for retry', async () => {
  vi.mocked(fetchOrderAppearance).mockResolvedValue({ layout: 'cards', palette: 'forest', revision: 1 })
  vi.mocked(putOrderAppearance).mockRejectedValue(new Error('conflict'))
  render(<OrderAppearanceSettings />)
  await waitFor(() => expect(screen.getByRole('button', { name: '表示設定を保存' })).toBeEnabled())
  fireEvent.change(screen.getByLabelText('メニューの配色'), { target: { value: 'warm' } })
  fireEvent.click(screen.getByRole('button', { name: '表示設定を保存' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('保存できませんでした')
  expect(screen.getByLabelText('メニューの配色')).toHaveValue('warm')
  expect(screen.queryByText('表示設定を保存しました。')).not.toBeInTheDocument()
})

function PublicDesign() {
  const [appearance] = useOrderAppearance()
  return <output aria-label="公開デザイン">{appearance.layout}/{appearance.palette}</output>
}

test('public clients read shared settings and refresh from the server on focus', async () => {
  localStorage.setItem('field-cafe.order-appearance.v1', JSON.stringify({ layout: 'large', palette: 'blue' }))
  vi.mocked(fetchOrderAppearance).mockResolvedValue({ layout: 'list', palette: 'standard', revision: 2 })
  render(<PublicDesign />)
  await waitFor(() => expect(screen.getByLabelText('公開デザイン')).toHaveTextContent('list/standard'))
  vi.mocked(fetchOrderAppearance).mockResolvedValue({ layout: 'categories', palette: 'warm', revision: 3 })
  fireEvent(window, new Event('focus'))
  await waitFor(() => expect(screen.getByLabelText('公開デザイン')).toHaveTextContent('categories/warm'))
  expect(putOrderAppearance).not.toHaveBeenCalled()
})
