import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import MembershipSummary from './MembershipSummary'
const api = vi.hoisted(() => ({ fetch: vi.fn(), review: vi.fn() }))
vi.mock('./api', () => ({ fetchReceptionMembership: api.fetch, reviewReceptionCredential: api.review }))
afterEach(() => { cleanup(); vi.resetAllMocks() })
it('reads membership only on explicit staff action and shows Field details', async () => {
  api.fetch.mockResolvedValue({ activePlan: { id: 'mpl_1', name: '会員' }, subjects: [{ id: 'dog_1', name: 'ポチ' }], credentials: [
    { id: 'credential_1', subjectId: 'dog_1', label: '混合ワクチン', expiresOn: '2027-01-01', verifiedAt: null, archived: false },
    { id: 'old', label: '旧証明書', archived: true },
  ] })
  render(<MembershipSummary customerId="cus_1" />)
  expect(api.fetch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '会員情報を確認' }))
  expect(await screen.findByText('会員プラン: 会員')).toBeInTheDocument()
  expect(screen.getByText('混合ワクチン')).toBeInTheDocument()
  expect(screen.getByText(/有効期限: 2027-01-01/)).toBeInTheDocument()
  expect(screen.getByText(/スタッフ確認待ち/)).toBeInTheDocument()
  expect(screen.queryByText('旧証明書')).not.toBeInTheDocument()
  expect(api.fetch).toHaveBeenCalledWith('cus_1', expect.any(AbortSignal))
})
it('does not report missing membership when the Field lookup fails', async () => {
  api.fetch.mockRejectedValue(new Error('権限がありません'))
  render(<MembershipSummary customerId="cus_1" />)
  fireEvent.click(screen.getByRole('button', { name: '会員情報を確認' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('権限がありません')
  expect(screen.queryByText(/有効なプランはありません/)).not.toBeInTheDocument()
  api.fetch.mockResolvedValueOnce({ activePlan: null, subjects: [], credentials: [] })
  fireEvent.click(screen.getByRole('button', { name: 'もう一度確認' }))
  expect(await screen.findByText(/有効なプランはありません/)).toBeInTheDocument()
})
it('does not show a late membership response after the selected customer changes', async () => {
  let finish!: (value: unknown) => void
  api.fetch.mockReturnValue(new Promise(resolve => { finish = resolve }))
  const rendered = render(<MembershipSummary key="cus_1" customerId="cus_1" />)
  fireEvent.click(screen.getByRole('button', { name: '会員情報を確認' }))
  rendered.rerender(<MembershipSummary key="cus_2" customerId="cus_2" />)
  finish({ activePlan: { name: '前のお客さまのプラン' }, subjects: [], credentials: [] })
  await Promise.resolve()
  expect(screen.queryByText(/前のお客さまのプラン/)).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: '会員情報を確認' })).toBeInTheDocument()
})

it('lets staff correct pending dates and mark the certificate reviewed', async () => {
  const pending = { id: 'credential_1', subjectId: 'dog_1', label: '混合ワクチン', issuedOn: '2026-01-01', expiresOn: '2027-01-01', verifiedAt: null, updatedAt: '2026-11-10T00:00:00Z', archived: false }
  const view = { activePlan: null, subjects: [{ id: 'dog_1', name: 'ポチ' }], credentials: [pending] }
  api.fetch.mockResolvedValue(view)
  api.review.mockResolvedValue({ ...view, credentials: [{ ...pending, expiresOn: '2027-02-01', verifiedAt: '2026-11-10T01:00:00Z' }] })
  render(<MembershipSummary customerId="cus_1" />)
  fireEvent.click(screen.getByRole('button', { name: '会員情報を確認' }))
  fireEvent.click(await screen.findByRole('button', { name: '確認・修正' }))
  fireEvent.change(screen.getByLabelText('有効期限'), { target: { value: '2027-02-01' } })
  fireEvent.click(screen.getByRole('button', { name: '原本を確認して保存' }))
  expect(await screen.findByText(/確認済み/)).toBeInTheDocument()
  expect(api.review).toHaveBeenCalledWith('cus_1', 'credential_1', { expectedUpdatedAt: pending.updatedAt, issuedOn: '2026-01-01', expiresOn: '2027-02-01' }, expect.any(AbortSignal))
})
it('keeps a failed review pending and allows reloading a conflicting update', async () => {
  api.fetch.mockResolvedValue({ activePlan: null, subjects: [], credentials: [{ id: 'credential_1', label: '混合ワクチン', expiresOn: '2027-01-01', verifiedAt: null, updatedAt: 'version1', archived: false }] })
  api.review.mockRejectedValue(new Error('内容が更新されました'))
  render(<MembershipSummary customerId="cus_1" />)
  fireEvent.click(screen.getByRole('button', { name: '会員情報を確認' }))
  fireEvent.click(await screen.findByRole('button', { name: '確認・修正' }))
  fireEvent.click(screen.getByRole('button', { name: '原本を確認して保存' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('内容が更新されました')
  expect(screen.getByText(/スタッフ確認待ち/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '閉じて再読み込み' }))
  await screen.findByRole('button', { name: '確認・修正' })
  expect(api.fetch).toHaveBeenCalledTimes(2)
})
