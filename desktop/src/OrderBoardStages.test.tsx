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
  expect(screen.getByRole('button', { name: '保存する' })).toBeDisabled()
  // 足した段階を「できあがり」の手前へ動かし、「準備中」にあたるようにする。
  fireEvent.click(screen.getByRole('button', { name: '段階 4 を上へ' }))
  fireEvent.change(screen.getByRole('textbox', { name: '段階 3 の名前' }), { target: { value: '盛り付け' } })
  fireEvent.change(screen.getByRole('combobox', { name: '段階 3 の状態' }), { target: { value: 'preparing' } })
  fireEvent.click(screen.getByRole('button', { name: '保存する' }))

  expect(await screen.findByRole('status')).toHaveTextContent('保存しました')
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!
  const body = JSON.parse(String(request?.body))
  expect(body.expectedRevision).toBe(0)
  expect(body.stages.map((stage: { label: string; status: string }) => `${stage.label}:${stage.status}`)).toEqual([
    '受付済み:placed', '準備中:preparing', '盛り付け:preparing', 'できあがり:ready', 'お渡し済み:picked_up',
  ])
})

test('makes a drink and a food group and assigns menu categories to them', async () => {
  const menu = {
    categories: [{ id: 'c1', name: 'コーヒー' }, { id: 'c2', name: 'ケーキ' }, { id: 'c3', name: 'ソフトドリンク' }],
    items: [
      { id: 'p1', name: 'ラテ', categoryId: 'c1', price: 500, description: null },
      { id: 'p2', name: 'チーズケーキ', categoryId: 'c2', price: 450, description: null },
      { id: 'p3', name: 'オレンジ', categoryId: 'c3', price: 400, description: null },
    ],
  }
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (init?.method === 'PUT') return json({ ...JSON.parse(String(init.body)), revision: 4 })
    if (String(input).endsWith('/v1/menu')) return json(menu)
    if (String(input).includes('/v1/menu/items')) return json({ items: [] })
    return json({ revision: 3, stages: [], groups: [] })
  })
  render(<OrderBoardStages />)

  expect(await screen.findByText('まだまとめはありません。')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'まとめを足す' }))
  fireEvent.click(screen.getByRole('button', { name: 'まとめを足す' }))
  // 名前が無いうちは保存できない。
  expect(screen.getByRole('button', { name: '保存する' })).toBeDisabled()
  fireEvent.change(screen.getByRole('textbox', { name: 'まとめ 1 の名前' }), { target: { value: 'ドリンク' } })
  fireEvent.change(screen.getByRole('textbox', { name: 'まとめ 2 の名前' }), { target: { value: 'フード' } })
  const coffee = await screen.findAllByRole('checkbox', { name: 'コーヒー' })
  fireEvent.click(coffee[0])
  fireEvent.click(screen.getAllByRole('checkbox', { name: 'ソフトドリンク' })[0])
  // ケーキを一度ドリンクに入れてからフードへ移すと、ドリンクから外れる。
  fireEvent.click(screen.getAllByRole('checkbox', { name: 'ケーキ' })[0])
  expect(screen.getAllByText('（ドリンクに入っています）')).toHaveLength(3)
  fireEvent.click(screen.getAllByRole('checkbox', { name: /^ケーキ/ })[1])
  fireEvent.click(screen.getByRole('button', { name: '保存する' }))

  expect(await screen.findByRole('status')).toHaveTextContent('保存しました')
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!
  const body = JSON.parse(String(request?.body))
  expect(body.expectedRevision).toBe(3)
  expect(body.groups).toEqual([
    { id: 'group-1', label: 'ドリンク', categories: ['コーヒー', 'ソフトドリンク'] },
    { id: 'group-2', label: 'フード', categories: ['ケーキ'] },
  ])
})
