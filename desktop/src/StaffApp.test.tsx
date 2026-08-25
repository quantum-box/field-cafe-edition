import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App'
import { CUSTOMER, defaultRoutes, json, mockApi } from './test/mockApi'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

async function openStaffView() {
  render(<App />)
  await screen.findByText('受付できます')
  fireEvent.click(screen.getByRole('button', { name: '顧客管理' }))
  await screen.findByRole('heading', { name: '顧客管理' })
}

test("summarises today's receptions from the API", async () => {
  mockApi(defaultRoutes())
  await openStaffView()

  expect(await screen.findByText('3件')).toBeInTheDocument()
  expect(screen.getByText('4頭')).toBeInTheDocument()
  expect(screen.getByText('6,800円')).toBeInTheDocument()
  expect(screen.getByText('12名')).toBeInTheDocument()
  expect(screen.getByText('本日 2名が新規')).toBeInTheDocument()
})

test('lists the stored customers with their dogs and visits', async () => {
  mockApi(defaultRoutes())
  await openStaffView()

  expect(await screen.findByText('ヤマダ ハナコ')).toBeInTheDocument()
  expect(screen.getByText('モカ（トイプードル）')).toBeInTheDocument()
  expect(screen.getByText('3回')).toBeInTheDocument()
})

test('shows the contact details, dogs and visit history of the selected customer', async () => {
  mockApi(defaultRoutes())
  await openStaffView()

  fireEvent.click(await screen.findByRole('button', { name: /山田 花子/ }))

  expect(await screen.findByText('hanako@example.com')).toBeInTheDocument()
  expect(screen.getByText('東京都渋谷区1-2-3')).toBeInTheDocument()
  expect(screen.getByText('5歳 / メス')).toBeInTheDocument()
  expect(screen.getByText('RCP-0007')).toBeInTheDocument()
})

test('passes the search term to the API', async () => {
  const requested: string[] = []
  const routes = defaultRoutes()
  routes.unshift([
    /\/v1\/customers\?/,
    (url) => {
      requested.push(url)
      return json({ customers: url.includes('query=') ? [] : [CUSTOMER] })
    },
  ])
  mockApi(routes)
  await openStaffView()

  fireEvent.change(screen.getByPlaceholderText(/お名前・ふりがな・電話番号で検索/), {
    target: { value: 'ヤマダ' },
  })

  await waitFor(() =>
    expect(requested.some((url) => url.includes(`query=${encodeURIComponent('ヤマダ')}`))).toBe(true),
  )
  expect(await screen.findByText('該当するお客さまがいません。')).toBeInTheDocument()
})

test('reports a failure to load the customer records', async () => {
  mockApi([
    [/\/healthz$/, () => json({ status: 'ok', service: 'field-cafe-api', database: 'ok' })],
    [/\/v1\/reception-form$/, () => json({ message: 'x' }, 500)],
    [/\/v1\//, () => json({ message: 'サーバ側で問題が発生しました。' }, 500)],
  ])
  await openStaffView()

  expect(await screen.findByText(/サーバ側で問題が発生しました。/)).toBeInTheDocument()
})
