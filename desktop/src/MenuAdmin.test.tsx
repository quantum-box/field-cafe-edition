import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import MenuAdmin from './MenuAdmin'
import { json, mockApi } from './test/mockApi'

vi.mock('./ProductAvailabilityControl', () => ({ default: () => null }))

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 'prod_latte',
    name: 'カフェラテ',
    description: null,
    price: 560,
    category: 'ドリンク',
    published: true,
    orderable: true,
    storefrontProductId: 'pd_latte',
    ...overrides,
  }
}

test('flags a published item Field has not projected yet, and only that', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    json({
      items: [
        item(),
        // Saved before the projection existed: published, but no storefront twin.
        item({ id: 'prod_soup', name: '本日のスープ', orderable: false, storefrontProductId: null }),
        // Unpublished is just unpublished, not a warning.
        item({ id: 'prod_tart', name: '季節のタルト', published: false, orderable: false }),
      ],
    }),
  )
  render(<MenuAdmin />)

  expect(await screen.findByText('カフェラテ')).toBeInTheDocument()
  expect(screen.getAllByText('注文導線に未反映')).toHaveLength(1)
  expect(screen.getByText('非公開')).toBeInTheDocument()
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
  const body = JSON.parse(String(request?.body))
  expect(body).toMatchObject({
    name: '本日のコーヒー',
    price: 480,
    category: 'ドリンク',
    published: true,
  })
  // The editor was never opened, so the save says nothing about choices.
  expect(body.optionGroups).toBeUndefined()
})

test('registers sizes and toppings with the item', async () => {
  const fetchMock = mockApi([
    [/\/v1\/menu\/items$/, (_url, init) =>
      init?.method === 'POST' ? json(item({ id: 'prod_new', name: 'カフェラテ' }), 201) : json({ items: [] })],
  ])
  render(<MenuAdmin />)
  await screen.findByText('登録されたメニューがありません。')

  fireEvent.change(screen.getByLabelText(/メニュー名/), { target: { value: 'カフェラテ' } })
  fireEvent.click(screen.getByRole('button', { name: '選択肢のグループを追加' }))
  fireEvent.change(screen.getByLabelText('グループ名'), { target: { value: 'ミルク' } })
  fireEvent.click(screen.getByLabelText('必須'))
  fireEvent.change(screen.getByLabelText('ミルクの選択肢1の名前'), { target: { value: '牛乳' } })
  fireEvent.click(screen.getByRole('button', { name: '選択肢を追加' }))
  fireEvent.change(screen.getByLabelText('ミルクの選択肢2の名前'), { target: { value: 'オーツミルク' } })
  fireEvent.change(screen.getByLabelText('ミルクの選択肢2の差額'), { target: { value: '80' } })

  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))
  await waitFor(() =>
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(true),
  )
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST') ?? []
  expect(JSON.parse(String(request?.body)).optionGroups).toEqual([
    {
      name: 'ミルク',
      selectionType: 'single',
      required: true,
      minSelect: 1,
      options: [
        { name: '牛乳', priceDelta: 0 },
        { name: 'オーツミルク', priceDelta: 80 },
      ],
    },
  ])
})

test('preserves ERP IDs and metadata when editing a choice', async () => {
  const fetchMock = mockApi([
    [/\/v1\/menu\/items\/prod_latte\/selections$/, () => json([
      { id: 'opg_milk', name: 'ミルク', selectionType: 'multiple', minSelect: 1, maxSelect: 3, status: 'ACTIVE',
        options: [{ id: 'opo_oat', name: 'オーツミルク', priceDelta: 80, currency: 'JPY', status: 'ACTIVE' }] },
    ])],
    [/\/v1\/menu\/items\/prod_latte$/, () => json(item())],
    [/\/v1\/menu\/items$/, () => json({ items: [item({ storefrontProductId: null, published: false })] })],
  ])
  render(<MenuAdmin />)
  await screen.findByText('カフェラテ')
  fireEvent.click(screen.getByRole('button', { name: '編集' }))
  expect(await screen.findByDisplayValue('オーツミルク')).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('ミルクの選択肢1の差額'), { target: { value: '90' } })
  fireEvent.click(screen.getByRole('button', { name: '変更を保存する' }))
  await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true))
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') ?? []
  expect(JSON.parse(String(request?.body)).optionGroups).toEqual([{
    id: 'opg_milk', name: 'ミルク', selectionType: 'multiple', minSelect: 1, maxSelect: 3, status: 'ACTIVE', required: true,
    options: [{ id: 'opo_oat', name: 'オーツミルク', priceDelta: 90, currency: 'JPY', status: 'ACTIVE' }],
  }])
})

test('does not allow choice edits when the ERP response is invalid', async () => {
  mockApi([
    [/\/v1\/menu\/items\/prod_latte\/selections$/, () => json({ optionGroups: [] })],
    [/\/v1\/menu\/items$/, () => json({ items: [item()] })],
  ])
  render(<MenuAdmin />)
  await screen.findByText('カフェラテ')
  fireEvent.click(screen.getByRole('button', { name: '編集' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('選択肢のデータを読み取れませんでした')
  expect(screen.getByRole('button', { name: '選択肢のグループを追加' })).toBeDisabled()
})

test('ignores a delayed choice response after deleting the edited item', async () => {
  let resolveChoices!: (response: Response) => void
  const choices = new Promise<Response>((resolve) => { resolveChoices = resolve })
  mockApi([
    [/\/v1\/menu\/items\/prod_latte\/selections$/, () => choices],
    [/\/v1\/menu\/items\/prod_latte$/, () => json({ id: 'prod_latte' })],
    [/\/v1\/menu\/items$/, () => json({ items: [item()] })],
  ])
  render(<MenuAdmin />)
  await screen.findByText('カフェラテ')
  fireEvent.click(screen.getByRole('button', { name: '編集' }))
  fireEvent.click(screen.getByRole('button', { name: '削除' }))
  await screen.findByText('登録されたメニューがありません。')
  await act(async () => resolveChoices(json([{ id: 'opg_old', name: '古い選択肢', selectionType: 'single', minSelect: 0, maxSelect: 1, status: 'ACTIVE', options: [] }])))
  expect(screen.queryByDisplayValue('古い選択肢')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '選択肢のグループを追加' })).toBeEnabled()
})

test('takes an item off the menu without deleting it', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ items: [item()] }))
  render(<MenuAdmin />)
  await screen.findByText('カフェラテ')

  fetchMock.mockResolvedValueOnce(json(item({ published: false, orderable: false })))
  fireEvent.click(screen.getByRole('button', { name: '非公開にする' }))

  expect(await screen.findByText('非公開')).toBeInTheDocument()
  const [url, request] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]
  expect(String(url)).toContain('/v1/menu/items/prod_latte')
  expect(request?.method).toBe('PATCH')
  const body = JSON.parse(String(request?.body))
  expect(body.published).toBe(false)
  // Toggling publication must leave the toppings exactly as they are.
  expect(body.optionGroups).toBeUndefined()
})

test('refuses to save a nameless item before calling the API', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ items: [] }))
  render(<MenuAdmin />)
  await screen.findByText('登録されたメニューがありません。')

  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))

  expect(await screen.findByRole('alert')).toHaveTextContent('メニュー名を入力してください。')
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
})
