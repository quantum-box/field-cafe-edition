import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import OrderBoardStages from './OrderBoardStages'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

test('drops the confirm step, adds a cooking step and saves the stages', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) =>
    init?.method === 'PUT' ? json({ ...JSON.parse(String(init.body)), revision: 1 }) : json({}))
  render(<OrderBoardStages />)

  // 段階 2 は「確認済み」。消して、名前を入れた段階を足す。
  fireEvent.click(await screen.findByRole('button', { name: '段階 2 を消す' }))
  fireEvent.click(screen.getByRole('button', { name: '段階を足す' }))
  expect(screen.getByRole('button', { name: '段階を保存' })).toBeDisabled()
  // 足した段階を「できあがり」の手前へ動かし、「準備中」にあたるようにする。
  fireEvent.click(screen.getByRole('button', { name: '段階 4 を上へ' }))
  fireEvent.change(screen.getByRole('textbox', { name: '段階 3 の名前' }), { target: { value: '盛り付け' } })
  fireEvent.change(screen.getByRole('combobox', { name: '段階 3 の状態' }), { target: { value: 'preparing' } })
  fireEvent.click(screen.getByRole('button', { name: '段階を保存' }))

  expect(await screen.findByRole('status')).toHaveTextContent('段階を保存しました')
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!
  const body = JSON.parse(String(request?.body))
  expect(body.expectedRevision).toBe(0)
  expect(body.stages.map((stage: { label: string; status: string }) => `${stage.label}:${stage.status}`)).toEqual([
    '受付済み:placed', '準備中:preparing', '盛り付け:preparing', 'できあがり:ready', 'お渡し済み:picked_up',
  ])
})
