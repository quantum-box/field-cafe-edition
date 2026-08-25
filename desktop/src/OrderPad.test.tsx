import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import OrderPad from './OrderPad'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

beforeEach(() => {
  sessionStorage.clear()
})

const MENU = {
  categories: [
    { id: 'cat_drink', name: 'ドリンク' },
    { id: 'cat_food', name: 'フード' },
  ],
  items: [
    {
      id: 'pd_latte',
      name: 'カフェラテ',
      description: '浅煎りのラテ',
      price: 560,
      categoryId: 'cat_drink',
    },
    { id: 'pd_toast', name: 'トースト', description: null, price: 420, categoryId: 'cat_food' },
    { id: 'pd_misc', name: '本日のスープ', description: null, price: 380, categoryId: null },
  ],
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function mockFetch() {
  return vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(MENU))
}

async function renderPad(channel: 'self' | 'staff' = 'self') {
  render(<OrderPad channel={channel} />)
  await screen.findByText('カフェラテ')
}

test('groups the menu the way Field ordered it and keeps loose items visible', async () => {
  mockFetch()
  await renderPad()

  const headings = screen.getAllByRole('heading', { level: 2 }).map((node) => node.textContent)
  expect(headings).toEqual(['ドリンク', 'フード', 'その他', 'ご注文内容'])
  expect(screen.getByText('本日のスープ')).toBeInTheDocument()
})

test('keeps a running total as items are added and removed', async () => {
  mockFetch()
  await renderPad()

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  fireEvent.click(screen.getByRole('button', { name: 'トースト を1つ追加' }))
  expect(screen.getByText('1,540円')).toBeInTheDocument()
  expect(screen.getByText('3点')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ減らす' }))
  expect(screen.getByText('980円')).toBeInTheDocument()
})

test('sends the selection to the API and shows the issued order number', async () => {
  const fetchMock = mockFetch()
  fetchMock.mockResolvedValueOnce(json(MENU)).mockResolvedValueOnce(
    json(
      {
        orderId: 'co_01k9zzabcdef',
        status: 'placed',
        paymentStatus: 'unpaid',
        channel: 'self',
        tableNumber: '12',
        customerName: null,
        totalAmount: 560,
        placedAt: '2026-08-25T01:00:00Z',
        items: [{ productId: 'pd_latte', name: 'カフェラテ', quantity: 1, amount: 560 }],
      },
      201,
    ),
  )
  await renderPad()

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  fireEvent.change(screen.getByLabelText(/テーブル番号/), { target: { value: '12' } })
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))

  expect(await screen.findByText('ABCDEF')).toBeInTheDocument()
  expect(screen.getByText('テーブル')).toBeInTheDocument()

  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
  const [, request] = fetchMock.mock.calls[1]
  const body = JSON.parse(String(request?.body))
  expect(body.channel).toBe('self')
  expect(body.tableNumber).toBe('12')
  expect(body.items).toEqual([{ productId: 'pd_latte', quantity: 1 }])
  expect(body.sessionId).toBeTruthy()
})

test('keeps the selection when the order cannot be sent', async () => {
  const fetchMock = mockFetch()
  fetchMock
    .mockResolvedValueOnce(json(MENU))
    .mockResolvedValueOnce(json({ error: 'field_unavailable', message: 'Field に接続できません' }, 502))
  await renderPad('staff')

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))

  expect(await screen.findByRole('alert')).toHaveTextContent('Field に接続できません')
  // The selection survives the failure, so a retry needs no re-tapping.
  expect(screen.getByText('× 1')).toBeInTheDocument()
  expect(screen.getByLabelText('カフェラテ の数量')).toHaveTextContent('1')
})

test('explains an empty menu instead of showing a blank screen', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ categories: [], items: [] }))
  render(<OrderPad channel="self" />)

  expect(await screen.findByText(/公開中のメニューがありません/)).toBeInTheDocument()
})
