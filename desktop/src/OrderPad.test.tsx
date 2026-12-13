import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import OrderPad from './OrderPad'
import { json, mockApi, RECEPTION } from './test/mockApi'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

beforeEach(() => {
  sessionStorage.clear()
  localStorage.clear()
})

const MENU = {
  categories: [
    { id: 'cat_drink', name: 'ドリンク' },
    { id: 'cat_food', name: 'フード' },
  ],
  items: [
    {
      id: 'pd_latte',
      name: 'カフェラテ',
      description: '浅煎りのラテ',
      price: 560,
      categoryId: 'cat_drink',
    },
    { id: 'pd_toast', name: 'トースト', description: null, price: 420, categoryId: 'cat_food' },
    { id: 'pd_misc', name: '本日のスープ', description: null, price: 380, categoryId: null },
  ],
}

const NO_CHOICES = { variants: [], optionGroups: [] }

const LATTE_CHOICES = {
  variants: [
    { id: 'var_s', name: 'S', priceDelta: -50 },
    { id: 'var_l', name: 'L', priceDelta: 80 },
  ],
  optionGroups: [
    {
      id: 'grp_milk',
      name: 'ミルク',
      selectionType: 'single',
      required: true,
      minSelect: 1,
      maxSelect: 1,
      options: [
        { id: 'opt_cow', name: '牛乳', priceDelta: 0 },
        { id: 'opt_oat', name: 'オーツミルク', priceDelta: 80 },
      ],
    },
  ],
}

const PLACED = {
  orderId: 'co_01k9zzabcdef',
    orderNumber: 'SK-1234567890abcdef',
  status: 'placed',
  paymentStatus: 'unpaid',
  channel: 'self',
  tableNumber: '12',
  customerName: null,
  totalAmount: 560,
  placedAt: '2026-08-25T01:00:00Z',
  updatedAt: '2026-08-25T01:00:00Z',
  items: [
    { productId: 'pd_latte', name: 'カフェラテ', quantity: 1, amount: 560, variantName: null, options: [], note: null },
  ],
}

/** A menu whose items have nothing to choose, unless a route says otherwise. */
function mockPad(extra: Parameters<typeof mockApi>[0] = []) {
  return mockApi([
    ...extra,
    [/\/v1\/menu\/products\/.*\/availability$/, () => json({ soldOut: false })],
    [/\/v1\/menu\/selections\//, () => json(NO_CHOICES)],
    [/\/v1\/menu(\?scope=staff)?$/, () => json(MENU)],
    [/\/v1\/order-stores$/, () => json([])],
  ])
}

test('the staff menu includes unlisted products without asking for their sold-out mark', async () => {
  const dogRun = { ...MENU.items[0], id: 'prod_dogrun', name: 'ドッグラン 1日利用' }
  const fetchMock = mockPad([[/\/v1\/menu\?scope=staff$/, () => json({ ...MENU, items: [...MENU.items, dogRun] })]])
  render(<OrderPad channel="staff" />)
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/v1/menu?scope=staff'))).toBe(true))
  await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/v1/menu/products/pd_latte/availability'))).toBe(true))
  expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/v1/menu/products/prod_dogrun'))).toBe(false)
})

test('a sold-out item cannot be added', async () => {
  mockPad([[/\/v1\/menu\/products\/pd_latte\/availability$/, () => json({ soldOut: true })]])
  await renderPad()
  expect(screen.getByRole('button', { name: 'カフェラテ を1つ追加' })).toBeDisabled()
  expect(screen.getByText('売切れ')).toBeInTheDocument()
})

test('refreshing the menu makes a resumed item orderable again', async () => {
  let soldOut = true
  mockPad([[/\/v1\/menu\/products\/pd_latte\/availability$/, () => json({ soldOut })]])
  await renderPad()
  expect(screen.getByRole('button', { name: 'カフェラテ を1つ追加' })).toBeDisabled()
  soldOut = false
  // 別の画面から戻ると読み直す。
  document.dispatchEvent(new Event('visibilitychange'))
  await waitFor(() => expect(screen.getByRole('button', { name: 'カフェラテ を1つ追加' })).toBeEnabled())
})

test('a product removed from the refreshed menu remains visible and blocks checkout until removed', async () => {
  let menu = MENU
  mockPad([[/\/v1\/menu(\?scope=staff)?$/, () => json(menu)]])
  await renderPad()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await waitFor(() => expect(screen.getByLabelText('カフェラテ の数量')).toHaveTextContent('1'))
  fireEvent.click(screen.getByRole('button', { name: 'トースト を1つ追加' }))
  await waitFor(() => expect(screen.getByLabelText('トースト の数量')).toHaveTextContent('1'))
  menu = { ...MENU, items: MENU.items.filter(item => item.id !== 'pd_latte') }
  // 別の画面から戻ると読み直す。
  document.dispatchEvent(new Event('visibilitychange'))
  await toGuestConfirm()
  const warning = await screen.findByRole('alert')
  expect(warning).toHaveTextContent('販売が終了した商品があります')
  expect(warning).toHaveTextContent('カフェラテ')
  expect(screen.getByRole('button', { name: /この内容で注文する/ })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: 'この商品を削除' }))
  expect(screen.getByRole('button', { name: /この内容で注文する/ })).toBeEnabled()
})

test('an item sold out after being added cannot be submitted', async () => {
  let calls = 0
  const fetchMock = mockPad([[/\/v1\/menu\/products\/pd_latte\/availability$/, () => json({ soldOut: ++calls > 2 })]])
  await renderPad()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toGuestConfirm()
  await waitFor(() => expect(screen.getByRole('button', { name: /この内容で注文する/ })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await waitFor(() => expect(screen.getAllByRole('alert').map((alert) => alert.textContent).join('')).toContain('売切れになった商品'))
  // The list now also tells which line to take out, and the button stays off.
  expect(screen.getAllByRole('alert').map((alert) => alert.textContent).join('')).toContain('「カフェラテ」は在庫切れ・売切れです')
  expect(screen.getByRole('button', { name: /この内容で注文する/ })).toBeDisabled()
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/v1/orders'))).toBe(false)
})

test('an item sold out after the menu loaded is not added', async () => {
  let calls = 0
  mockPad([[/\/v1\/menu\/products\/pd_latte\/availability$/, () => json({ soldOut: ++calls > 1 })]])
  await renderPad()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('カフェラテは売切れになりました')
  expect(screen.getByRole('button', { name: 'カフェラテ を1つ追加' })).toBeDisabled()
})

async function renderPad(channel: 'self' | 'staff' = 'self') {
  render(<OrderPad channel={channel} />)
  // スタッフは「席・お客さま」から始まる。
  if (channel === 'staff') await screen.findByRole('heading', { name: /席・お客さま/ })
  else await screen.findByText('カフェラテ')
}

async function toGuestConfirm() {
  fireEvent.click(await screen.findByRole('button', { name: /カートを確認/ }))
  await screen.findByRole('heading', { name: '注文内容の確認' })
}

/** スタッフの手順: 席・お客さま → メニュー。 */
async function toMenu() {
  fireEvent.click(screen.getByRole('button', { name: /メニューを選ぶ/ }))
  await screen.findByText('カフェラテ')
}

/** スタッフの手順: メニュー → 確認。 */
async function toConfirm() {
  fireEvent.click(await screen.findByRole('button', { name: /確認へ/ }))
}

test('staff explicitly selects a reception and is warned if Field does not confirm the customer', async () => {
  let sent: { confirmedReceptionId?: number } | undefined
  mockPad([
    [/\/v1\/receptions\?/, () => json({ receptions: [RECEPTION] })],
    [/\/v1\/orders$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json({ ...PLACED, customerLinkStatus: 'unconfirmed' }, 201) }],
  ])
  await renderPad('staff')
  fireEvent.click(screen.getByRole('button', { name: '受付済みのお客さまを選ぶ' }))
  const select = await screen.findByLabelText('受付を確認して選択（任意）')
  expect(select).toHaveValue('')
  expect(screen.getByRole('option', { name: /RCP-0007.*山田 花子.*モカ/ })).toBeInTheDocument()
  fireEvent.change(select, { target: { value: '42' } })
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  expect(screen.getByText(/受付 RCP-0007/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')
  expect(sent?.confirmedReceptionId).toBe(42)
  expect(screen.getByRole('alert')).toHaveTextContent('再注文せず')
})

test('staff order applies the reception meal voucher and shows the discount', async () => {
  let sent: { applyMealVoucher?: boolean } | undefined
  mockPad([
    [/\/v1\/receptions\?/, () => json({ receptions: [RECEPTION, { ...RECEPTION, receptionId: 43, receptionNumber: 'RCP-0008', mealVoucherUsed: true }] })],
    [/\/v1\/orders$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json({ ...PLACED, totalAmount: 0, discountAmount: 600, mealVoucherStatus: 'applied' }, 201) }],
  ])
  await renderPad('staff')
  fireEvent.click(screen.getByRole('button', { name: '受付済みのお客さまを選ぶ' }))
  const select = await screen.findByLabelText('受付を確認して選択（任意）')
  fireEvent.change(select, { target: { value: '43' } })
  expect(screen.getByText('この受付の飲食割引券は使用済みです。')).toBeInTheDocument()
  fireEvent.change(select, { target: { value: '42' } })
  expect(screen.getByLabelText(/飲食割引券を使う/)).toBeChecked()
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')
  expect(sent?.applyMealVoucher).toBe(true)
  expect(screen.getByText('飲食割引券')).toBeInTheDocument()
  expect(screen.getByText('−600円')).toBeInTheDocument()
})

test('staff searches and loads more receptions without automatically choosing a customer', async () => {
  const next = { ...RECEPTION, receptionId: 41, receptionNumber: 'RCP-0006', receivedAt: '2026-08-25T09:20:00', customer: { ...RECEPTION.customer, name: '別のお客さま' } }
  mockPad([[/\/v1\/receptions\?/, url => {
    const text = String(url)
    if (text.includes('query=')) return json({ receptions: [next], hasMore: false })
    if (text.includes('beforeId=42')) return json({ receptions: [next], hasMore: false })
    return json({ receptions: [RECEPTION], hasMore: true })
  }]])
  await renderPad('staff')
  fireEvent.click(screen.getByRole('button', { name: '受付済みのお客さまを選ぶ' }))
  const select = await screen.findByLabelText('受付を確認して選択（任意）')
  expect(select).toHaveValue('')
  fireEvent.change(select, { target: { value: '42' } })
  fireEvent.click(screen.getByRole('button', { name: 'さらに受付を表示' }))
  await screen.findByRole('option', { name: /RCP-0006.*別のお客さま/ })
  expect(select).toHaveValue('42')
  fireEvent.change(screen.getByLabelText('受付の名前・電話番号・受付番号で検索'), { target: { value: '別のお客さま' } })
  expect(screen.queryByLabelText('受付を確認して選択（任意）')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '受付済みのお客さまを選ぶ' }))
  expect(await screen.findByLabelText('受付を確認して選択（任意）')).toHaveValue('')
})

test('a guest cannot see the staff reception selector', async () => {
  mockPad()
  await renderPad('self')
  expect(screen.queryByRole('button', { name: '受付済みのお客さまを選ぶ' })).not.toBeInTheDocument()
})

test('groups the menu the way Field ordered it and keeps loose items visible', async () => {
  mockPad()
  await renderPad()

  const headings = screen.getAllByRole('heading', { level: 2 }).map((node) => node.textContent)
  expect(headings).toEqual(['ドリンク', 'フード', 'その他'])
  expect(screen.getByText('本日のスープ')).toBeInTheDocument()
})

test('keeps a running total as items are added and removed', async () => {
  mockPad()
  await renderPad()

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  fireEvent.click(await screen.findByRole('button', { name: 'カフェラテ を1つ追加' }))
  fireEvent.click(screen.getByRole('button', { name: 'トースト を1つ追加' }))
  expect(await screen.findByRole('button', { name: /カートを確認/ })).toHaveTextContent('3点 · 1,540円')

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ減らす' }))
  expect(screen.getByRole('button', { name: /カートを確認/ })).toHaveTextContent('980円')
})

test('sends the selection to the API and shows the issued order number', async () => {
  const fetchMock = mockPad([[/\/v1\/orders$/, () => json(PLACED, 201)]])
  await renderPad()

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await screen.findByText('560円')
  await toGuestConfirm()
  fireEvent.change(screen.getByLabelText(/テーブル番号/), { target: { value: '12' } })
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))

  expect(await screen.findByText('SK-1234567890abcdef')).toBeInTheDocument()
  expect(screen.getByText('テーブル')).toBeInTheDocument()

  const [, request] = fetchMock.mock.calls.find(([url]) => /\/v1\/orders$/.test(String(url))) ?? []
  const body = JSON.parse(String(request?.body))
  expect(body.channel).toBe('self')
  expect(body.tableNumber).toBe('12')
  // A plain line carries no choice fields at all.
  expect(body.items).toEqual([{ productId: 'pd_latte', quantity: 1 }])
  expect(body.sessionId).toBeTruthy()
})

test('asks for size and milk when the item offers them, and sends the ids', async () => {
  const fetchMock = mockPad([
    [/\/v1\/menu\/selections\/pd_latte$/, () => json(LATTE_CHOICES)],
    [/\/v1\/orders$/, () => json(PLACED, 201)],
  ])
  await renderPad('staff')
  await toMenu()

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  const sheet = await screen.findByRole('dialog', { name: 'カフェラテ' })
  expect(sheet).toBeInTheDocument()

  // Nothing chosen yet: the sheet says what is missing rather than adding.
  fireEvent.click(screen.getByRole('button', { name: /で追加する/ }))
  expect(await screen.findByRole('alert')).toHaveTextContent('サイズまたは種類を選んでください。')

  fireEvent.click(screen.getByLabelText(/^L/))
  fireEvent.click(screen.getByLabelText(/オーツミルク/))
  expect(screen.getByRole('button', { name: '720円 で追加する' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '720円 で追加する' }))

  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  await toConfirm()
  expect(screen.getByText('L / オーツミルク')).toBeInTheDocument()
  // The line and the running total both read the choice-inclusive price.
  expect(screen.getAllByText('720円')).toHaveLength(2)

  fireEvent.change(screen.getByLabelText('カフェラテ（L / オーツミルク） の備考'), {
    target: { value: '氷少なめ' },
  })
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')

  const [, request] = fetchMock.mock.calls.find(([url]) => /\/v1\/orders$/.test(String(url))) ?? []
  const body = JSON.parse(String(request?.body))
  expect(body.channel).toBe('staff')
  expect(body.fulfillmentMethod).toBe('dine_in')
  expect(body.items).toEqual([
    { productId: 'pd_latte', quantity: 1, variantId: 'var_l', optionIds: ['opt_oat'], note: '氷少なめ' },
  ])
})

test('staff can choose takeaway without sending a table', async () => {
  const fetchMock = mockPad([[/\/v1\/orders$/, () => json(PLACED, 201)]])
  await renderPad('staff')
  fireEvent.change(screen.getByLabelText('テーブル番号 任意'), { target: { value: '12' } })
  fireEvent.change(screen.getByLabelText('受け渡し方法'), { target: { value: 'pickup' } })
  expect(screen.queryByLabelText('テーブル番号 任意')).not.toBeInTheDocument()
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  await screen.findByText('1点')
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')
  const [, request] = fetchMock.mock.calls.find(([url]) => /\/v1\/orders$/.test(String(url))) ?? []
  const body = JSON.parse(String(request?.body))
  expect(body.fulfillmentMethod).toBe('pickup')
  expect(body.tableNumber).toBeUndefined()
})

test('a staff order is placed for the store chosen on this device, and the done screen reads 注文番号', async () => {
  const fetchMock = mockPad([
    [/\/v1\/orders$/, () => json(PLACED, 201)],
    [/\/v1\/order-stores$/, () => json([{ id: 'sto_main', name: 'わんテラス本店' }, { id: 'sto_annex', name: 'わんテラス別館' }])],
  ])
  await renderPad('staff')
  fireEvent.change(await screen.findByLabelText('注文する店舗'), { target: { value: 'sto_annex' } })
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  await screen.findByText('1点')
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')
  expect(screen.getByText('注文番号')).toBeInTheDocument()
  expect(screen.queryByText('Order number')).not.toBeInTheDocument()
  const [, request] = fetchMock.mock.calls.find(([url]) => /\/v1\/orders$/.test(String(url))) ?? []
  expect(JSON.parse(String(request?.body)).storeId).toBe('sto_annex')
})

test('a staff order goes to the only store without asking', async () => {
  const fetchMock = mockPad([
    [/\/v1\/orders$/, () => json(PLACED, 201)],
    [/\/v1\/order-stores$/, () => json([{ id: 'sto_main', name: 'わんテラス本店' }])],
  ])
  await renderPad('staff')
  expect(await screen.findByText('注文する店舗: わんテラス本店')).toBeInTheDocument()
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  await screen.findByText('1点')
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')
  const [, request] = fetchMock.mock.calls.find(([url]) => /\/v1\/orders$/.test(String(url))) ?? []
  expect(JSON.parse(String(request?.body)).storeId).toBe('sto_main')
})

test('keeps the selection when the order cannot be sent', async () => {
  mockPad([
    [/\/v1\/orders$/, () => json({ error: 'field_unavailable', message: 'Field に接続できません' }, 502)],
  ])
  await renderPad('staff')
  await toMenu()

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  await screen.findAllByText('560円')
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))

  expect(await screen.findByRole('alert')).toHaveTextContent('Field に接続できません')
  // The selection survives the failure, so a retry needs no re-tapping.
  expect(screen.getByText('× 1')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /メニューに戻る/ }))
  expect(screen.getByLabelText('カフェラテ の数量')).toHaveTextContent('1')
})

test('explains an empty menu instead of showing a blank screen', async () => {
  mockApi([[/\/v1\/menu(\?scope=staff)?$/, () => json({ categories: [], items: [] })]])
  render(<OrderPad channel="self" />)

  expect(await screen.findByText(/公開中のメニューがありません/)).toBeInTheDocument()
})

test('staff moves from seat to menu to confirmation, and can go back to change the seat', async () => {
  mockPad([])
  await renderPad('staff')
  fireEvent.change(screen.getByLabelText('テーブル番号 任意'), { target: { value: '7' } })
  await toMenu()
  expect(screen.getByText(/店内 · テーブル 7/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /この内容で注文する/ })).not.toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  expect(screen.getByRole('button', { name: /この内容で注文する/ })).toBeEnabled()

  fireEvent.click(screen.getByRole('button', { name: '変更' }))
  expect(screen.getByLabelText('テーブル番号 任意')).toHaveValue('7')
})

test('staff sees why an item could not be added while still choosing from the menu', async () => {
  mockPad([
    [/\/v1\/menu\/selections\/pd_latte$/, () => json({ error: 'field_unavailable', message: 'Field に接続できません' }, 502)],
  ])
  render(<OrderPad channel="staff" />)
  await screen.findByRole('heading', { name: /席・お客さま/ })
  fireEvent.click(screen.getByRole('button', { name: /メニューを選ぶ/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'カフェラテ を1つ追加' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('Field に接続できません')
})

test('an accidental reload brings back the order being keyed in, and placing it clears the draft', async () => {
  mockPad([[/\/v1\/orders$/, () => json(PLACED, 201)]])
  await renderPad('staff')
  fireEvent.change(screen.getByLabelText('テーブル番号 任意'), { target: { value: '9' } })
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await screen.findByRole('button', { name: /確認へ/ })
  const session = sessionStorage.getItem('field-cafe.order-session')

  // Reload: the component goes away and the tab's session storage with it.
  cleanup()
  sessionStorage.clear()
  render(<OrderPad channel="staff" />)

  expect(await screen.findByRole('status')).toHaveTextContent('前回の入力途中の注文を戻しました')
  expect(screen.getByText(/店内 · テーブル 9/)).toBeInTheDocument()
  expect(await screen.findByLabelText('カフェラテ の数量')).toHaveTextContent('1')
  expect(sessionStorage.getItem('field-cafe.order-session')).toBe(session)

  await toConfirm()
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')
  expect(Object.keys(localStorage).filter((key) => key.startsWith('field-cafe.order-draft'))).toEqual([])
})

test('a restored draft can be thrown away', async () => {
  mockPad([])
  await renderPad('staff')
  fireEvent.change(screen.getByLabelText('お名前 任意'), { target: { value: '佐藤' } })
  cleanup()
  render(<OrderPad channel="staff" />)
  fireEvent.click(await screen.findByRole('button', { name: '破棄して最初から' }))
  expect(screen.getByLabelText('お名前 任意')).toHaveValue('')
  expect(Object.keys(localStorage).filter((key) => key.startsWith('field-cafe.order-draft'))).toEqual([])
})

test('a reload keeps the chosen reception and its meal voucher on the restored order', async () => {
  let sent: { confirmedReceptionId?: number; applyMealVoucher?: boolean } | undefined
  mockPad([
    [/\/v1\/receptions\?/, () => json({ receptions: [RECEPTION] })],
    [/\/v1\/orders$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json(PLACED, 201) }],
  ])
  await renderPad('staff')
  fireEvent.click(screen.getByRole('button', { name: '受付済みのお客さまを選ぶ' }))
  fireEvent.change(await screen.findByLabelText('受付を確認して選択（任意）'), { target: { value: '42' } })
  fireEvent.click(screen.getByLabelText(/飲食割引券を使う/))
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await screen.findByRole('button', { name: /確認へ/ })

  cleanup()
  sessionStorage.clear()
  render(<OrderPad channel="staff" />)
  await screen.findByRole('status')
  await toConfirm()
  expect(screen.getByText(/受付 RCP-0007/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')
  expect(sent?.confirmedReceptionId).toBe(42)
  expect(sent?.applyMealVoucher).toBe(false)
})

test('a restored draft is priced with the choices as they are now, not as they were saved', async () => {
  let surcharge = 80
  mockPad([
    [/\/v1\/menu\/selections\/pd_latte$/, () => json({ ...LATTE_CHOICES, variants: LATTE_CHOICES.variants.map((variant: { id: string; priceDelta: number }) => variant.id === 'var_l' ? { ...variant, priceDelta: surcharge } : variant) })],
  ])
  await renderPad('staff')
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await screen.findByRole('dialog', { name: 'カフェラテ' })
  fireEvent.click(screen.getByLabelText(/^L/))
  fireEvent.click(screen.getByLabelText(/オーツミルク/))
  fireEvent.click(screen.getByRole('button', { name: /で追加する/ }))
  await screen.findByRole('button', { name: /確認へ/ })
  const before = screen.getByRole('button', { name: /確認へ/ }).textContent

  surcharge = 300
  cleanup()
  sessionStorage.clear()
  render(<OrderPad channel="staff" />)
  await screen.findByRole('status')
  await waitFor(() => expect(screen.getByRole('button', { name: /確認へ/ }).textContent).not.toBe(before))
})

test('a restored order whose prices cannot be checked says so on the confirmation step, and discarding it unblocks a new order', async () => {
  let failChoices = false
  mockPad([
    [/\/v1\/menu\/selections\/pd_latte$/, () => failChoices ? json({ error: 'field_unavailable', message: 'down' }, 502) : json({ variants: [], optionGroups: [] })],
    [/\/v1\/orders$/, () => json(PLACED, 201)],
  ])
  await renderPad('staff')
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()

  failChoices = true
  cleanup()
  sessionStorage.clear()
  render(<OrderPad channel="staff" />)
  expect(await screen.findByText(/最新の価格を確認できませんでした/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /この内容で注文する/ })).toBeDisabled()

  failChoices = false
  fireEvent.click(screen.getByRole('button', { name: '破棄して最初から' }))
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  expect(screen.getByRole('button', { name: /この内容で注文する/ })).toBeEnabled()
})

test('an item Field has no stock for shows as 在庫切れ in the list and cannot be added', async () => {
  mockApi([
    [/\/v1\/menu(\?scope=staff)?$/, () => json({ ...MENU, items: MENU.items.map((item: { id: string }) => item.id === 'pd_latte' ? { ...item, orderable: false } : item) })],
    [/\/v1\/menu\/products\/.*\/availability$/, () => json({ soldOut: false })],
  ])
  render(<OrderPad channel="self" />)
  await screen.findByText('カフェラテ')
  expect(await screen.findByText('在庫切れ')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'カフェラテ を1つ追加' })).toBeDisabled()
})

test('staff enter guest counts on the seat step and they go out with the order', async () => {
  let sent: { guestCounts?: unknown } | undefined
  mockPad([[/\/v1\/orders$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json(PLACED, 201) }]])
  await renderPad('staff')
  fireEvent.click(screen.getByRole('button', { name: '30代の女性を1人増やす' }))
  fireEvent.click(screen.getByRole('button', { name: '30代の女性を1人増やす' }))
  fireEvent.click(screen.getByRole('button', { name: '子どもの男性を1人増やす' }))
  expect(screen.getByLabelText('30代の女性の人数')).toHaveTextContent('2')
  await toMenu()
  expect(screen.getByText(/3名（男性1・女性2）/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')
  expect(sent?.guestCounts).toEqual([
    { gender: 'male', ageBand: 'child', count: 1 },
    { gender: 'female', ageBand: '30s', count: 2 },
  ])
})

test('staff mark the guest as new or returning and it goes out with the order', async () => {
  let sent: { visitType?: unknown } | undefined
  mockPad([[/\/v1\/orders$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json(PLACED, 201) }]])
  await renderPad('staff')
  fireEvent.click(screen.getByRole('button', { name: '新規' }))
  expect(screen.getByRole('button', { name: '新規' })).toHaveAttribute('aria-pressed', 'true')
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await waitFor(() => expect(sent).toBeDefined())
  expect(sent?.visitType).toBe('new')

  // 次のお客さまに、前のお客さまの来店区分を持ち越さない。
  fireEvent.click(await screen.findByRole('button', { name: /次の注文/ }))
  expect(await screen.findByRole('button', { name: '新規' })).toHaveAttribute('aria-pressed', 'false')
})

test('an order without guest counts sends none', async () => {
  let sent: { guestCounts?: unknown } | undefined
  mockPad([[/\/v1\/orders$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json(PLACED, 201) }]])
  await renderPad('staff')
  await toMenu()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toConfirm()
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  await screen.findByText('SK-1234567890abcdef')
  expect(sent).toBeDefined()
  expect(sent?.guestCounts).toBeUndefined()
})



test('filters a guest category and keeps the cart available when its product is hidden', async () => {
  mockPad()
  await renderPad()
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await waitFor(() => expect(screen.getByLabelText('カフェラテ の数量')).toHaveTextContent('1'))
  fireEvent.click(screen.getByRole('button', { name: 'フード 1' }))
  expect(screen.queryByRole('button', { name: 'カフェラテ を1つ追加' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'トースト を1つ追加' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /カートを確認/ })).toHaveTextContent('560円')
  fireEvent.click(screen.getByRole('button', { name: 'すべて' }))
  expect(screen.getByLabelText('カフェラテ の数量')).toHaveTextContent('1')
})



test('combines category and kana search while keeping categories and a clear way back', async () => {
  mockPad()
  await renderPad()
  fireEvent.click(screen.getByRole('button', { name: 'フード 1' }))
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'らて' } })
  expect(screen.getByText('該当する商品がありません')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'フード 1' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByRole('button', { name: 'すべてのメニューを見る' }))
  expect(screen.getByRole('searchbox')).toHaveValue('')
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'らて' } })
  expect(screen.getByRole('button', { name: 'カフェラテ を1つ追加' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'トースト を1つ追加' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '検索をクリア' }))
  expect(screen.getByRole('button', { name: 'トースト を1つ追加' })).toBeInTheDocument()
})

test('offers one add action for an unselected product and shows quantity controls after adding', async () => {
  mockPad()
  await renderPad()
  expect(screen.queryByRole('button', { name: 'カフェラテ を1つ減らす' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'カフェラテ を1つ追加' })).toHaveTextContent('追加')
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  expect(await screen.findByRole('button', { name: 'カフェラテ を1つ減らす' })).toBeEnabled()
})

test('starts the next guest order with no previous search filters', async () => {
  mockPad([[/\/v1\/orders$/, () => json(PLACED, 201)]])
  await renderPad()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'らて' } })
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await waitFor(() => expect(screen.getByLabelText('カフェラテ の数量')).toHaveTextContent('1'))
  await toGuestConfirm()
  fireEvent.click(screen.getByRole('button', { name: /この内容で注文する/ }))
  fireEvent.click(await screen.findByRole('button', { name: 'はじめの画面へ戻る' }))
  expect(await screen.findByRole('searchbox')).toHaveValue('')
  expect(screen.getByRole('button', { name: 'トースト を1つ追加' })).toBeInTheDocument()
})



test('ignores device-specific appearance settings on the public screen', async () => {
  localStorage.setItem('field-cafe.order-appearance.v1', JSON.stringify({ layout: 'cards', palette: 'warm' }))
  mockPad()
  await renderPad()
  expect(document.querySelector('.mobile-order')).toHaveAttribute('data-design', 'a')
  expect(screen.queryByText('表示・文字サイズ')).not.toBeInTheDocument()
  expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
})


test('uses the registered product photo when the storefront omits image URLs', async () => {
  mockPad([[/\/v1\/menu\/items$/, () => json({ items: [{ id: 'prod_latte', storefrontProductId: 'pd_latte', name: 'カフェラテ', price: 560, category: 'ドリンク', imageUrls: ['https://images.example/latte.png'] }] })]])
  await renderPad()
  const image = await screen.findByRole('img', { name: 'カフェラテ' })
  expect(image).toHaveAttribute('src', 'https://images.example/latte.png')
})


test('guest confirmation is a separate screen and returning preserves search and cart', async () => {
  mockPad()
  await renderPad()
  expect(screen.queryByRole('heading', { name: 'ご注文内容' })).not.toBeInTheDocument()
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ラテ' } })
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテ を1つ追加' }))
  await toGuestConfirm()
  expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'カフェラテ を1つ追加' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: /この内容で注文する/ })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: /メニューに戻る/ }))
  expect(screen.getByRole('searchbox')).toHaveValue('ラテ')
  expect(screen.getByLabelText('カフェラテ の数量')).toHaveTextContent('1')
})

test('staff sees AI recommendations for the order being keyed in and can add one', async () => {
  const fetchMock = mockPad([
    [/\/v1\/menu\/recommendations$/, (_url, init) => {
      const body = JSON.parse(String(init?.body))
      return json({ items: body.cart.length === 0 ? [{ id: 'pd_latte', probability: 0.5 }] : [{ id: 'pd_toast', probability: 0.4 }] })
    }],
  ])
  await renderPad('staff')
  await toMenu()

  const latte = await screen.findByRole('button', { name: 'おすすめの カフェラテ を1つ追加' }, { timeout: 3000 })
  fireEvent.click(latte)
  expect(await screen.findByRole('button', { name: 'おすすめの トースト を1つ追加' }, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'おすすめの カフェラテ を1つ追加' })).not.toBeInTheDocument()

  const asked = fetchMock.mock.calls.filter(([url]) => /recommendations$/.test(String(url)))
  const last = JSON.parse(String(asked.at(-1)?.[1]?.body))
  expect(last.cart).toEqual([{ name: 'カフェラテ', category: 'ドリンク', quantity: 1 }])
  expect(last.candidates.map((item: { id: string }) => item.id)).toContain('pd_toast')
})

test('no recommendations are shown when the AI cannot answer', async () => {
  mockPad([[/\/v1\/menu\/recommendations$/, () => json({ message: 'down' }, 502)]])
  await renderPad('staff')
  await toMenu()
  await new Promise((resolve) => setTimeout(resolve, 1000))
  expect(screen.queryByRole('heading', { name: /おすすめ/ })).not.toBeInTheDocument()
})
