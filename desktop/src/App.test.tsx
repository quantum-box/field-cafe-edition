import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import App from './App'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function healthResponse() {
  return new Response(JSON.stringify({ status: 'ok', service: 'field-cafe-api' }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

test('shows the reception form when the API health check succeeds', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(healthResponse())

  render(<App />)

  expect(await screen.findByText('受付API 稼働中')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: '本日の受付' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /受付を完了する/ })).toBeDisabled()
})

test('adds a second dog when the two-dog course is selected', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(healthResponse())
  render(<App />)

  await screen.findByText('受付API 稼働中')
  fireEvent.click(screen.getByLabelText(/犬 2頭/))

  expect(screen.getByText('02', { selector: '.dog-card legend' })).toBeInTheDocument()
  expect(screen.getAllByText('2,600円')).toHaveLength(2)
})

test('submits a one-dog reception and shows the issued number', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
  fetchMock
    .mockResolvedValueOnce(healthResponse())
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          receptionId: 1,
          status: 'accepted',
          dogCount: 1,
          totalAmount: 1600,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    )

  render(<App />)
  await screen.findByText('受付API 稼働中')

  fireEvent.change(screen.getByLabelText(/氏名 必須/), { target: { value: '山田 花子' } })
  fireEvent.change(screen.getByLabelText(/ふりがな 必須/), { target: { value: 'やまだ はなこ' } })
  fireEvent.change(screen.getByLabelText(/電話番号 必須/), { target: { value: '090-1234-5678' } })
  fireEvent.change(screen.getByLabelText(/愛犬名 必須/), { target: { value: 'モカ' } })
  fireEvent.change(screen.getByLabelText(/犬種 必須/), { target: { value: 'トイプードル' } })
  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))

  fireEvent.click(screen.getByRole('button', { name: /受付を完了する/ }))

  expect(await screen.findByText('RCP-0001')).toBeInTheDocument()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
})
