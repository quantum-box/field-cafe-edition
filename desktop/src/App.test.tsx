import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function mockEmptyMenu() {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response(JSON.stringify({ categories: [], items: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  )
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
})
