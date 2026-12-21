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
  expect(body).not.toHaveProperty('servingChecklists')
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

test('registers and clears fixed sides using the storefront product, without changing groups', async () => {
  const saves: Record<string, unknown>[] = []
  const settings = { revision: 4, groups: [{ id: 'g', label: '食事', categories: [] }], servingChecklists: {} }
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (init?.method === 'PUT') {
      const body = JSON.parse(String(init.body))
      saves.push(body)
      return json({ ...body, revision: 4 + saves.length })
    }
    if (String(input).endsWith('/v1/menu/items')) return json({ items: [
      { id: 'prod_1', storefrontProductId: 'pd_pasta', name: 'ボロネーゼ' },
    ] })
    if (String(input).endsWith('/v1/menu')) return json({ categories: [], items: [] })
    return json(settings)
  })
  render(<OrderBoardStages />)
  const choice = await screen.findByRole('option', { name: 'ボロネーゼ' })
  expect(choice).toHaveValue('pd_pasta')
  fireEvent.change(screen.getByRole('combobox', { name: 'メニューを選ぶ' }), { target: { value: 'pd_pasta' } })
  const save = screen.getByRole('button', { name: '保存する' })
  expect(save).toBeDisabled()
  fireEvent.change(screen.getByRole('textbox', { name: 'ボロネーゼに付く品 1' }), { target: { value: ' 前菜 ' } })
  fireEvent.click(screen.getByRole('button', { name: 'ボロネーゼに品を足す' }))
  const second = screen.getByRole('textbox', { name: 'ボロネーゼに付く品 2' })
  fireEvent.change(second, { target: { value: '前菜' } })
  expect(save).toBeDisabled()
  fireEvent.change(second, { target: { value: 'パン' } })
  fireEvent.keyDown(second, { key: 'Enter' })
  expect(saves).toHaveLength(0)
  fireEvent.click(save)
  expect(await screen.findByRole('status')).toHaveTextContent('保存しました')
  expect(saves[0]).toMatchObject({ expectedRevision: 4, groups: settings.groups, servingChecklists: { pd_pasta: { includedItems: ['前菜', 'パン'], checkOptions: false } } })

  fireEvent.click(screen.getByRole('button', { name: 'ボロネーゼに付く品 2 を消す' }))
  fireEvent.click(screen.getByRole('button', { name: 'ボロネーゼに付く品 1 を消す' }))
  fireEvent.click(save)
  expect(await screen.findByRole('status')).toHaveTextContent('保存しました')
  expect(saves[1]).toMatchObject({ expectedRevision: 5, servingChecklists: {} })
})

test('can check just the options a customer selected without requiring any fixed sides', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (init?.method === 'PUT') return json({ ...JSON.parse(String(init.body)), revision: 1 })
    if (String(input).endsWith('/v1/menu/items')) return json({ items: [] })
    if (String(input).endsWith('/v1/menu')) return json({ categories: [], items: [{ id: 'pd_set', name: 'ランチ' }] })
    return json({ servingChecklists: {} })
  })
  render(<OrderBoardStages />)
  await screen.findByRole('option', { name: 'ランチ' })
  fireEvent.change(screen.getByRole('combobox', { name: 'メニューを選ぶ' }), { target: { value: 'pd_set' } })
  fireEvent.click(screen.getByRole('checkbox', { name: /オプション/ }))
  fireEvent.click(screen.getByRole('button', { name: '保存する' }))
  expect(await screen.findByRole('status')).toHaveTextContent('保存しました')
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!
  expect(JSON.parse(String(request?.body)).servingChecklists).toEqual({ pd_set: { includedItems: [], checkOptions: true } })
  expect(screen.getByRole('checkbox', { name: /オプション/ })).toBeChecked()
})

test('keeps registered sides when the menu cannot be loaded', async () => {
  const servingChecklists = { pd_pasta: { includedItems: ['前菜', 'パン'], checkOptions: false } }
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (init?.method === 'PUT') return json({ ...JSON.parse(String(init.body)), revision: 2 })
    if (String(url).includes('/v1/menu')) return json({}, 503)
    return json({ revision: 1, servingChecklists })
  })
  render(<OrderBoardStages />)
  expect(await screen.findByRole('alert')).toHaveTextContent('メニューを読み込めませんでした')
  expect(screen.queryByRole('combobox', { name: 'メニューを選ぶ' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '保存する' }))
  expect(await screen.findByRole('status')).toHaveTextContent('保存しました')
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!
  expect(JSON.parse(String(request?.body)).servingChecklists).toEqual(servingChecklists)
})
