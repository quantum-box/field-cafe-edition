import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import CredentialPhoto, { anniversary } from './CredentialPhoto'
import { json, mockApi } from './test/mockApi'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

function Harness() {
  const [dates, setDates] = useState<{ issuedOn?: string | null; expiresOn?: string | null }>({})
  return <CredentialPhoto label="証明書" dates={dates} disabled={false}
    onChange={changes => setDates(current => ({ ...current, ...changes }))} onBusyChange={() => {}} />
}

function photograph() {
  fireEvent.change(screen.getByLabelText('証明書の写真'), { target: { files: [new File(['jpeg'], 'certificate.jpg', { type: 'image/jpeg' })] } })
}

test('reads the photo and shows the explicit expiry for review', async () => {
  const fetch = mockApi([[/\/v1\/reception-credentials\/extract$/, () => json({ issuedOn: '2026-11-09', expiresOn: '2027-05-01', expiryAbsent: false })]])
  render(<Harness />)
  photograph()
  expect(await screen.findByRole('button', { name: '証明書の有効期限' })).toHaveTextContent('2027/05/01')
  expect(screen.getByRole('checkbox')).not.toBeChecked()
  expect(new Headers(fetch.mock.calls[0][1]?.headers).get('Content-Type')).toBe('image/jpeg')
})

test('shows the anniversary rule only for a missing expiry', async () => {
  mockApi([[/\/v1\/reception-credentials\/extract$/, () => json({ issuedOn: '2024-02-29', expiresOn: '2025-02-28', expiryAbsent: true })]])
  render(<Harness />)
  photograph()
  expect(await screen.findByRole('button', { name: '証明書の有効期限' })).toHaveTextContent('2025/02/28')
  expect(screen.getByRole('checkbox')).toBeChecked()
  expect(screen.getByText('接種日から1年間を有効期間として設定します。')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox'))
  expect(screen.getByRole('button', { name: '証明書の有効期限' })).toHaveTextContent('日付を選択')
})

test('an unreadable expiry stays empty and can be reviewed manually', async () => {
  mockApi([[/\/v1\/reception-credentials\/extract$/, () => json({ issuedOn: '2026-11-09', expiresOn: null, expiryAbsent: false })]])
  render(<Harness />)
  photograph()
  expect(await screen.findByRole('alert')).toHaveTextContent('有効期限を確定できませんでした')
  expect(screen.getByRole('button', { name: '証明書の有効期限' })).toHaveTextContent('日付を選択')
  fireEvent.click(screen.getByRole('checkbox'))
  expect(screen.getByRole('button', { name: '証明書の有効期限' })).toHaveTextContent('2027/11/09')
})

test('an API failure clears the previous dates before a retake', async () => {
  let calls = 0
  mockApi([[/\/v1\/reception-credentials\/extract$/, () => ++calls === 1
    ? json({ issuedOn: '2026-11-09', expiresOn: '2027-11-09', expiryAbsent: true })
    : json({ message: '読み取りに失敗しました' }, 502)]])
  render(<Harness />)
  photograph()
  await screen.findByRole('button', { name: '証明書の有効期限' })
  photograph()
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('読み取りに失敗しました'))
  expect(screen.getByRole('button', { name: '証明書の有効期限' })).toHaveTextContent('日付を選択')
})

test('anniversaries clamp leap days and reject incomplete dates', () => {
  expect(anniversary('2024-02-29')).toBe('2025-02-28')
  expect(anniversary('2026-11-09')).toBe('2027-11-09')
  expect(anniversary('2026-02-30')).toBe('')
  expect(anniversary('')).toBe('')
})
