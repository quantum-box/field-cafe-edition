import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import Reception from './Reception'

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

async function renderConnected() {
  render(<Reception />)
  await screen.findByText('受付できます')
}

function chooseCourse(size: 1 | 2) {
  fireEvent.click(screen.getByLabelText(new RegExp(`愛犬 ${size}頭`)))
  fireEvent.click(screen.getByRole('button', { name: /次へ進む/ }))
}

function fillOwner() {
  fireEvent.change(screen.getByLabelText(/お名前 必須/), { target: { value: '山田 花子' } })
  fireEvent.change(screen.getByLabelText(/ふりがな 必須/), { target: { value: 'やまだ はなこ' } })
  fireEvent.change(screen.getByLabelText(/電話番号 必須/), { target: { value: '090-1234-5678' } })
}

test('starts with a simple self check-in course step', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(healthResponse())
  await renderConnected()

  expect(screen.getByRole('heading', { name: 'ドッグラン受付' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: '利用コースを選ぶ' })).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'あなたの受付票' })).toBeInTheDocument()
  expect(screen.getByText('選択すると印字されます')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: /次へ進む/ }))
  expect(screen.getByRole('alert')).toHaveTextContent('愛犬の頭数を選んでください')
})

test('prints entered details onto the receipt as each step is completed', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(healthResponse())
  await renderConnected()

  chooseCourse(2)
  expect(screen.getByText('2,600円 / 飲食利用券込み')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'お客さま情報' })).toBeInTheDocument()

  fillOwner()
  expect(screen.getByText('山田 花子', { selector: '.receipt-entry strong' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /次へ進む/ }))

  expect(screen.getByRole('heading', { name: '愛犬について' })).toBeInTheDocument()
  expect(screen.getAllByLabelText(/愛犬のお名前 必須/)).toHaveLength(2)
})

test('lets a guest return to a completed step from the receipt', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(healthResponse())
  await renderConnected()

  chooseCourse(1)
  fillOwner()
  fireEvent.click(screen.getByRole('button', { name: /次へ進む/ }))
  fireEvent.click(screen.getAllByRole('button', { name: '変更' })[0])

  expect(screen.getByRole('heading', { name: '利用コースを選ぶ' })).toBeInTheDocument()
  expect(screen.getByLabelText(/愛犬 1頭/)).toBeChecked()
})

test('submits the completed self check-in and shows the issued number', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch')
  fetchMock
    .mockResolvedValueOnce(healthResponse())
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({ receptionId: 1, status: 'accepted', dogCount: 1, totalAmount: 1600 }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      ),
    )

  await renderConnected()
  chooseCourse(1)
  fillOwner()
  fireEvent.click(screen.getByRole('button', { name: /次へ進む/ }))

  fireEvent.change(screen.getByLabelText(/愛犬のお名前 必須/), { target: { value: 'モカ' } })
  fireEvent.change(screen.getByLabelText(/犬種 必須/), { target: { value: 'トイプードル' } })
  fireEvent.click(screen.getByRole('button', { name: /次へ進む/ }))

  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))

  expect(await screen.findByText('RCP-0001')).toBeInTheDocument()
  expect(screen.getByText(/この画面をスタッフへお見せください/)).toBeInTheDocument()
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
})
