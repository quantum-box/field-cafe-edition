import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import ReceptionAdmin from './ReceptionAdmin'
import { defaultRoutes, json, mockApi, PRE_RECEPTION, RECEPTION } from './test/mockApi'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

test('opens a completed reception and loads its certificates for staff review', async () => {
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/receptions\?/, () => json({ receptions: [RECEPTION], hasMore: false })])
  routes.unshift([/\/v1\/reception-membership\/customers\//, () => json({ activePlan: null, subjects: [], credentials: [{ id: 'cred_1', label: 'ワクチン接種証明書', expiresOn: '2027-11-10', verifiedAt: null, updatedAt: 'version1', archived: false }] })])
  mockApi(routes)
  render(<ReceptionAdmin />)
  fireEvent.click(await screen.findByRole('button', { name: /RCP-0007/ }))
  expect(await screen.findByText(/スタッフ確認待ち/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '確認・修正' }))
  expect(screen.getByRole('button', { name: '原本を確認して保存' })).toBeInTheDocument()
})

test('opens the existing confirmation flow from a pending reception', async () => {
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/pre-receptions$/, () => json({ preReceptions: [PRE_RECEPTION] })])
  mockApi(routes)
  render(<ReceptionAdmin />)
  fireEvent.click(await screen.findByRole('button', { name: '受付内容を確認' }))
  expect(await screen.findByLabelText(/受付コード 必須/)).toHaveValue('482913')
  expect(screen.getByRole('button', { name: '受付確認の一覧へ戻る' })).toBeInTheDocument()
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
