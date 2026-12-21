import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import OrderQueue from './OrderQueue'
import { listPhysicalOrderStores } from './api'
import { selectStore, setTokens } from './auth/session'

// 店舗の一覧は別の要求。各テストの fetch のモックは注文の応答 1 つを返すので、ここで分ける。
vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  listPhysicalOrderStores: vi.fn(async () => []),
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  setTokens(null)
  vi.restoreAllMocks()
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function order(overrides: Record<string, unknown> = {}) {
  return {
    orderId: 'co_01k9zzabcdef',
    orderNumber: 'SK-1234567890abcdef',
    status: 'placed',
    paymentStatus: 'unpaid',
    channel: 'self',
    tableNumber: '12',
    customerName: '山田',
    totalAmount: 560,
    placedAt: '2026-08-25T01:00:00Z',
    items: [{ productId: 'pd_latte', name: 'カフェラテ', quantity: 1, amount: 560 }],
    ...overrides,
  }
}

test('shows where each order stands and who placed it', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ orders: [order()] }))
  render(<OrderQueue />)

  expect(await screen.findByText('SK-1234567890abcdef')).toBeInTheDocument()
  expect(screen.getByText('受付済み')).toBeInTheDocument()
  expect(screen.getByText('モバイルオーダー')).toBeInTheDocument()
  expect(screen.getByText('会計: 未確認')).toBeInTheDocument()
  expect(screen.getByText('× 1 · 560円')).toBeInTheDocument()
  expect(screen.getByText('テーブル 12')).toBeInTheDocument()
})

test('shows the fulfillment method and table to the kitchen', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ orders: [
    order({ orderId: 'co_dine001', channel: 'staff', fulfillmentMethod: 'dine_in', tableNumber: '12' }),
    order({ orderId: 'co_pick002', channel: 'staff', fulfillmentMethod: 'pickup', tableNumber: null }),
  ] }))
  render(<OrderQueue />)
  expect(await screen.findByText('店内')).toBeInTheDocument()
  expect(screen.getByText('テーブル 12')).toBeInTheDocument()
  expect(screen.getByText('持ち帰り')).toBeInTheDocument()
})

test('offers only the next step of the Field lifecycle', async () => {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(json({ orders: [order({ status: 'preparing' })] }))
  render(<OrderQueue />)

  const advance = await screen.findByRole('button', { name: '「できあがり」にする' })
  expect(screen.queryByRole('button', { name: '「お渡し済み」にする' })).not.toBeInTheDocument()

  fetchMock.mockResolvedValueOnce(json(order({ status: 'ready' })))
  fireEvent.click(advance)

  expect(await screen.findByRole('button', { name: '「お渡し済み」にする' })).toBeInTheDocument()
  const [url, request] = fetchMock.mock.calls[fetchMock.mock.calls.length - 1]
  expect(String(url)).toContain('/v1/orders/co_01k9zzabcdef/board-advance')
  expect(request?.method).toBe('POST')
  expect(JSON.parse(String(request?.body))).toEqual({ fromStageId: 'preparing' })
})

test('an item added after handover stays to be served, and the served ones stay put', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ categories: [], items: [], orders: [order({
    status: 'picked_up',
    items: [
      { itemId: 'oi_1', productId: 'pd_latte', name: 'カフェラテ', quantity: 1, amount: 560 },
      { itemId: 'oi_2', productId: 'pd_cake', name: 'チーズケーキ', quantity: 1, amount: 450 },
    ],
    servedItemIds: ['oi_1'],
  })] }))
  render(<OrderQueue kitchen />)

  expect(await screen.findByRole('button', { name: 'チーズケーキを出した' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'カフェラテを出していないに戻す' })).not.toBeInTheDocument()
  expect(screen.getByText('お渡しのあとに追加あり')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '取り消す' })).not.toBeInTheDocument()
})

test('uses the stages the store chose', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input).includes('/v1/order-board')) {
      return json({ revision: 1, stages: [
        { id: 'new', label: '受付', status: 'placed' },
        { id: 'cooking', label: '調理中', status: 'preparing' },
        { id: 'plating', label: '盛り付け', status: 'preparing' },
        { id: 'served', label: '提供済み', status: 'picked_up' },
      ] })
    }
    if (String(input).includes('/board-advance')) {
      return json(order({ status: 'preparing', boardStageId: 'plating' }))
    }
    return json({ orders: [order({ status: 'preparing', boardStageId: 'cooking' })] })
  })
  render(<OrderQueue />)

  fireEvent.click(await screen.findByRole('button', { name: '「盛り付け」にする' }))
  expect(await screen.findByRole('button', { name: '「提供済み」にする' })).toBeInTheDocument()
  expect(screen.getByText('盛り付け')).toBeInTheDocument()
  const advance = fetchMock.mock.calls.find(([url]) => String(url).includes('/board-advance'))
  expect(JSON.parse(String(advance?.[1]?.body))).toEqual({ fromStageId: 'cooking' })
})

test('splits an order into the groups the store made', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    if (url.includes('/v1/order-board')) {
      return json({ revision: 1, stages: [], groups: [
        { id: 'drink', label: 'ドリンク', categories: ['コーヒー'] },
        { id: 'food', label: 'フード', categories: ['ケーキ'] },
      ] })
    }
    if (url.endsWith('/v1/menu')) {
      return json({ categories: [{ id: 'c1', name: 'コーヒー' }, { id: 'c2', name: 'ケーキ' }], items: [
        { id: 'pd_latte', name: 'カフェラテ', categoryId: 'c1', price: 560, description: null },
        { id: 'pd_cake', name: 'チーズケーキ', categoryId: 'c2', price: 450, description: null },
      ] })
    }
    if (url.includes('/v1/menu/items')) return json({ items: [] })
    return json({ orders: [order({ items: [
      { productId: 'pd_cake', name: 'チーズケーキ', quantity: 1, amount: 450 },
      { productId: 'pd_latte', name: 'カフェラテ', quantity: 1, amount: 560 },
      { productId: 'pd_gift', name: 'ギフト券', quantity: 1, amount: 1000 },
    ] })] })
  })
  render(<OrderQueue />)

  const headings = await screen.findAllByRole('heading', { level: 3 })
  await waitFor(() => expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['ドリンク', 'フード', 'その他']))
  expect(headings.length).toBeGreaterThan(0)
  const [drink, food, other] = screen.getAllByRole('heading', { level: 3 }).map(h => h.parentElement!)
  expect(drink).toHaveTextContent('カフェラテ')
  expect(food).toHaveTextContent('チーズケーキ')
  expect(other).toHaveTextContent('ギフト券')
})

test('drops a finished order out of the working queue', async () => {
  const fetchMock = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(json({ orders: [order({ status: 'ready' })] }))
  render(<OrderQueue />)

  const handOver = await screen.findByRole('button', { name: '「お渡し済み」にする' })
  fetchMock.mockResolvedValueOnce(json(order({ status: 'picked_up' })))
  fireEvent.click(handOver)

  await waitFor(() => expect(screen.queryByText('SK-1234567890abcdef')).not.toBeInTheDocument())
  expect(screen.getByText('対応中の注文はありません。')).toBeInTheDocument()
})

test('reports an unreachable API instead of showing an empty queue', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    json({ error: 'field_unavailable', message: 'Field に接続できません' }, 502),
  )
  render(<OrderQueue />)

  expect(await screen.findByRole('alert')).toHaveTextContent('Field に接続できません')
})

test('reads the choices and the note on each line, and names a kiosk order', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    json({
      orders: [
        order({
          channel: 'kiosk',
          items: [
            {
              productId: 'pd_latte',
              name: 'カフェラテ',
              quantity: 1,
              amount: 720,
              variantName: 'L',
              options: ['オーツミルク'],
              note: '氷少なめ',
            },
          ],
        }),
      ],
    }),
  )
  render(<OrderQueue />)

  expect(await screen.findByText('店頭端末')).toBeInTheDocument()
  expect(screen.getByText('L / オーツミルク')).toBeInTheDocument()
  expect(screen.getByText('備考: 氷少なめ')).toBeInTheDocument()
})

test('after the first read, asks only for what changed since the latest update', async () => {
  vi.useFakeTimers()
  try {
    const replies = [
      json({ orders: [order({ updatedAt: '2026-08-25T01:00:00Z' })] }),
      json({ orders: [order({ status: 'picked_up', updatedAt: '2026-08-25T01:05:00Z' })] }),
    ]
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input =>
      String(input).includes('/v1/order-board') ? json({}) : (replies.shift() ?? json({ orders: [] })))
    const orderReads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes('/v1/orders'))
    render(<OrderQueue />)
    await vi.waitFor(() => expect(orderReads()).toHaveLength(1))

    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(orderReads()).toHaveLength(2))
    const [url] = orderReads()[1]
    expect(decodeURIComponent(String(url))).toContain('/v1/orders?updatedAfter=2026-08-25T01:00:00Z')
    // The order finished in the meantime, so it leaves the working queue.
    await vi.waitFor(() => expect(screen.queryByText('SK-1234567890abcdef')).not.toBeInTheDocument())
  } finally {
    vi.useRealTimers()
  }
})

test('keeps payment status separate from fulfillment and never guesses missing status', async () => {
  // 切り替え前の読み込みを中断するので、リクエストごとに新しい応答を返す。
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ orders: [order({ status: 'picked_up', paymentStatus: 'unknown' })] }))
  render(<OrderQueue />)
  fireEvent.click(screen.getByRole('button', { name: 'すべて' }))
  expect(await screen.findByText('会計: 状態を確認してください')).toBeInTheDocument()
  expect(screen.queryByText('会計: 支払済み')).not.toBeInTheDocument()
})

test('keeps online payment pending orders distinct from completed orders', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({orders:[order({status:'pending'})]}))
  render(<OrderQueue />)
  expect(await screen.findByText('支払い待ち')).toBeInTheDocument()
  expect(screen.getByText('支払いの確認待ち')).toBeInTheDocument()
  expect(screen.queryByText('対応済み')).not.toBeInTheDocument()
})

test('the kitchen lists the categories given in menu admin and shows only that station', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    if (/\/v1\/menu$/.test(url)) {
      // Field の商品にカテゴリが無く、メニュー管理にだけカテゴリ名がある。
      return json({ categories: [], items: [
        { id: 'pd_latte', name: 'カフェラテ', description: null, price: 560, categoryId: null },
        { id: 'pd_toast', name: 'トースト', description: null, price: 420, categoryId: null },
      ] })
    }
    if (/\/v1\/menu\/items/.test(url)) {
      return json({ items: [
        { id: 'm1', name: 'カフェラテ', description: null, price: 560, category: 'ドリンク', published: true, orderable: true, storefrontProductId: 'pd_latte' },
        { id: 'm2', name: 'トースト', description: null, price: 420, category: 'フード', published: true, orderable: true, storefrontProductId: 'pd_toast' },
      ] })
    }
    return json({ orders: [order({ items: [
      { productId: 'pd_latte', name: 'カフェラテ', quantity: 1, amount: 560 },
      { productId: 'pd_toast', name: 'トースト', quantity: 1, amount: 420 },
    ] })] })
  })
  render(<OrderQueue kitchen />)

  const select = await screen.findByLabelText('担当カテゴリ')
  await screen.findByRole('option', { name: 'ドリンク' })
  expect(screen.getByRole('option', { name: 'フード' })).toBeInTheDocument()
  fireEvent.change(select, { target: { value: 'admin:ドリンク' } })
  expect(await screen.findByText('カフェラテ')).toBeInTheDocument()
  await waitFor(() => expect(screen.queryByText('トースト')).not.toBeInTheDocument())
})

test('marks one item as served and shows it on the card', async () => {
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input).includes('/board-served')) {
      return json({ servedItemIds: ['oi_latte'] })
    }
    return json({ orders: [order({ status: 'preparing', items: [
      { itemId: 'oi_latte', productId: 'pd_latte', name: 'カフェラテ', quantity: 1, amount: 560 },
      { itemId: 'oi_cake', productId: 'pd_cake', name: 'チーズケーキ', quantity: 1, amount: 480 },
    ] })] })
  })
  render(<OrderQueue />)

  fireEvent.click(await screen.findByRole('button', { name: 'カフェラテを出した' }))
  const undo = await screen.findByRole('button', { name: 'カフェラテを出していないに戻す' })
  expect(undo).toHaveAttribute('aria-pressed', 'true')
  expect(screen.getByRole('button', { name: 'チーズケーキを出した' })).toHaveAttribute('aria-pressed', 'false')
  const served = fetchMock.mock.calls.find(([url]) => String(url).includes('/board-served'))
  expect(String(served?.[0])).toContain('/v1/orders/co_01k9zzabcdef/board-served')
  expect(JSON.parse(String(served?.[1]?.body))).toEqual({ itemId: 'oi_latte', served: true })
})

test('shows only the chosen store and orders without a store', async () => {
  vi.mocked(listPhysicalOrderStores).mockResolvedValueOnce([
    { id: 'sto_main', name: '本店' },
    { id: 'sto_pop', name: '催事' },
  ])
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ orders: [
    order({ orderId: 'co_main001', orderNumber: 'SK-main', storeId: 'sto_main' }),
    order({ orderId: 'co_pop0002', orderNumber: 'SK-pop', storeId: 'sto_pop' }),
    order({ orderId: 'co_none003', orderNumber: 'SK-none', storeId: null }),
  ] }))
  render(<OrderQueue />)
  expect(await screen.findByText('SK-pop')).toBeInTheDocument()
  fireEvent.change(await screen.findByLabelText('表示する店舗'), { target: { value: 'sto_main' } })
  expect(screen.getByText('SK-main')).toBeInTheDocument()
  expect(screen.getByText('SK-none')).toBeInTheDocument()
  expect(screen.queryByText('SK-pop')).not.toBeInTheDocument()
})

const pasta = { itemId: 'oi_pasta', productId: 'pd_pasta', name: 'ボロネーゼ', quantity: 1, amount: 1200, options: ['パン'], note: 'チーズ抜き' }

function checks(...checked: string[]) {
  const parts = [
    { id: 'main', name: 'ボロネーゼ' },
    { id: 'included:前菜', name: '前菜' },
    { id: 'oio_bread', name: 'パン' },
  ].map(part => ({ ...part, served: checked.includes(part.id) }))
  return {
    servingParts: { oi_pasta: parts },
    servedItemIds: parts.every(part => part.served) ? ['oi_pasta'] : [],
  }
}

test('picks up a new set on an untouched order when another device saves the board settings', async () => {
  vi.useFakeTimers()
  try {
    let revision = 1
    let fullReads = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = String(input)
      if (url.endsWith('/v1/order-board')) return json({ revision, servingChecklists: {} })
      if (url.includes('updatedAfter')) return json({ orders: [] })
      fullReads++
      const parts = revision === 1 ? { servingParts: {} } : checks()
      return json({ orders: [order({ status: 'ready', items: [pasta], updatedAt: '2026-08-25T01:00:00Z', ...parts })] })
    })
    render(<OrderQueue />)
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'ボロネーゼを出した' })).toBeEnabled())
    await vi.advanceTimersByTimeAsync(65_000)
    expect(fullReads).toBe(1)
    revision++
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(screen.getByRole('checkbox', { name: 'ボロネーゼの前菜を出した' })).not.toBeChecked())
    expect(screen.getByRole('button', { name: '未提供 あと3品' })).toBeDisabled()
    expect(fullReads).toBe(2)
  } finally {
    vi.useRealTimers()
  }
})

test('advancing another order does not skip a check made on a second screen', async () => {
  vi.useFakeTimers()
  try {
    const first = '2026-08-25T01:00:00Z'
    const set = order({ updatedAt: first, status: 'ready', items: [pasta], ...checks() })
    const other = order({ orderId: 'co_other', orderNumber: 'SK-other', status: 'preparing', updatedAt: first })
    vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const url = decodeURIComponent(String(input))
      if (url.endsWith('/v1/order-board')) return json({})
      if (url.endsWith('/board-advance')) return json({ ...other, status: 'ready', updatedAt: '2026-08-25T01:00:04Z' })
      if (url.includes('updatedAfter')) return json({ orders: url.includes(first)
        ? [{ ...set, ...checks('included:前菜'), updatedAt: '2026-08-25T01:00:02Z' }] : [] })
      return json({ orders: [set, other] })
    })
    render(<OrderQueue />)
    await vi.waitFor(() => expect(screen.getByText('0/3 提供済み')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '「できあがり」にする' }))
    await vi.waitFor(() => expect(screen.getByRole('button', { name: '「お渡し済み」にする' })).toBeEnabled())
    await vi.advanceTimersByTimeAsync(5_000)
    await vi.waitFor(() => expect(screen.getByText('1/3 提供済み')).toBeInTheDocument())
  } finally {
    vi.useRealTimers()
  }
})

test('does not mark new sides as served when the board still shows a single dish', async () => {
  const posts: unknown[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).endsWith('/board-served')) {
      posts.push(JSON.parse(String(init?.body)))
      return json(checks('main'))
    }
    return json({ orders: [order({ status: 'ready', items: [pasta], servingParts: {} })] })
  })
  render(<OrderQueue />)
  fireEvent.click(await screen.findByRole('button', { name: 'ボロネーゼを出した' }))
  expect(await screen.findByText('1/3 提供済み')).toBeInTheDocument()
  expect(posts).toEqual([{ itemId: 'oi_pasta', partId: 'main', served: true }])
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼの前菜を出した' })).not.toBeChecked()
  expect(screen.getByRole('button', { name: '未提供 あと2品' })).toBeDisabled()
})

test('saves quick taps in order and waits for all parts before offering handover', async () => {
  const posts: unknown[] = []
  let first: (response: Response) => void
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).endsWith('/board-served')) {
      posts.push(JSON.parse(String(init?.body)))
      if (posts.length === 1) return new Promise(resolve => { first = resolve })
      if (posts.length === 2) return json(checks('included:前菜', 'main', 'oio_bread'))
      return json(checks('included:前菜', 'main'))
    }
    return json({ categories: [], items: [], orders: [order({ status: 'ready', items: [pasta], ...checks('included:前菜') })] })
  })
  render(<OrderQueue kitchen />)
  expect(await screen.findByRole('group', { name: 'ボロネーゼの提供チェック' })).toBeInTheDocument()
  expect(screen.getByText('1/3 提供済み')).toBeInTheDocument()
  expect(screen.getByText('備考: チーズ抜き')).toBeInTheDocument()
  expect(screen.getAllByText('パン')).toHaveLength(1)
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼの前菜を出した' })).toBeChecked()
  expect(screen.getByRole('button', { name: '未提供 あと2品' })).toBeDisabled()
  const bread = screen.getByRole('checkbox', { name: 'ボロネーゼのパンを出した' })
  fireEvent.click(screen.getByRole('checkbox', { name: 'ボロネーゼを出した' }))
  expect(screen.getByText('2/3 提供済み')).toBeInTheDocument()
  fireEvent.click(bread)
  expect(bread).toBeChecked()
  expect(screen.getByText('3/3 提供済み')).toBeInTheDocument()
  await waitFor(() => expect(posts).toEqual([{ itemId: 'oi_pasta', partId: 'main', served: true }]))
  expect(screen.queryByRole('button', { name: '「お渡し済み」にする' })).not.toBeInTheDocument()
  first!(json(checks('included:前菜', 'main')))
  expect(await screen.findByRole('button', { name: '「お渡し済み」にする' })).toBeEnabled()
  expect(posts[1]).toEqual({ itemId: 'oi_pasta', partId: 'oio_bread', served: true })
  fireEvent.click(bread)
  expect(await screen.findByRole('button', { name: '未提供 あと1品' })).toBeDisabled()
  expect(bread).not.toBeChecked()
  expect(posts[2]).toEqual({ itemId: 'oi_pasta', partId: 'oio_bread', served: false })
})

test('undoes a failed check without losing another part or blocking a cooking step', async () => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    if (String(input).endsWith('/board-served')) return json({ message: '保存に失敗しました' }, 500)
    return json({ orders: [order({ status: 'preparing', items: [pasta], ...checks('main') })] })
  })
  render(<OrderQueue />)
  const side = await screen.findByRole('checkbox', { name: 'ボロネーゼの前菜を出した' })
  fireEvent.click(side)
  expect(side).toBeChecked()
  expect(await screen.findByRole('alert')).toHaveTextContent('保存に失敗しました')
  expect(side).not.toBeChecked()
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼを出した' })).toBeChecked()
  expect(screen.getByRole('button', { name: '「できあがり」にする' })).toBeEnabled()
})

test('refreshes a removed side after the server refuses a stale tap', async () => {
  let changed = false
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input).endsWith('/board-served')) {
      changed = true
      return json({ message: '提供する品が変更されました' }, 404)
    }
    const current = changed ? { servingParts: {}, servedItemIds: [] } : checks()
    return json({ orders: [order({ status: 'ready', items: [pasta], ...current })] })
  })
  render(<OrderQueue />)
  fireEvent.click(await screen.findByRole('checkbox', { name: 'ボロネーゼの前菜を出した' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('提供する品が変更されました')
  expect(await screen.findByRole('button', { name: 'ボロネーゼを出した' })).toBeEnabled()
  expect(screen.queryByRole('checkbox', { name: 'ボロネーゼの前菜を出した' })).not.toBeInTheDocument()
})

test('a late set can be corrected and leaves the open queue after the last part', async () => {
  const original = { ...pasta, itemId: 'oi_original', variantName: '大盛り' }
  const oldParts = checks('main', 'included:前菜', 'oio_bread').servingParts.oi_pasta
  const status = (...checked: string[]) => {
    const late = checks(...checked)
    return {
      servingParts: { ...late.servingParts, oi_original: oldParts },
      servedItemIds: ['oi_original', ...late.servedItemIds],
    }
  }
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input).endsWith('/board-served')) return json(status('main', 'oio_bread', 'included:前菜'))
    return json({ orders: [order({ status: 'picked_up', items: [original, pasta], ...status('main', 'oio_bread') })] })
  })
  render(<OrderQueue />)
  expect(await screen.findByRole('checkbox', { name: 'ボロネーゼ（大盛り）の前菜を出した' })).toBeDisabled()
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼを出した' })).toBeEnabled()
  fireEvent.click(screen.getByRole('checkbox', { name: 'ボロネーゼの前菜を出した' }))
  await waitFor(() => expect(screen.queryByRole('group', { name: 'ボロネーゼの提供チェック' })).not.toBeInTheDocument())
})

test('keeps modifiers visible and ignores a refresh started before a check was saved', async () => {
  const item = { ...pasta, options: ['パン', 'チーズ多め'] }
  const initial = order({ status: 'ready', items: [item], ...checks('main') })
  let finishRefresh: (response: Response) => void
  let reads = 0
  let saved = false
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input).endsWith('/board-served')) {
      saved = true
      return json(checks('main', 'oio_bread'))
    }
    if (String(input).includes('/v1/orders?') && ++reads === 2) return new Promise(resolve => { finishRefresh = resolve })
    const other = order({ orderId: 'co_new', orderNumber: 'SK-new' })
    return json({ orders: saved ? [{ ...initial, ...checks('main', 'oio_bread') }, other] : [initial] })
  })
  render(<OrderQueue />)
  expect(await screen.findByText('チーズ多め')).toBeInTheDocument()
  expect(screen.getAllByText('パン')).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: '最新にする' }))
  await waitFor(() => expect(reads).toBe(2))
  const bread = screen.getByRole('checkbox', { name: 'ボロネーゼのパンを出した' })
  fireEvent.click(bread)
  expect(await screen.findByRole('button', { name: '未提供 あと1品' })).toBeDisabled()
  await act(async () => finishRefresh!(json({ orders: [initial] })))
  expect(await screen.findByText('SK-new')).toBeInTheDocument()
  expect(screen.getByText('2/3 提供済み')).toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼのパンを出した' })).toBeChecked()
})

test('a temporary read failure cannot mark an unseen set as a single dish', async () => {
  let available = false
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => json({ orders: [
    order({ status: 'ready', items: [pasta], ...(available ? checks('main') : { servingUnavailable: true }) }),
  ] }))
  render(<OrderQueue />)
  expect(await screen.findByRole('button', { name: 'ボロネーゼを出した' })).toBeDisabled()
  expect(screen.getByRole('button', { name: '提供状況を確認中' })).toBeDisabled()
  available = true
  fireEvent.click(screen.getByRole('button', { name: '最新にする' }))
  expect(await screen.findByRole('checkbox', { name: 'ボロネーゼを出した' })).toBeChecked()
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼのパンを出した' })).toBeEnabled()
})

test('a completed set still waits for the standalone drink on the same order', async () => {
  const drink = { itemId: 'oi_tea', productId: 'pd_tea', name: '紅茶', quantity: 1, amount: 300 }
  const set = checks('main', 'included:前菜', 'oio_bread')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    if (String(input).endsWith('/board-served')) return json({ ...set, servedItemIds: ['oi_pasta', 'oi_tea'] })
    return json({ orders: [order({ status: 'ready', items: [pasta, drink], ...set })] })
  })
  render(<OrderQueue />)
  expect(await screen.findByRole('button', { name: '未提供 あと1品' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: '紅茶を出した' }))
  expect(await screen.findByRole('button', { name: '「お渡し済み」にする' })).toBeEnabled()
})

function boardSocket() {
  setTokens({ accessToken: 'access', idToken: 'id', expiresAt: Date.now() + 3_600_000 })
  selectStore({ id: 'tn_order_board', name: '本店' })
  let notify: (data: string) => void
  vi.stubGlobal('WebSocket', class {
    onmessage?: (event: MessageEvent) => void
    constructor() { notify = data => this.onmessage?.(new MessageEvent('message', { data })) }
    close() {}
  })
  return async (data: string) => {
    await waitFor(() => expect(notify).toBeDefined())
    await act(async () => notify(data))
  }
}

test('shows a QR order immediately but waits for its sides before enabling checks', async () => {
  const notify = boardSocket()
  const reads: ((response: Response) => void)[] = []
  const card = order({ items: [pasta], servedItemIds: [] })
  const created = JSON.stringify({ type: 'created', storeKey: '', order: card })
  const writes: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    if (url.endsWith('/board/ticket-v2')) return json({ ticket: 'board-test', stores: {} })
    if (url.endsWith('/v1/order-board')) return json({ revision: 1 })
    if (url.includes('/v1/menu')) return json({ items: [], categories: [] })
    if (url.endsWith('/board-served')) writes.push(url)
    return new Promise(resolve => { reads.push(resolve) })
  })
  render(<OrderQueue kitchen />)
  await waitFor(() => expect(reads).toHaveLength(1))
  await notify(created)
  expect(screen.getByText(card.orderNumber)).toBeInTheDocument()
  const whole = screen.getByRole('button', { name: 'ボロネーゼを出した' })
  expect(whole).toBeDisabled()
  fireEvent.click(whole)
  expect(writes).toEqual([])
  await act(async () => reads.shift()!(json({ orders: [] })))
  expect(screen.getByText(card.orderNumber)).toBeInTheDocument()
  await waitFor(() => expect(reads).toHaveLength(1))
  await act(async () => reads.shift()!(json({ orders: [{ ...card, ...checks('included:前菜') }] })))
  const starter = () => screen.getByRole('checkbox', { name: 'ボロネーゼの前菜を出した' })
  expect(starter()).toBeChecked()
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼのパンを出した' })).toBeEnabled()
  await notify(created)
  expect(starter()).toBeChecked()
  expect(screen.getAllByText(card.orderNumber)).toHaveLength(1)
})

test('loads the sides when a delayed QR card predates the order change cursor', async () => {
  const notify = boardSocket()
  const newer = order({ orderId: 'next', orderNumber: 'SK-newer', updatedAt: '2026-08-25T02:00:00Z' })
  const card = order({ items: [pasta], updatedAt: '2026-08-25T01:00:00Z' })
  let full = 0
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    if (url.endsWith('/board/ticket-v2')) return json({ ticket: 'board-test', stores: {} })
    if (url.endsWith('/v1/order-board')) return json({ revision: 1 })
    if (url.includes('updatedAfter')) return json({ orders: [] })
    return json({ orders: ++full === 1 ? [newer] : [newer, { ...card, ...checks('oio_bread') }] })
  })
  render(<OrderQueue />)
  expect(await screen.findByText('SK-newer')).toBeInTheDocument()
  await notify(JSON.stringify({ type: 'created', storeKey: '', order: card }))
  expect(await screen.findByRole('checkbox', { name: 'ボロネーゼのパンを出した' })).toBeChecked()
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼの前菜を出した' })).not.toBeChecked()
  expect(full).toBe(2)
})

test('keeps a remote starter when the saved bread response arrives after a live update', async () => {
  const notify = boardSocket()
  let finish: (response: Response) => void
  let server = checks()
  let revision = 1
  let settings: ((response: Response) => void) | undefined
  let editing = false
  const hints: string[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    if (url.endsWith('/board/ticket-v2')) return json({ ticket: 'board-test', stores: {} })
    if (url.endsWith('/board/changed')) {
      hints.push('changed')
      return new Response(null, { status: 204 })
    }
    if (url.endsWith('/v1/order-board')) {
      if (editing) return new Promise(resolve => { settings = resolve })
      return json({ revision })
    }
    if (url.endsWith('/board-served')) return new Promise(resolve => { finish = resolve })
    const status = revision === 1 ? { servingParts: {} } : server
    return json({ orders: [order({ status: 'ready', items: [pasta], updatedAt: '2026-08-25T01:00:00Z', ...status })] })
  })
  render(<OrderQueue />)
  expect(await screen.findByRole('button', { name: 'ボロネーゼを出した' })).toBeEnabled()
  await notify('ready')
  expect(await screen.findByText('リアルタイム更新中')).toBeInTheDocument()
  editing = true
  await notify('settings')
  await waitFor(() => expect(settings).toBeDefined())
  editing = false
  revision = 2
  await act(async () => settings!(json({ revision })))
  fireEvent.click(await screen.findByRole('checkbox', { name: 'ボロネーゼのパンを出した' }))
  await waitFor(() => expect(finish).toBeDefined())
  server = checks('oio_bread', 'included:前菜')
  await notify('changed')
  expect(await screen.findByText('2/3 提供済み')).toBeInTheDocument()
  await act(async () => finish(json(checks('oio_bread'))))
  expect(hints).toEqual(['changed'])
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼのパンを出した' })).toBeChecked()
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼの前菜を出した' })).toBeChecked()
  expect(screen.getByRole('button', { name: '未提供 あと1品' })).toBeDisabled()
})

test('keeps a completed late set in all orders when the last save started in open orders', async () => {
  let finish: (response: Response) => void
  let server = checks('main', 'oio_bread')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    if (url.endsWith('/board-served')) return new Promise(resolve => { finish = resolve })
    if (url.endsWith('/v1/order-board')) return json({})
    const late = order({ orderNumber: 'SK-current', status: 'picked_up', items: [pasta], ...server })
    const earlier = order({ orderId: 'co_history', orderNumber: 'SK-history', status: 'picked_up' })
    return json({ orders: url.includes('scope=all') ? [late, earlier] : [late] })
  })
  render(<OrderQueue />)
  fireEvent.click(await screen.findByRole('checkbox', { name: 'ボロネーゼの前菜を出した' }))
  await waitFor(() => expect(finish).toBeDefined())
  fireEvent.click(screen.getByRole('button', { name: 'すべて' }))
  expect(await screen.findByText('SK-history')).toBeInTheDocument()
  server = checks('main', 'oio_bread', 'included:前菜')
  await act(async () => finish(json(server)))
  expect(screen.getByText('SK-current')).toBeInTheDocument()
  expect(screen.getByText('3/3 提供済み')).toBeInTheDocument()
  expect(screen.getByRole('checkbox', { name: 'ボロネーゼの前菜を出した' })).toBeDisabled()
})

test('retries a failed refresh without serving twice or allowing an unconfirmed handover', async () => {
  let readsFail = false
  let finish: (response: Response) => void
  let posts = 0
  let server = checks('main', 'included:前菜')
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    if (url.endsWith('/v1/order-board')) return json({})
    if (url.endsWith('/board-served')) {
      posts++
      return new Promise(resolve => { finish = resolve })
    }
    if (readsFail) return json({ message: '最新の注文を確認できません' }, 503)
    return json({ orders: [order({ status: 'ready', items: [pasta], ...server })] })
  })
  render(<OrderQueue />)
  fireEvent.click(await screen.findByRole('checkbox', { name: 'ボロネーゼのパンを出した' }))
  await waitFor(() => expect(finish).toBeDefined())
  server = checks('main', 'included:前菜', 'oio_bread')
  const refresh = screen.getByRole('button', { name: '最新にする' })
  fireEvent.click(refresh)
  const handover = await screen.findByRole('button', { name: '「お渡し済み」にする' })
  expect(handover).toBeDisabled()
  readsFail = true
  await act(async () => finish(json(server)))
  expect(await screen.findByRole('alert')).toHaveTextContent('最新の注文を確認できません')
  expect(handover).toBeDisabled()
  readsFail = false
  fireEvent.click(refresh)
  await waitFor(() => expect(handover).toBeEnabled())
  expect(screen.getByText('3/3 提供済み')).toBeInTheDocument()
  expect(posts).toBe(1)
})
