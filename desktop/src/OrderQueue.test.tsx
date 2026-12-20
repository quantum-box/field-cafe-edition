import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import OrderQueue from './OrderQueue'
import { listPhysicalOrderStores } from './api'

// 店舗の一覧は別の要求。各テストの fetch のモックは注文の応答 1 つを返すので、ここで分ける。
vi.mock('./api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./api')>()),
  listPhysicalOrderStores: vi.fn(async () => []),
}))

afterEach(() => {
  cleanup()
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
