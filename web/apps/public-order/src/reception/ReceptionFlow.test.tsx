import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CertificateDetails } from './certificate-details'
import { normalizeReceptionForm } from './contract'
import { ReceptionFlow } from './ReceptionFlow'

const form = normalizeReceptionForm({
  courses: [{ dogCount: 1, title: '愛犬 1頭' }, { dogCount: 2, title: '愛犬 2頭' }],
  receptionFields: [
    { fieldKey: 'customer_birth_date', enabled: true },
    { fieldKey: 'subject_birth_date', enabled: true },
  ],
})
const details: CertificateDetails = {
  ownerName: '架空 花子', ownerBirthDate: '1986-07-14', dogName: 'モカ', dogBirthDate: '2021-03-16',
  dogBreed: '柴犬', dogSex: 'female',
}

function startCertificateScan() {
  let finishScan: (details: CertificateDetails) => void = () => { throw new Error('Scan has not started') }
  const scan = vi.fn(() => new Promise<CertificateDetails>(resolve => { finishScan = resolve }))
  const { container } = render(<ReceptionFlow
    tenantId="tn_certificatetest"
    form={form}
    onScanCertificate={scan}
    onSubmitReception={vi.fn()}
  />)
  fireEvent.click(screen.getByRole('radio', { name: /愛犬 2頭/ }))
  fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
  fireEvent.change(screen.getByLabelText('証明書の対象'), { target: { value: '1' } })
  const input = container.querySelector<HTMLInputElement>('input[type=file]')
  if (!input) throw new Error('Missing certificate file input')
  fireEvent.change(input, { target: { files: [new File(['fixture'], 'certificate.jpg', { type: 'image/jpeg' })] } })
  expect(screen.getByRole('status')).toHaveTextContent('写真を読み取り中')
  return (result = details) => act(async () => { finishScan(result) })
}

describe('automatic certificate prefill', () => {
  beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}) })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('preserves edits made during a scan and fills the selected dog only', async () => {
    const finishScan = startCertificateScan()
    const ownerName = screen.getByRole('textbox', { name: /^お名前/ })
    fireEvent.change(ownerName, { target: { value: '田中 花子' } })
    await finishScan()

    expect(ownerName).toHaveValue('田中 花子')
    expect(screen.getByLabelText('生年月日', { exact: true })).toHaveValue('')
    expect(screen.getByText(/証明書と入力欄で名前が異なる/)).toBeVisible()
    expect(screen.getByText(/読み取った項目を自動入力しました/)).toBeVisible()

    fireEvent.change(screen.getByRole('textbox', { name: /^電話番号/ }), { target: { value: '090-1234-5678' } })
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    const [firstDog, secondDog] = screen.getAllByRole('group', { name: /^Dog/ })
    expect(within(firstDog).getByRole('textbox', { name: /^愛犬のお名前/ })).toHaveValue('')
    expect(within(firstDog).getByRole('textbox', { name: /^犬種/ })).toHaveValue('')
    expect(within(firstDog).getByRole('radio', { name: '未選択' })).toBeChecked()
    expect(within(secondDog).getByRole('textbox', { name: /^愛犬のお名前/ })).toHaveValue('モカ')
    expect(within(secondDog).getByLabelText('誕生日', { exact: true })).toHaveValue('2021-03-16')
    expect(within(secondDog).getByRole('textbox', { name: /^犬種/ })).toHaveValue('柴犬')
    expect(within(secondDog).getByRole('radio', { name: 'メス' })).toBeChecked()
  })

  it('asks for a combination vaccine certificate when the photo shows a rabies certificate', async () => {
    const finishScan = startCertificateScan()
    await finishScan({ rabiesOnly: true })

    expect(screen.getByRole('alert')).toHaveTextContent('混合ワクチンの接種証明書の写真を選んでください。')
    expect(screen.getByRole('button', { name: '別の写真を選ぶ' })).toBeEnabled()
    expect(screen.getByRole('textbox', { name: /^お名前/ })).toHaveValue('')
    expect(screen.queryByText(/自動入力しました/)).not.toBeInTheDocument()
  })

  it('discards a pending scan when the guest removes its dog', async () => {
    const finishScan = startCertificateScan()
    fireEvent.click(screen.getByRole('button', { name: '1頭に変更する' }))
    fireEvent.click(screen.getByRole('button', { name: '1頭目を残す' }))
    await finishScan()

    expect(screen.getByRole('textbox', { name: /^お名前/ })).toHaveValue('')
    expect(screen.queryByText(/自動入力しました/)).not.toBeInTheDocument()
  })

  it('asks a returning guest for the certificate before the dog details', () => {
    render(<ReceptionFlow tenantId="tn_certificatetest" form={form} onScanCertificate={vi.fn()} onSubmitReception={vi.fn()} />)
    fireEvent.click(screen.getByRole('radio', { name: /愛犬 1頭/ }))
    fireEvent.click(screen.getByRole('radio', { name: '以前利用したことがある' }))
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    expect(screen.getByRole('region', { name: '混合ワクチンの接種証明書から入力する' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '090-1234-5678' } })
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    expect(screen.getByRole('textbox', { name: /^愛犬のお名前/ })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '混合ワクチンの接種証明書から入力する' })).not.toBeInTheDocument()
  })
})
