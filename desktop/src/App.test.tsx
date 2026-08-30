import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App'
import { selectStore } from './auth/session'
import { defaultRoutes, mockApi } from './test/mockApi'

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

  fireEvent.click(screen.getByRole('button', { name: '注文入力' }))
  expect(screen.getByRole('heading', { name: '注文を入力する', level: 1 })).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'メニュー管理' }))
  expect(await screen.findByRole('heading', { name: 'メニュー管理', level: 1 })).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'ドッグラン受付' }))
  expect(screen.getByRole('heading', { name: 'ドッグラン受付', level: 1 })).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: '顧客管理' }))
  expect(await screen.findByRole('heading', { name: '顧客管理', level: 1 })).toBeInTheDocument()
})

/// 1つの配備が複数の店舗を捌くので、屋号は選んだ店舗のものでなければならない。
test('names the store the terminal is signed in as', async () => {
  mockEmptyMenu()
  selectStore({ id: 'tn_01store', name: 'Smoke Test 0822' })
  render(<App />)

  expect(await screen.findByText('Smoke Test 0822')).toBeInTheDocument()
})
