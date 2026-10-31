import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import OrderCustomerEditor from './OrderCustomerEditor'
import { json, mockApi, RECEPTION } from './test/mockApi'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

test('keeps the same request key after an uncertain result and reloads the saved state', async () => {
  let applied = false
  const inputs: unknown[] = []
  mockApi([
    [/\/v1\/orders\/co_test\/customer-history/, () => json({ items: [], hasMore: false })],
    [/\/v1\/orders\/co_test\/customer$/, (_url, init) => {
      if (init?.method === 'PUT') {
        inputs.push(JSON.parse(String(init.body)))
        if (inputs.length === 1) return json({ message: '結果を確認してください' }, 502)
        applied = true
        return json({ id: 1, customerId: 'cus_7', resultVersion: 1 })
      }
      return json({ customerId: applied ? 'cus_7' : null, version: applied ? 1 : 0 })
    }],
    [/\/v1\/receptions\?/, () => json({ receptions: [RECEPTION], hasMore: false })],
  ])
  const changed = vi.fn()
  render(<OrderCustomerEditor orderId="co_test" orderNumber="SK-test" onClose={() => {}} onChanged={changed} />)
  await screen.findByText('現在の顧客: 未特定')
  const select = screen.getByLabelText('対象のお客さまを確認')
  expect(select).toHaveValue('')
  fireEvent.click(screen.getByRole('button', { name: '受付を検索' }))
  await screen.findByRole('option', { name: /RCP-0007.*山田 花子/ })
  fireEvent.change(select, { target: { value: '42' } })
  fireEvent.click(screen.getByRole('button', { name: '顧客の設定を保存' }))
  await screen.findByRole('button', { name: '同じ操作を再試行' })
  expect(inputs).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: '同じ操作を再試行' }))
  await screen.findByText('現在の顧客: cus_7')
  expect(inputs).toHaveLength(2)
  expect(inputs[1]).toEqual(inputs[0])
  await waitFor(() => expect(changed).toHaveBeenCalledOnce())
})

test('unlinking is an explicit selection and sends a null reception', async () => {
  let body: { confirmedReceptionId?: number | null } | undefined
  mockApi([
    [/\/v1\/orders\/co_test\/customer-history/, () => json({ items: [], hasMore: false })],
    [/\/v1\/orders\/co_test\/customer$/, (_url, init) => {
      if (init?.method === 'PUT') { body = JSON.parse(String(init.body)); return json({}) }
      return json({ customerId: 'cus_7', version: 3 })
    }],
  ])
  render(<OrderCustomerEditor orderId="co_test" orderNumber="SK-test" onClose={() => {}} onChanged={() => {}} />)
  await screen.findByText('現在の顧客: cus_7')
  expect(screen.getByRole('button', { name: '顧客の設定を保存' })).toBeDisabled()
  fireEvent.change(screen.getByLabelText('対象のお客さまを確認'), { target: { value: 'none' } })
  fireEvent.click(screen.getByRole('button', { name: '顧客の設定を保存' }))
  await waitFor(() => expect(body?.confirmedReceptionId).toBeNull())
})
