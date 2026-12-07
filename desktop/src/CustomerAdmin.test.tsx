import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import CustomerAdmin from './CustomerAdmin'
import { selectStore } from './auth/session'
import { CUSTOMER, PRE_RECEPTION, RECEPTION, defaultRoutes, json, mockApi } from './test/mockApi'

const RECEPTION_ACCEPTED = { ...RECEPTION, status: 'accepted' }

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  selectStore(null)
})

async function renderAdmin() {
  render(<CustomerAdmin />)
  await screen.findByRole('heading', { name: '顧客管理', level: 1 })
}

test("summarises today's receptions from the API", async () => {
  mockApi(defaultRoutes())
  await renderAdmin()

  expect(await screen.findByText('3件')).toBeInTheDocument()
  expect(screen.getByText('4頭')).toBeInTheDocument()
  expect(screen.getByText('6,800円')).toBeInTheDocument()
  expect(screen.getByText('2名')).toBeInTheDocument()
  expect(screen.getByText('うち 1名がはじめて')).toBeInTheDocument()
})

test('lists the customers held in the Field ledger with their dogs and visits', async () => {
  mockApi(defaultRoutes())
  await renderAdmin()

  expect(await screen.findByText('ヤマダ ハナコ')).toBeInTheDocument()
  expect(screen.getByText('モカ（トイプードル）')).toBeInTheDocument()
  expect(screen.getByText('3回')).toBeInTheDocument()
})

test('clears customer data and ignores an old response when switching stores', async () => {
  let resolveOld: (value: Response) => void = () => {}
  let oldRequests = 0
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/customers\?/, (_url, init) => {
    const tenant = new Headers(init?.headers).get('x-operator-id')
    if (tenant === 'tn_old') {
      oldRequests++
      if (oldRequests === 1) return json({ customers: [CUSTOMER] })
      return new Promise<Response>(resolve => { resolveOld = resolve })
    }
    return json({ customers: [] })
  }])
  mockApi(routes)
  selectStore({ id: 'tn_old', name: '旧店舗' })
  await renderAdmin()
  expect(await screen.findByText('ヤマダ ハナコ')).toBeInTheDocument()
  fireEvent.change(screen.getByPlaceholderText(/お名前・ふりがな・電話番号で検索/), { target: { value: 'test' } })
  await waitFor(() => expect(oldRequests).toBeGreaterThan(1))
  act(() => selectStore({ id: 'tn_new', name: '新店舗' }))
  await waitFor(() => expect(screen.queryByText('ヤマダ ハナコ')).not.toBeInTheDocument())
  await act(async () => resolveOld(json({ customers: [CUSTOMER] })))
  expect(screen.queryByText('ヤマダ ハナコ')).not.toBeInTheDocument()
})

test('shows the contact details, dogs and visit history of the selected customer', async () => {
  mockApi(defaultRoutes())
  await renderAdmin()

  fireEvent.click(await screen.findByRole('button', { name: /山田 花子/ }))

  expect(await screen.findByText('hanako@example.com')).toBeInTheDocument()
  expect(screen.getByText('5歳 / メス')).toBeInTheDocument()
  expect(screen.getByText('RCP-0007')).toBeInTheDocument()
  // Field の内部の番号は、店の人が使わないので出さない。
  expect(screen.queryByText('cus_7')).not.toBeInTheDocument()
})

test('passes the search term to the API', async () => {
  const requested: string[] = []
  const routes = defaultRoutes()
  routes.unshift([
    /\/v1\/customers\?/,
    (url) => {
      requested.push(url)
      return json({ customers: url.includes('query=') ? [] : [CUSTOMER] })
    },
  ])
  mockApi(routes)
  await renderAdmin()

  fireEvent.change(screen.getByPlaceholderText(/お名前・ふりがな・電話番号で検索/), {
    target: { value: 'ヤマダ' },
  })

  await waitFor(() =>
    expect(requested.some((url) => url.includes(`query=${encodeURIComponent('ヤマダ')}`))).toBe(true),
  )
  expect(await screen.findByText('該当するお客さまがいません。')).toBeInTheDocument()
})

test('lists the receptions this app recorded', async () => {
  mockApi(defaultRoutes())
  await renderAdmin()

  fireEvent.click(screen.getByRole('tab', { name: '受付履歴' }))

  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
  expect(screen.getByText('1,600円')).toBeInTheDocument()
})

test('reports a failure to reach the customer ledger', async () => {
  mockApi([[/\/v1\//, () => json({ message: 'TACHYON Field に接続できません' }, 503)]])
  await renderAdmin()

  expect(await screen.findByText(/TACHYON Field に接続できません/)).toBeInTheDocument()
})

/** 本日の集計はこのアプリのデータベースから来る。Field が落ちても消えない。 */
test("still shows today's totals when the customer ledger is unreachable", async () => {
  const routes = defaultRoutes()
  routes.unshift([
    /\/v1\/customers/,
    () => json({ message: 'TACHYON Field に接続できません' }, 503),
  ])
  mockApi(routes)
  await renderAdmin()

  expect(await screen.findByText(/TACHYON Field に接続できません/)).toBeInTheDocument()
  expect(screen.getByText('3件')).toBeInTheDocument()
  expect(screen.getByText('6,800円')).toBeInTheDocument()
})

/** スマートフォンで入力された事前受付は、スタッフ側でも受付にできる。 */
test('lists guests who pre-registered on their phone and checks them in', async () => {
  let confirmed = false
  const routes = defaultRoutes()
  routes.unshift([
    /\/v1\/pre-receptions\/482913\/confirm$/,
    () => {
      confirmed = true
      return json({ ...RECEPTION_ACCEPTED }, 201)
    },
  ])
  mockApi(routes)
  selectStore({ id: 'tn_01store', name: 'Bernard Square' })
  await renderAdmin()

  expect(await screen.findByText('スマートフォンで入力済み')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('tab', { name: '事前受付' }))

  expect(await screen.findByText('482913')).toBeInTheDocument()
  expect(screen.getByText('佐藤 太郎')).toBeInTheDocument()
  expect(screen.getByText('https://fieldcafe.txcloud.app/r/tn_01store')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: '受付する' }))

  fireEvent.click(await screen.findByRole('button', { name: /内容を確認する/ }))
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await waitFor(() => expect(confirmed).toBe(true))
  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
})

test('shows an uncertain pre-reception without offering another registration', async () => {
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/pre-receptions(\?|$)/, () => json({ preReceptions: [{ ...PRE_RECEPTION, status: 'uncertain' }] })])
  mockApi(routes)
  selectStore({ id: 'tn_01store', name: 'Bernard Square' })
  await renderAdmin()
  fireEvent.click(screen.getByRole('tab', { name: '事前受付' }))
  expect(await screen.findByText(/再登録せず、Field と受付履歴を確認/)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '受付する' })).toBeDisabled()
})

test('recovers an uncertain pre-reception using its saved input', async () => {
  let recovered = false
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/pre-receptions\/482913\/recover$/, () => { recovered = true; return json({ ...RECEPTION_ACCEPTED }, 201) }])
  routes.unshift([/\/v1\/pre-receptions(\?|$)/, () => json({ preReceptions: recovered ? [] : [{ ...PRE_RECEPTION, status: 'uncertain' }] })])
  mockApi(routes)
  selectStore({ id: 'tn_01store', name: 'Bernard Square' })
  await renderAdmin()
  fireEvent.click(screen.getByRole('tab', { name: '事前受付' }))
  fireEvent.click(await screen.findByRole('button', { name: '受付結果を復旧' }))
  expect(await screen.findByText(/受付を復旧しました。受付番号 RCP-0007/)).toBeInTheDocument()
  expect(recovered).toBe(true)
})
