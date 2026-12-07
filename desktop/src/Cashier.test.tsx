import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import Cashier from './Cashier'
import { json, mockApi } from './test/mockApi'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const order = (orderNumber: string, storeId: string | null) => ({
  orderId: `co_${orderNumber}`, orderNumber, storeId, status: 'placed', paymentStatus: 'unpaid', channel: 'self',
  tableNumber: null, customerName: null, totalAmount: 560, placedAt: '2026-12-07T01:00:00Z', updatedAt: '2026-12-07T01:00:00Z', items: [],
})

test('unpaid orders are listed only for the store being totalled', async () => {
  mockApi([
    [/\/v1\/order-stores$/, () => json([{ id: 'sto_main', name: 'わんテラス本店' }])],
    [/\/v1\/counter\/orders$/, () => json({ orders: [order('A-1', 'sto_main'), order('B-2', null)] })],
    [/\/v1\/counter\/day/, () => json({ date: '2026-12-07', cash: 0, other: 0, refundCash: 0, refundOther: 0, netCash: 0, netTotal: 0, paymentCount: 0, closed: false, countedCash: null })],
  ])
  render(<Cashier />)

  expect(await screen.findByRole('button', { name: /B-2/ })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /A-1/ })).not.toBeInTheDocument()

  await screen.findByRole('option', { name: 'わんテラス本店' })
  fireEvent.change(screen.getByLabelText('店舗'), { target: { value: 'sto_main' } })
  expect(await screen.findByRole('button', { name: /A-1/ })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /B-2/ })).not.toBeInTheDocument()
})
