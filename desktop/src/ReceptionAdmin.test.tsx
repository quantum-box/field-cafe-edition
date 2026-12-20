import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import ReceptionAdmin from './ReceptionAdmin'
import { selectStore } from './auth/session'
import { CUSTOMER, defaultRoutes, json, mockApi, PRE_RECEPTION, RECEPTION } from './test/mockApi'

afterEach(() => { cleanup(); vi.restoreAllMocks(); selectStore(null); window.localStorage.clear() })

test('suggests a returning guest as soon as the phone is entered and uses only the selected registration', async () => {
  selectStore({ id: 'tn_test', name: 'テスト店舗' })
  const owner = { name: CUSTOMER.name, nameKana: '', phone: '09012345678' }
  const customer = { customerId: CUSTOMER.customerId, name: CUSTOMER.name }
  let staged: unknown
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/receptions\/customer-names$/, (_url, init) => {
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({ contact: '09012345678' })
    return json([
      customer,
      { customerId: 'cus_other', name: '山田 太郎' },
    ])
  }])
  routes.unshift([/\/v1\/pre-receptions$/, (_url, init) => {
    if (init?.method !== 'POST') return json({ preReceptions: [] })
    staged = JSON.parse(String(init.body))
    return json({ code: '123456' }, 201)
  }])
  mockApi(routes)
  render(<ReceptionAdmin />)
  fireEvent.change(screen.getByLabelText('電話番号'), { target: { value: '09012345678' } })
  expect(await screen.findByRole('button', { name: '山田 花子' }, { timeout: 3000 })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '山田 太郎' })).toBeInTheDocument()
  expect(staged).toBeUndefined()

  fireEvent.click(screen.getByRole('button', { name: '山田 花子' }))
  await screen.findByRole('heading', { name: '利用コースを選ぶ' })
  const next = () => fireEvent.click(screen.getByRole('button', { name: /次へ進む/ }))
  fireEvent.click(screen.getByLabelText(/愛犬 1頭/))
  next()
  expect(screen.getByLabelText(/お名前 必須/)).toHaveValue(owner.name)
  expect(screen.getByLabelText(/電話番号 必須/)).toHaveValue(owner.phone)
  expect(screen.getByLabelText('メール')).toHaveValue('')
  fireEvent.change(screen.getByLabelText(/ふりがな/), { target: { value: CUSTOMER.nameKana } })
  next()
  fireEvent.change(screen.getByLabelText(/愛犬のお名前 必須/), { target: { value: 'モカ' } })
  fireEvent.change(screen.getByLabelText(/犬種 必須/), { target: { value: 'トイプードル' } })
  fireEvent.change(screen.getByLabelText(/年齢 必須/), { target: { value: '5' } })
  fireEvent.click(screen.getByRole('radio', { name: 'メス' }))
  next()
  screen.getAllByRole('checkbox').forEach(checkbox => fireEvent.click(checkbox))
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByRole('heading', { name: '受付票' })
  expect(staged).toMatchObject({ owner: { name: CUSTOMER.name, phone: owner.phone }, confirmedCustomerId: customer.customerId })
  expect(staged).not.toHaveProperty('planId')
  fireEvent.click(screen.getByRole('button', { name: '受付確認へ戻る' }))
  expect(screen.getByLabelText('電話番号')).toHaveValue('')
  expect(screen.queryByText('愛犬 モカ')).not.toBeInTheDocument()
})

test('only suggests complete phone numbers and discards stale results when the contact changes', async () => {
  const searches: string[] = []
  let finish: (response: Response) => void = () => {}
  mockApi([
    [/\/v1\/receptions\/customer-names$/, (_url, init) => {
      searches.push(JSON.parse(String(init?.body)).contact)
      return new Promise<Response>(resolve => { finish = resolve })
    }],
    ...defaultRoutes(),
  ])
  render(<ReceptionAdmin />)
  const contact = screen.getByLabelText('電話番号')
  const type = (value: string) => fireEvent.change(contact, { target: { value } })
  type('0901234567')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 420)) })
  expect(searches).toEqual([])
  type('09012345678')
  type('＋８１ ９０ ００００ ２４６８')
  await waitFor(() => expect(searches).toEqual(['09000002468']), { timeout: 3000 })
  type('0900000246')
  await act(async () => {
    finish(json([{ customerId: 'previous', owner: { name: '以前の候補' }, dogs: [] }]))
    await new Promise(resolve => setTimeout(resolve, 420))
  })
  expect(screen.queryByText('以前の候補')).not.toBeInTheDocument()
  expect(searches).toHaveLength(1)
  type('09000002467')
  await waitFor(() => expect(searches[1]).toBe('09000002467'))
  await act(async () => finish(json([])))
  expect(screen.queryByText(/見つかりません|再来店のお客さま/)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '検索する' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'ほかの方法で検索' }))
  expect(screen.getByLabelText('電話番号またはメールアドレス')).toBeInTheDocument()
})

test('opens a completed reception and loads its certificates for staff review', async () => {
  selectStore({ id: 'tn_test', name: 'テスト店舗' })
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/receptions\?/, () => json({ receptions: [RECEPTION], hasMore: false })])
  routes.unshift([/\/v1\/reception-membership\/customers\//, () => json({ activePlan: null, subjects: [], credentials: [{ id: 'cred_1', label: 'ワクチン接種証明書', expiresOn: '2027-11-10', verifiedAt: null, updatedAt: 'version1', archived: false }] })])
  mockApi(routes)
  render(<ReceptionAdmin />)
  fireEvent.click(await screen.findByRole('button', { name: /RCP-0007/ }))
  expect(await screen.findByText('スタッフ確認待ち 1件')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '確認・修正' }))
  expect(screen.getByRole('button', { name: '原本を確認して保存' })).toBeInTheDocument()
})

test('opens the existing confirmation flow from a pending reception', async () => {
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/pre-receptions$/, () => json({ preReceptions: [PRE_RECEPTION] })])
  mockApi(routes)
  render(<ReceptionAdmin />)
  fireEvent.click(await screen.findByRole('button', { name: '受付内容を確認' }))
  expect(await screen.findByRole('heading', { name: '事前受付内容を確認する' })).toBeInTheDocument()
  expect(screen.getByText('482913', { selector: 'strong' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '受付確認の一覧へ戻る' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'やめる' }))
  expect(screen.getByRole('heading', { name: 'ドッグラン受付確認' })).toBeInTheDocument()
})

test('filters by date and search and retains earlier rows when loading more', async () => {
  const requests: string[] = []
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/receptions\?/, url => {
    requests.push(url)
    const more = new URL(url, 'http://localhost').searchParams.has('beforeId')
    return json({ receptions: [{ ...RECEPTION, receptionId: more ? 8 : 7, receptionNumber: more ? 'RCP-0008' : 'RCP-0007' }], hasMore: !more })
  }])
  mockApi(routes)
  render(<ReceptionAdmin />)
  fireEvent.click(await screen.findByRole('button', { name: 'さらに読み込む' }))
  expect(await screen.findByRole('button', { name: /RCP-0008/ })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /RCP-0007/ })).toBeInTheDocument()
  expect(requests.at(-1)).toContain('beforeId=7')
  fireEvent.change(screen.getByLabelText('受付日'), { target: { value: '2026-11-01' } })
  fireEvent.change(screen.getByLabelText('受付を検索'), { target: { value: 'もか' } })
  fireEvent.click(screen.getByRole('button', { name: '検索' }))
  await waitFor(() => expect(requests.at(-1)).toContain('query='))
  expect(requests.at(-1)).toContain('date=2026-11-01')
  expect(requests.at(-1)).not.toContain('beforeId')
})


test('finds pending customers on later pages and removes them after staff confirmation', async () => {
  let verified = false
  const first = { ...RECEPTION, customer: { ...RECEPTION.customer, customerId: 'cus_confirmed' } }
  const second = { ...RECEPTION, receptionId: 8, receptionNumber: 'RCP-0008', customer: { ...RECEPTION.customer, customerId: 'cus_pending' } }
  const view = (confirmed: boolean) => ({ activePlan: null, subjects: [], credentials: [{ id: 'cred_1', subjectId: null, label: 'ワクチン接種証明書', issuedOn: '2026-11-10', expiresOn: '2027-11-10', verifiedAt: confirmed ? '2026-11-10T00:00:00Z' : null, updatedAt: 'version1', archived: false }] })
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/receptions\?/, url => {
    const more = new URL(url, 'http://localhost').searchParams.has('beforeId')
    return json({ receptions: [more ? second : first], hasMore: !more })
  }])
  routes.unshift([/\/v1\/reception-membership\/customers\//, (url, init) => {
    if (init?.method === 'POST') { verified = true; return json(view(true)) }
    return json(view(url.includes('cus_confirmed') || verified))
  }])
  mockApi(routes)
  render(<ReceptionAdmin />)
  expect(await screen.findByText('証明書確認済み')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: 'スタッフ確認待ちのみ' }))
  fireEvent.click(await screen.findByRole('button', { name: /RCP-0008/ }))
  expect(screen.queryByRole('button', { name: /RCP-0007/ })).not.toBeInTheDocument()
  expect(screen.getByText('スタッフ確認待ち 1件')).toBeInTheDocument()
  fireEvent.click(await screen.findByRole('button', { name: '確認・修正' }))
  fireEvent.click(screen.getByRole('button', { name: '原本を確認して保存' }))
  expect(await screen.findByText('スタッフ確認待ちのお客さまはいません。')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /RCP-0008/ })).not.toBeInTheDocument()
})

test('reports unavailable status instead of calling it confirmed or an empty pending list', async () => {
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/receptions\?/, () => json({ receptions: [RECEPTION], hasMore: false })])
  routes.unshift([/\/v1\/reception-membership\/customers\//, () => json({ message: 'Field error' }, 503)])
  mockApi(routes)
  render(<ReceptionAdmin />)
  expect(await screen.findByText('確認状況を取得できません')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: 'スタッフ確認待ちのみ' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('1名の証明書の確認状況を取得できませんでした')
  expect(screen.queryByText('スタッフ確認待ちのお客さまはいません。')).not.toBeInTheDocument()
})

test('shows receptions registered directly in Field under the Cafe receipts', async () => {
  const requests: string[] = []
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/receptions\/field-direct\?/, url => {
    requests.push(url)
    return json({ receptions: [
      { usageReceptionId: 'urc_1', receivedAt: '2026-12-05T13:13:00.000+09:00', customerId: 'cus_1', customerName: 'Michelle', dogNames: ['ROSCOE', 'ROSCHE'], note: null },
      { usageReceptionId: 'urc_2', receivedAt: '2026-12-05T13:17:00.000+09:00', customerId: 'cus_2', customerName: '髙橋 直之', dogNames: ['Kamui'], note: null },
    ] })
  }])
  mockApi(routes)
  render(<ReceptionAdmin />)
  expect(await screen.findByRole('heading', { name: 'Fieldで直接登録された受付' })).toBeInTheDocument()
  expect(screen.getByText('Michelle')).toBeInTheDocument()
  expect(screen.getByText(/ROSCOE・ROSCHE · 2頭/)).toBeInTheDocument()
  expect(new URL(requests[0], 'http://localhost').searchParams.get('date')).toMatch(/^\d{4}-\d{2}-\d{2}$/)

  fireEvent.change(screen.getByLabelText('受付を検索'), { target: { value: 'kamui' } })
  fireEvent.click(screen.getByRole('button', { name: '検索' }))
  await waitFor(() => expect(screen.queryByText('Michelle')).not.toBeInTheDocument())
  expect(screen.getByText('髙橋 直之')).toBeInTheDocument()

  fireEvent.click(screen.getByLabelText('スタッフ確認待ちのみ'))
  await waitFor(() => expect(screen.queryByRole('heading', { name: 'Fieldで直接登録された受付' })).not.toBeInTheDocument())
})

test('records a member by number alone without asking for the guest fields', async () => {
  selectStore({ id: 'tn_test', name: 'テスト店舗' })
  const sent: unknown[] = []
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/receptions\/member-number$/, (_url, init) => {
    expect(init?.method).toBe('POST')
    sent.push(JSON.parse(String(init?.body)))
    return json({
      ...RECEPTION, status: 'accepted', receptionNumber: 'RCP-0008', dogCount: 2, totalAmount: 0, dogs: [],
      customer: { customerId: 'cus_1180', name: '会員No.1180', nameKana: '', phone: '' },
    }, 201)
  }])
  mockApi(routes)
  render(<ReceptionAdmin />)
  const submit = screen.getByRole('button', { name: '受付する' })
  expect(submit).toBeDisabled()
  fireEvent.change(screen.getByLabelText('会員ナンバー（必須）'), { target: { value: ' 1180 ' } })
  fireEvent.change(screen.getByLabelText('カードナンバー'), { target: { value: '14' } })
  fireEvent.change(screen.getByLabelText('頭数'), { target: { value: '2' } })
  fireEvent.change(screen.getByLabelText('メモ（初回時ワクチン等）'), { target: { value: 'ミルク' } })
  fireEvent.click(submit)
  expect(await screen.findByText('受付しました。受付番号 RCP-0008（会員No.1180・2頭）')).toBeInTheDocument()
  expect(sent).toEqual([{ requestKey: expect.any(String), memberNumber: '1180', cardNumber: '14', dogCount: 2, note: 'ミルク' }])
  expect(screen.getByLabelText('会員ナンバー（必須）')).toHaveValue('')
})
