import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import MenuAdmin from './MenuAdmin'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'prod_latte',
    name: 'カフェラテ',
    description: null,
    price: 560,
    category: 'ドリンク',
    published: true,
    orderable: true,
    ...overrides,
  }
}

test('marks an item the storefront does not carry as not yet orderable', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    json({ items: [item(), item({ id: 'prod_tart', name: '季節のタルト', orderable: false })] }),
  )
  render(<MenuAdmin />)

  expect(await screen.findByText('カフェラテ')).toBeInTheDocument()
  expect(screen.getAllByText('注文導線に未反映')).toHaveLength(1)
})

test('adds a menu item through the API and lists it', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ items: [] }))
  render(<MenuAdmin />)
  await screen.findByText('登録されたメニューがありません。')

  fireEvent.change(screen.getByLabelText(/メニュー名/), { target: { value: '本日のコーヒー' } })
  fireEvent.change(screen.getByLabelText(/価格/), { target: { value: '480' } })
  fireEvent.change(screen.getByLabelText(/カテゴリ/), { target: { value: 'ドリンク' } })

  fetchMock.mockResolvedValueOnce(
    json(item({ id: 'prod_new', name: '本日のコーヒー', price: 480, orderable: false }), 201),
  )
  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))

  expect(await screen.findByText('本日のコーヒー')).toBeInTheDocument()
  const [, request] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]
  expect(JSON.parse(String(request?.body))).toMatchObject({
    name: '本日のコーヒー',
    price: 480,
    category: 'ドリンク',
    published: true,
  })
})

test('takes an item off the menu without deleting it', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ items: [item()] }))
  render(<MenuAdmin />)
  await screen.findByText('カフェラテ')

  fetchMock.mockResolvedValueOnce(json(item({ published: false })))
  fireEvent.click(screen.getByRole('button', { name: '非公開にする' }))

  expect(await screen.findByText('非公開')).toBeInTheDocument()
  const [url, request] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]
  expect(String(url)).toContain('/v1/menu/items/prod_latte')
  expect(request?.method).toBe('PATCH')
  expect(JSON.parse(String(request?.body)).published).toBe(false)
})

test('refuses to save a nameless item before calling the API', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ items: [] }))
  render(<MenuAdmin />)
  await screen.findByText('登録されたメニューがありません。')

  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))

  expect(await screen.findByRole('alert')).toHaveTextContent('メニュー名を入力してください。')
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
})
