import '@testing-library/jest-dom/vitest'
import { useState } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import CredentialPhoto, { anniversary } from './CredentialPhoto'
import { json, mockApi } from './test/mockApi'

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function Harness({ locale }: { locale?: 'ja' | 'en' } = {}) {
  const [dates, setDates] = useState<{ issuedOn?: string | null; expiresOn?: string | null }>({})
  return <CredentialPhoto label="証明書" dates={dates} disabled={false} locale={locale}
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

test('shows the actual expiry date when a scanned certificate has expired', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-28T15:00:00Z'))
  mockApi([[/\/v1\/reception-credentials\/extract$/, () => json({ issuedOn: '2025-11-28', expiresOn: '2026-11-28', expiryAbsent: false })]])
  const { rerender } = render(<Harness />)
  photograph()
  expect(await screen.findByRole('alert')).toHaveTextContent('証明書の有効期限が切れています')
  expect(screen.getByRole('alert')).toHaveTextContent('有効期限は 2026/11/28 です')
  rerender(<Harness locale="en" />)
  expect(screen.getByRole('alert')).toHaveTextContent('The expiry date was 2026-11-28.')
  fireEvent.click(screen.getByRole('button', { name: 'Enter dates manually' }))
  fireEvent.change(screen.getByLabelText('証明書 expiry date'), { target: { value: '2026-11-29' } })
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

test('keeps the dates blank when an update scans a different certificate type', async () => {
  mockApi([[/\/v1\/reception-credentials\/extract$/, () => json({ issuedOn: '2026-11-09', expiresOn: '2027-11-09', expiryAbsent: false, vaccineType: 'combination_vaccination' })]])
  const update = vi.fn()
  render(<CredentialPhoto label="証明書" dates={{}} disabled={false} expectedType="rabies" onChange={update} onBusyChange={() => {}} />)
  photograph()
  expect(await screen.findByRole('alert')).toHaveTextContent('接種証明書の種類が登録内容と異なります')
  expect(update).toHaveBeenCalledExactlyOnceWith({ issuedOn: null, expiresOn: null, expiryAbsent: false })
  expect(screen.getByRole('button', { name: '証明書の有効期限' })).toHaveTextContent('日付を選択')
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

test('shows the observed AI reason in the selected language and clears it on a successful retake', async () => {
  let calls = 0
  mockApi([[/\/v1\/reception-credentials\/extract$/, () => ++calls === 1
    ? json({
        issuedOn: null, expiresOn: null, expiryAbsent: false,
        issue: {
          code: 'notCertificate',
          reasonJa: '写真はレシートで、接種証明書の項目が見当たりません。',
          reasonEn: 'The photo shows a receipt without vaccination certificate details.',
        },
      })
    : json({ issuedOn: '2026-11-09', expiresOn: '2027-11-09', expiryAbsent: false })]])
  const { rerender } = render(<Harness />)
  photograph()
  expect(await screen.findByRole('alert')).toHaveTextContent('写真はレシートで、接種証明書の項目が見当たりません。')
  expect(screen.getByRole('button', { name: '証明書の有効期限' })).toHaveTextContent('日付を選択')
  rerender(<Harness locale="en" />)
  expect(screen.getByRole('alert')).toHaveTextContent('The photo shows a receipt without vaccination certificate details.')
  fireEvent.change(screen.getByLabelText('証明書 photo'), { target: { files: [new File(['jpeg'], 'retry.jpg', { type: 'image/jpeg' })] } })
  await waitFor(() => expect(screen.getByRole('button', { name: '証明書 expiry date' })).toHaveTextContent('2027/11/09'))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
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


test('shrinks a large camera image before uploading it', async () => {
  const close = vi.fn()
  vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue({ width: 4000, height: 3000, close }))
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D)
  vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(callback => callback(new Blob(['resized'], { type: 'image/jpeg' })))
  const fetch = mockApi([[/\/v1\/reception-credentials\/extract$/, () => json({ issuedOn: '2026-11-09', expiresOn: '2027-11-09', expiryAbsent: true })]])
  render(<Harness />)
  const largePhoto = new File([new Uint8Array(11 * 1024 * 1024)], 'camera.jpg', { type: 'image/jpeg' })
  fireEvent.change(screen.getByLabelText('証明書の写真'), { target: { files: [largePhoto] } })
  await screen.findByRole('button', { name: '証明書の有効期限' })
  expect((fetch.mock.calls[0][1]?.body as Blob).size).toBe(7)
  expect(close).toHaveBeenCalledOnce()
})

test('does not send an oversized image when the browser cannot resize it', async () => {
  vi.stubGlobal('createImageBitmap', undefined)
  const fetch = mockApi([])
  render(<Harness />)
  fireEvent.change(screen.getByLabelText('証明書の写真'), { target: { files: [new File([new Uint8Array(5 * 1024 * 1024)], 'camera.heic', { type: 'image/heic' })] } })
  expect(await screen.findByRole('alert')).toHaveTextContent('4MB以下')
  expect(fetch).not.toHaveBeenCalled()
})

test('manual entry works without uploading a photo and calculates an absent expiry', () => {
  const fetch = mockApi([])
  render(<Harness />)
  fireEvent.click(screen.getByRole('button', { name: '手入力する' }))
  expect(screen.queryByLabelText('証明書の写真')).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('証明書の接種日'), { target: { value: '2024-02-29' } })
  fireEvent.click(screen.getByRole('checkbox', { name: '証明書に有効期限の記載がない' }))
  expect(screen.getByLabelText('証明書の有効期限')).toHaveValue('2025-02-28')
  expect(fetch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '写真で読み取る' }))
  expect(screen.getByLabelText('証明書の写真')).toBeInTheDocument()
  expect(screen.queryByLabelText('証明書の有効期限')).not.toBeInTheDocument()
})

test('switching to manual cancels reading and ignores a late OCR response', async () => {
  let finish: (value: Response) => void = () => {}
  const fetch = mockApi([[/\/v1\/reception-credentials\/extract$/, () => new Promise<Response>(resolve => { finish = resolve })]])
  render(<Harness />)
  photograph()
  await waitFor(() => expect(fetch).toHaveBeenCalled())
  fireEvent.click(screen.getByRole('button', { name: '手入力する' }))
  fireEvent.change(screen.getByLabelText('証明書の接種日'), { target: { value: '2026-11-10' } })
  await act(async () => { finish(json({ issuedOn: '2026-01-01', expiresOn: '2027-01-01', expiryAbsent: true })) })
  await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument())
  expect(screen.getByLabelText('証明書の接種日')).toHaveValue('2026-11-10')
})
