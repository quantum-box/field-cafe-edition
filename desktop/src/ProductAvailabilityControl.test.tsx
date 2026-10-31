import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import ProductAvailabilityControl from './ProductAvailabilityControl'

const api = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }))
vi.mock('./api', () => ({ getProductAvailability: api.get, putProductAvailability: api.put }))
beforeEach(() => { vi.resetAllMocks(); api.get.mockResolvedValue({ soldOut: false }) })
afterEach(cleanup)

it('pauses and resumes the item without changing its published state', async () => {
  api.put.mockResolvedValueOnce({ soldOut: true }).mockResolvedValueOnce({ soldOut: false })
  render(<ProductAvailabilityControl productId="pd_test" productName="ラテ" />)
  fireEvent.click(await screen.findByRole('button', { name: '売切れにする' }))
  expect(await screen.findByText('一時売切れ')).toBeInTheDocument()
  expect(api.put).toHaveBeenCalledWith('pd_test', true)
  fireEvent.click(screen.getByRole('button', { name: '売切れを解除' }))
  expect(await screen.findByText('一時売切れなし')).toBeInTheDocument()
  expect(api.put).toHaveBeenCalledWith('pd_test', false)
})

it('requires a fresh read when a write result is uncertain', async () => {
  api.put.mockRejectedValueOnce(new Error('timeout'))
  api.get.mockResolvedValueOnce({ soldOut: false }).mockResolvedValueOnce({ soldOut: true })
  render(<ProductAvailabilityControl productId="pd_test" productName="ラテ" />)
  fireEvent.click(await screen.findByRole('button', { name: '売切れにする' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('変更結果を確認できませんでした')
  expect(screen.queryByRole('button', { name: '売切れにする' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '状態を読み直す' }))
  expect(await screen.findByRole('button', { name: '売切れを解除' })).toBeInTheDocument()
})
