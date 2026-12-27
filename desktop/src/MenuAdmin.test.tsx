import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import MenuAdmin from './MenuAdmin'
import { json, mockApi } from './test/mockApi'

vi.mock('./OrderAppearanceSettings', () => ({ default: () => null }))

vi.mock('./ProductAvailabilityControl', () => ({ default: () => null }))

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/menu')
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
  const fetchMock = mockApi([[/\/v1\/menu\/items$/, (_url, init) => init?.method === 'POST'
    ? json(item({ id: 'prod_new', name: '本日のコーヒー', price: 480, orderable: false }), 201)
    : json({ items: [] })]])
  render(<MenuAdmin />)
  await screen.findByText('登録されたメニューがありません。')
  fireEvent.click(screen.getByRole('button', { name: '＋ メニューを追加' }))

  fireEvent.change(screen.getByLabelText(/メニュー名/), { target: { value: '本日のコーヒー' } })
  fireEvent.change(screen.getByLabelText(/価格/), { target: { value: '480' } })
  fireEvent.change(screen.getByLabelText(/カテゴリ/), { target: { value: 'ドリンク' } })

  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))

  expect(await screen.findByText('本日のコーヒー')).toBeInTheDocument()
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST') ?? []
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

test('registers HOT and ICE alongside existing choices', async () => {
  const fetchMock = mockApi([
    [/\/v1\/menu\/items$/, (_url, init) =>
      init?.method === 'POST' ? json(item({ id: 'prod_new', name: 'カフェラテ' }), 201) : json({ items: [] })],
  ])
  render(<MenuAdmin />)
  await screen.findByText('登録されたメニューがありません。')
  fireEvent.click(screen.getByRole('button', { name: '＋ メニューを追加' }))

  fireEvent.change(screen.getByLabelText(/メニュー名/), { target: { value: 'カフェラテ' } })
  fireEvent.change(screen.getByLabelText(/価格/), { target: { value: '480' } })
  fireEvent.click(screen.getByRole('button', { name: '選択肢のグループを追加' }))
  fireEvent.change(screen.getByLabelText('グループ名'), { target: { value: 'ミルク' } })
  fireEvent.click(screen.getByLabelText('必須'))
  fireEvent.change(screen.getByLabelText('ミルクの選択肢1の名前'), { target: { value: '牛乳' } })
  fireEvent.click(screen.getByRole('button', { name: '選択肢を追加' }))
  fireEvent.change(screen.getByLabelText('ミルクの選択肢2の名前'), { target: { value: 'オーツミルク' } })
  fireEvent.change(screen.getByLabelText('ミルクの選択肢2の差額'), { target: { value: '80' } })
  const addTemperature = screen.getByRole('button', { name: 'HOT / ICE を追加' })
  fireEvent.click(addTemperature)
  expect(addTemperature).toBeDisabled()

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
    {
      name: '温度',
      selectionType: 'single',
      required: true,
      minSelect: 1,
      maxSelect: 1,
      options: [
        { name: 'HOT', priceDelta: 0 },
        { name: 'ICE', priceDelta: 0 },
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
    [/\/v1\/order-board$/, () => json({})],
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
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  fireEvent.click(screen.getByRole('button', { name: 'このメニューを削除' }))
  await screen.findByText('登録されたメニューがありません。')
  await act(async () => resolveChoices(json([{ id: 'opg_old', name: '古い選択肢', selectionType: 'single', minSelect: 0, maxSelect: 1, status: 'ACTIVE', options: [] }])))
  expect(screen.queryByDisplayValue('古い選択肢')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '＋ メニューを追加' }))
  expect(screen.getByRole('button', { name: '選択肢のグループを追加' })).toBeEnabled()
})

test('takes an item off the menu without deleting it', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ items: [item()] }))
  render(<MenuAdmin />)
  await screen.findByText('カフェラテ')

  fetchMock.mockResolvedValueOnce(json(item({ published: false, orderable: false })))
  fireEvent.click(screen.getByRole('switch', { name: 'カフェラテを公開' }))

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
  const fetchMock = mockApi([
    [/\/v1\/order-board$/, () => json({})],
    [/\/v1\/menu\/items$/, () => json({ items: [] })],
  ])
  render(<MenuAdmin />)
  await screen.findByText('登録されたメニューがありません。')
  fireEvent.click(screen.getByRole('button', { name: '＋ メニューを追加' }))

  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))

  expect(await screen.findByRole('alert')).toHaveTextContent('メニュー名を入力してください。')
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})

test('lets the price be cleared and asks for it before saving', async () => {
  const fetchMock = mockApi([[/\/v1\/menu\/items$/, () => json({ items: [] })]])
  render(<MenuAdmin />)
  await screen.findByText('登録されたメニューがありません。')
  fireEvent.click(screen.getByRole('button', { name: '＋ メニューを追加' }))

  const price = screen.getByLabelText(/価格/) as HTMLInputElement
  expect(price.value).toBe('')
  fireEvent.change(price, { target: { value: '0' } })
  fireEvent.change(price, { target: { value: '' } })
  expect(price.value).toBe('')

  fireEvent.change(screen.getByLabelText(/メニュー名/), { target: { value: 'カフェラテ' } })
  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))
  expect(await screen.findByText('価格を0以上の整数で入力してください。')).toBeTruthy()
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})

test('finds items by name and by category, and keeps the add form closed until asked', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    json({
      items: [
        item({ id: 'prod_latte', name: 'カフェラテ', category: 'ドリンク' }),
        item({ id: 'prod_cake', name: 'チーズケーキ', category: 'フード' }),
        item({ id: 'prod_dog', name: '犬ごはん', category: 'ドッグメニュー' }),
      ],
    }),
  )
  render(<MenuAdmin />)
  await screen.findByText('カフェラテ')
  expect(screen.queryByLabelText(/メニュー名 /)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'メニューに追加する' })).not.toBeInTheDocument()

  fireEvent.change(screen.getByLabelText('メニューを検索'), { target: { value: 'ケーキ' } })
  expect(screen.getByText('チーズケーキ')).toBeInTheDocument()
  expect(screen.queryByText('カフェラテ')).not.toBeInTheDocument()

  fireEvent.change(screen.getByLabelText('メニューを検索'), { target: { value: '' } })
  const nav = screen.getByRole('navigation', { name: 'カテゴリへ移動' })
  fireEvent.click(within(nav).getByRole('button', { name: /ドッグメニュー/ }))
  expect(within(nav).getByRole('button', { name: /ドッグメニュー/ })).toHaveAttribute('aria-current', 'true')

  fireEvent.click(screen.getByRole('button', { name: '＋ フードに追加' }))
  expect(screen.getByRole('combobox', { name: /カテゴリ 任意/ })).toHaveValue('フード')
})

test('opens an edit URL directly and returns to the tenant list after saving', async () => {
  window.history.replaceState(null, '', '/t/tn_test/menu/prod_latte/edit')
  mockApi([
    [/\/v1\/menu\/items\/prod_latte\/selections$/, () => json([])],
    [/\/v1\/menu\/items\/prod_latte$/, () => json(item())],
    [/\/v1\/menu\/items$/, () => json({ items: [item()] })],
  ])
  render(<MenuAdmin />)
  expect(await screen.findByDisplayValue('カフェラテ')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '編集' })).not.toBeInTheDocument()
  await waitFor(() => expect(screen.getByRole('button', { name: '変更を保存する' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '変更を保存する' }))
  expect(await screen.findByRole('button', { name: '編集' })).toBeInTheDocument()
  expect(window.location.pathname).toBe('/t/tn_test/menu')
  expect(screen.queryByLabelText(/メニュー名/)).not.toBeInTheDocument()
})

test('shows a limited item as outside its sale period or as selling until its last day', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    json({
      items: [
        item({ id: 'prod_ended', name: '夏のかき氷', saleStartsAt: '2020-06-30T15:00:00+00:00', saleEndsAt: '2020-08-31T15:00:00+00:00' }),
        item({ id: 'prod_now', name: '季節のラテ', saleStartsAt: '2020-11-30T15:00:00+00:00', saleEndsAt: '2099-12-25T15:00:00+00:00' }),
        item({ id: 'prod_plain', name: 'ブレンド' }),
      ],
    }),
  )
  render(<MenuAdmin />)

  expect(await screen.findByText('夏のかき氷')).toBeInTheDocument()
  expect(screen.getByText('販売期間外')).toBeInTheDocument()
  expect(screen.getByText('12/25まで')).toBeInTheDocument()
})

test('saves the sale period as Japan-time days and clears it when emptied', async () => {
  const fetchMock = mockApi([
    [/\/v1\/menu\/items\/prod_latte\/selections$/, () => json([])],
    [/\/v1\/menu\/items\/prod_latte$/, () => json(item())],
    [/\/v1\/menu\/items$/, () => json({ items: [item({ saleStartsAt: '2026-11-30T15:00:00+00:00', saleEndsAt: '2026-12-25T15:00:00+00:00' })] })],
  ])
  render(<MenuAdmin />)
  await screen.findByText('カフェラテ')
  fireEvent.click(screen.getByRole('button', { name: '編集' }))

  // 終了日はその日まで販売なので、保存値 (翌日 0:00) の前日が出る。
  expect(await screen.findByLabelText('販売開始日')).toHaveValue('2026-12-01')
  expect(screen.getByLabelText('販売終了日（この日まで）')).toHaveValue('2026-12-25')
  fireEvent.change(screen.getByLabelText('販売終了日（この日まで）'), { target: { value: '2026-12-31' } })
  fireEvent.change(screen.getByLabelText('販売開始日'), { target: { value: '' } })
  await waitFor(() => expect(screen.getByRole('button', { name: '変更を保存する' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: '変更を保存する' }))

  await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true))
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') ?? []
  const body = JSON.parse(String(request?.body))
  expect(body.saleStartsAt).toBeNull()
  expect(body.saleEndsAt).toBe('2027-01-01T00:00:00+09:00')
})

test('refuses a sale period that ends before it starts', async () => {
  const fetchMock = mockApi([
    [/\/v1\/order-board$/, () => json({})],
    [/\/v1\/menu\/items$/, () => json({ items: [] })],
  ])
  render(<MenuAdmin />)
  await screen.findByText('登録されたメニューがありません。')
  fireEvent.click(screen.getByRole('button', { name: '＋ メニューを追加' }))
  fireEvent.change(screen.getByLabelText(/メニュー名/), { target: { value: '季節のタルト' } })
  fireEvent.change(screen.getByLabelText(/価格/), { target: { value: '620' } })
  fireEvent.change(screen.getByLabelText('販売開始日'), { target: { value: '2026-12-10' } })
  fireEvent.change(screen.getByLabelText('販売終了日（この日まで）'), { target: { value: '2026-12-01' } })
  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))

  expect(await screen.findByRole('alert')).toHaveTextContent('販売終了日は販売開始日以降')
  expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false)
})

test('adds a flavour and stops a removed one', async () => {
  const fetchMock = mockApi([
    [/\/v1\/menu\/items\/prod_latte\/selections$/, () => json([])],
    [/\/v1\/menu\/items\/prod_latte\/variants$/, () => json([
      { id: 'var_blue', code: 'VAR-blue', name: 'ブルーベリー', status: 'ACTIVE', unitAmount: 500, currency: 'JPY' },
    ])],
    [/\/v1\/menu\/items\/prod_latte$/, () => json(item())],
    [/\/v1\/menu\/items$/, () => json({ items: [item()] })],
  ])
  render(<MenuAdmin />)
  await screen.findByText('カフェラテ')
  fireEvent.click(screen.getByRole('button', { name: '編集' }))
  expect(await screen.findByDisplayValue('ブルーベリー')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'ブルーベリーを外す' }))
  fireEvent.click(screen.getByRole('button', { name: '種類を追加' }))
  fireEvent.change(screen.getByLabelText('種類1の名前'), { target: { value: 'キウイ' } })
  fireEvent.change(screen.getByLabelText('種類1の価格'), { target: { value: '550' } })
  fireEvent.click(screen.getByRole('button', { name: '変更を保存する' }))
  await waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true))
  const [, request] = fetchMock.mock.calls.find(([, init]) => init?.method === 'PATCH') ?? []
  expect(JSON.parse(String(request?.body)).variants).toEqual([
    { name: 'キウイ', price: 550, status: 'ACTIVE' },
    { id: 'var_blue', code: 'VAR-blue', name: 'ブルーベリー', price: 500, status: 'ARCHIVED' },
  ])
})

function servingApi(menu: Record<string, unknown>[], failFirst = false) {
  let failed = !failFirst
  const board = {
    stages: [{ id: 'placed', label: '受付済み', status: 'placed' }, { id: 'done', label: 'お渡し', status: 'picked_up' }],
    groups: [{ id: 'g', label: 'フード', categories: ['お食事'] }],
    servingChecklists: { pd_other: { includedItems: ['スープ'], checkOptions: false } }, revision: 7,
  }
  return mockApi([
    [/\/v1\/order-board$/, (_url, init) => {
      if (init?.method === 'PUT' && !failed) { failed = true; return json({ message: '混み合っています。' }, 503) }
      return json(board)
    }],
    [/\/(variants|selections)$/, () => json([])],
    [/\/v1\/menu\/items\/prod_latte$/, () => json(item())],
    [/\/v1\/menu\/items$/, (_url, init) => init?.method === 'POST' ? json(item(), 201) : json({ items: menu })],
  ])
}
const sent = (mock: ReturnType<typeof servingApi>, method: string) =>
  mock.mock.calls.filter(([, init]) => init?.method === method)

test('いつも付く品を足しても、ほかのメニューと段階の設定は残す', async () => {
  window.history.replaceState(null, '', '/menu/prod_latte/edit')
  const api = servingApi([item()])
  render(<MenuAdmin />)
  fireEvent.click(await screen.findByRole('button', { name: 'カフェラテに品を足す' }))
  fireEvent.change(screen.getByLabelText('カフェラテに付く品 1'), { target: { value: ' パン ' } })
  fireEvent.click(screen.getByRole('button', { name: '変更を保存する' }))
  await waitFor(() => expect(sent(api, 'PUT')).toHaveLength(1))
  const body = JSON.parse(String(sent(api, 'PUT')[0][1]?.body))
  expect(body).toMatchObject({ expectedRevision: 7, groups: [{ label: 'フード' }], stages: [{ id: 'placed' }, { id: 'done' }] })
  expect(body.servingChecklists).toEqual({
    pd_other: { includedItems: ['スープ'], checkOptions: false },
    pd_latte: { includedItems: ['パン'], checkOptions: false },
  })
})

test('いつも付く品だけ保存に失敗したら、新しいメニューは二度送らない', async () => {
  window.history.replaceState(null, '', '/menu/new')
  const api = servingApi([], true)
  render(<MenuAdmin />)
  await screen.findByRole('button', { name: 'メニューに品を足す' })
  fireEvent.change(screen.getByLabelText(/メニュー名/), { target: { value: 'カフェラテ' } })
  fireEvent.change(screen.getByLabelText(/価格 必須/), { target: { value: '560' } })
  fireEvent.click(await screen.findByRole('button', { name: 'カフェラテに品を足す' }))
  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))
  expect(await screen.findByText('いつも付く品の名前を入力してください。')).toBeInTheDocument()
  expect(sent(api, 'POST')).toHaveLength(0)
  fireEvent.change(screen.getByLabelText('カフェラテに付く品 1'), { target: { value: 'パン' } })
  fireEvent.click(screen.getByRole('button', { name: 'メニューに追加する' }))
  expect(await screen.findByText(/メニューは保存しましたが、いつも付く品を保存できませんでした/)).toBeInTheDocument()
  expect(screen.queryByLabelText(/メニュー名/)).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'いつも付く品を保存する' }))
  await waitFor(() => expect(window.location.pathname).toBe('/menu'))
  expect(sent(api, 'POST')).toHaveLength(1)
  expect(sent(api, 'PUT')).toHaveLength(2)
})

test('変えていなければ提供チェックは送らず、未公開のメニューでは公開を案内する', async () => {
  window.history.replaceState(null, '', '/menu/prod_latte/edit')
  const api = servingApi([item({ published: false, orderable: false, storefrontProductId: null })])
  render(<MenuAdmin />)
  expect(await screen.findByText('「メニューに公開する」をオンにすると登録できます。')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '変更を保存する' }))
  await waitFor(() => expect(sent(api, 'PATCH')).toHaveLength(1))
  await waitFor(() => expect(window.location.pathname).toBe('/menu'))
  expect(sent(api, 'PUT')).toHaveLength(0)
})
