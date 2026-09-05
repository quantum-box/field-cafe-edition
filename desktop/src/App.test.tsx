import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import App from './App'
import { selectStore } from './auth/session'
import { defaultRoutes, mockApi } from './test/mockApi'

beforeEach(() => {
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  selectStore(null)
})

function mockEmptyMenu() {
  mockApi(defaultRoutes())
}

test('opens on the guest ordering screen', async () => {
  mockEmptyMenu()
  render(<App />)

  expect(await screen.findByRole('heading', { name: 'ご注文', level: 1 })).toBeInTheDocument()
})

test('switches between the guest and staff screens', async () => {
  mockEmptyMenu()
  render(<App />)
  await screen.findByRole('heading', { name: 'ご注文', level: 1 })

  fireEvent.click(screen.getByRole('link', { name: '注文入力' }))
  expect(screen.getByRole('heading', { name: '注文を入力する', level: 1 })).toBeInTheDocument()

  fireEvent.click(screen.getByRole('link', { name: 'メニュー管理' }))
  expect(await screen.findByRole('heading', { name: 'メニュー管理', level: 1 })).toBeInTheDocument()

  fireEvent.click(screen.getByRole('link', { name: 'ドッグラン受付' }))
  expect(screen.getByRole('heading', { name: 'ドッグラン受付', level: 1 })).toBeInTheDocument()

  fireEvent.click(screen.getByRole('link', { name: '顧客管理' }))
  expect(await screen.findByRole('heading', { name: '顧客管理', level: 1 })).toBeInTheDocument()
})

/// 「メニュー管理を開いて」を URL 1本で渡せること。
test('gives every screen its own address', async () => {
  mockEmptyMenu()
  render(<App />)
  await screen.findByRole('heading', { name: 'ご注文', level: 1 })
  expect(window.location.pathname).toBe('/order')

  fireEvent.click(screen.getByRole('link', { name: 'メニュー管理' }))
  await screen.findByRole('heading', { name: 'メニュー管理', level: 1 })
  expect(window.location.pathname).toBe('/menu')
  expect(document.title).toBe('メニュー管理 | Field Cafe Edition')
})

/// 端末を再読み込みしても、見ていた画面から続けられること。
test('opens the screen the address names', async () => {
  mockEmptyMenu()
  window.history.replaceState(null, '', '/queue')
  render(<App />)

  expect(await screen.findByRole('heading', { name: '注文状況', level: 1 })).toBeInTheDocument()
})

/// 戻るボタンは、アプリを閉じずに1つ前の画面へ戻る。
test('walks back through the screens with the browser history', async () => {
  mockEmptyMenu()
  render(<App />)
  await screen.findByRole('heading', { name: 'ご注文', level: 1 })

  fireEvent.click(screen.getByRole('link', { name: 'メニュー管理' }))
  await screen.findByRole('heading', { name: 'メニュー管理', level: 1 })

  window.history.back()
  await waitFor(() => expect(window.location.pathname).toBe('/order'))
  expect(await screen.findByRole('heading', { name: 'ご注文', level: 1 })).toBeInTheDocument()
})

/// 1つの配備が複数の店舗を捌くので、屋号は選んだ店舗のものでなければならない。
test('names the store the terminal is signed in as', async () => {
  mockEmptyMenu()
  selectStore({ id: 'tn_01store', name: 'Smoke Test 0822' })
  render(<App />)

  expect(await screen.findByText('Smoke Test 0822')).toBeInTheDocument()
})
