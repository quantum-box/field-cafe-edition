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

  it('requires contact details, then lets the guest confirm missing dog details on a second press', () => {
    render(<ReceptionFlow tenantId="tn_mobile" form={form} onSubmitReception={vi.fn()} />)
    fireEvent.click(screen.getByRole('radio', { name: /愛犬 1頭/ }))
    const next = () => fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    next()
    fireEvent.change(screen.getByRole('textbox', {name: /^お名前/}), {target:{value:'架空 花子'}})
    next()
    next()
    expect(screen.getByRole('alert')).toHaveTextContent('電話番号')
    fireEvent.change(screen.getByRole('textbox', {name:/^電話番号/}), {target:{value:'09012345678'}})
    next()
    fireEvent.change(screen.getByRole('textbox', {name:/^愛犬のお名前/}), {target:{value:'モカ'}})
    next()
    expect(screen.getByRole('alert')).toHaveTextContent('犬種、年齢、性別')
    fireEvent.click(screen.getByRole('button', {name:'このまま進む'}))
    expect(screen.getByRole('button', {name:'この内容で事前受付する'})).toBeInTheDocument()
  })

  it('allows numeric entry and calendar changes, and catches incomplete birthdays before the dog step', async () => {
    const finishScan = startCertificateScan()
    await finishScan()
    fireEvent.change(screen.getByRole('textbox', { name: /^電話番号/ }), { target: { value: '09012345678' } })
    const owner = screen.getByLabelText('生年月日')
    fireEvent.change(owner, { target: { value: '１９９００２' } })
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    expect(screen.getByText('生年月日をご確認ください。')).toBeVisible()
    fireEvent.change(owner, { target: { value: '１９９００２０１' } })
    expect(owner).toHaveValue('1990-02-01')
    expect(screen.getByLabelText('生年月日のカレンダー')).toHaveValue('1990-02-01')
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    const dog = within(screen.getAllByRole('group', { name: /^Dog/ })[0])
    const birthday = dog.getByLabelText('誕生日')
    fireEvent.change(birthday, { target: { value: '20240229' } })
    expect(birthday).toHaveValue('2024-02-29')
    fireEvent.change(dog.getByLabelText('誕生日のカレンダー'), { target: { value: '2024-03-01' } })
    expect(birthday).toHaveValue('2024-03-01')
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

  it('fills the address, phone and kana from the certificate', async () => {
    const withAddress = normalizeReceptionForm({
      courses: [{ dogCount: 1, title: '愛犬 1頭' }],
      receptionFields: [{ fieldKey: 'customer_address', enabled: true }, { fieldKey: 'customer_name_kana', enabled: true }],
    })
    render(<ReceptionFlow tenantId="tn_certificatetest" form={withAddress} onSubmitReception={vi.fn()} onScanCertificate={async () => ({
      ownerName: '架空 花子', ownerNameKana: 'カソウ ハナコ', ownerPhone: '090-1234-5678',
      ownerAddress: { postalCode: '150-0041', state: '東京都', city: '渋谷区', address1: '神南1-2-3', address2: 'サンプルマンション101' },
    })} />)
    fireEvent.click(screen.getByRole('radio', { name: /愛犬 1頭/ }))
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    const input = document.querySelector<HTMLInputElement>('input[type=file]')
    if (!input) throw new Error('Missing certificate file input')
    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['fixture'], 'certificate.jpg', { type: 'image/jpeg' })] } })
    })

    expect(screen.getByRole('textbox', { name: /^電話番号/ })).toHaveValue('09012345678')
    expect(screen.getByRole('textbox', { name: /^ふりがな/ })).toHaveValue('カソウ ハナコ')
    expect(screen.getByRole('textbox', { name: /^郵便番号/ })).toHaveValue('150-0041')
    expect(screen.getByRole('textbox', { name: /^都道府県/ })).toHaveValue('東京都')
    expect(screen.getByRole('textbox', { name: /^市区町村/ })).toHaveValue('渋谷区')
    expect(screen.getByRole('textbox', { name: /^番地/ })).toHaveValue('神南1-2-3')
    expect(screen.getByRole('textbox', { name: /^建物名/ })).toHaveValue('サンプルマンション101')
    expect(screen.getByText('〒150-0041 東京都 渋谷区 神南1-2-3 サンプルマンション101')).toBeVisible()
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
    expect(screen.queryByRole('radiogroup', { name: '利用履歴' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    const phone = screen.getByRole('textbox', { name: /^電話番号/ })
    expect(phone).toAppearBefore(screen.getByRole('region', { name: '混合ワクチンの接種証明書から入力する' }))
    expect(phone).toAppearBefore(screen.getByRole('textbox', { name: /^お名前/ }))
    fireEvent.click(screen.getByRole('button', { name: '登録情報を店頭で確認してもらう' }))
    expect(screen.getByRole('region', { name: '混合ワクチンの接種証明書から入力する' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '090-1234-5678' } })
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    expect(screen.getByRole('textbox', { name: /^愛犬のお名前/ })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '混合ワクチンの接種証明書から入力する' })).not.toBeInTheDocument()
  })
})

describe('address from the postal code', () => {
  beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}) })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  const withAddress = normalizeReceptionForm({
    courses: [{ dogCount: 1, title: '愛犬 1頭' }],
    receptionFields: [{ fieldKey: 'customer_address', enabled: true }],
  })

  function openOwnerStep(lookup: (postalCode: string) => Promise<{ state: string; city: string; address1: string }[]>) {
    render(<ReceptionFlow tenantId="tn_postaltest" form={withAddress} onSubmitReception={vi.fn()} onLookupPostalCode={lookup} />)
    fireEvent.click(screen.getByRole('radio', { name: /愛犬 1頭/ }))
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
  }

  it('fills the prefecture, city and town once seven digits are typed', async () => {
    vi.useFakeTimers()
    const lookup = vi.fn(async () => [{ state: '東京都', city: '千代田区', address1: '千代田' }])
    openOwnerStep(lookup)
    fireEvent.change(screen.getByRole('textbox', { name: /^郵便番号/ }), { target: { value: '100-0001' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    vi.useRealTimers()

    expect(lookup).toHaveBeenCalledWith('1000001')
    expect(screen.getByRole('textbox', { name: /^都道府県/ })).toHaveValue('東京都')
    expect(screen.getByRole('textbox', { name: /^市区町村/ })).toHaveValue('千代田区')
    expect(screen.getByRole('textbox', { name: /^番地/ })).toHaveValue('千代田')
    expect(screen.getByText('住所を入力しました。番地を続けて入力してください。')).toBeVisible()
  })

  it('keeps a street number the guest already typed', async () => {
    vi.useFakeTimers()
    const lookup = vi.fn(async () => [{ state: '東京都', city: '千代田区', address1: '千代田' }])
    openOwnerStep(lookup)
    fireEvent.change(screen.getByRole('textbox', { name: /^番地/ }), { target: { value: '千代田1-1' } })
    fireEvent.change(screen.getByRole('textbox', { name: /^郵便番号/ }), { target: { value: '1000001' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    vi.useRealTimers()

    expect(screen.getByRole('textbox', { name: /^番地/ })).toHaveValue('千代田1-1')
  })

  it('lets the guest pick when one code covers several towns', async () => {
    vi.useFakeTimers()
    openOwnerStep(async () => [
      { state: '北海道', city: '架空市', address1: '一条' },
      { state: '北海道', city: '架空市', address1: '二条' },
    ])
    fireEvent.change(screen.getByRole('textbox', { name: /^郵便番号/ }), { target: { value: '0600000' } })
    await act(async () => { await vi.advanceTimersByTimeAsync(500) })
    vi.useRealTimers()

    fireEvent.click(screen.getByRole('radio', { name: '北海道架空市二条' }))
    expect(screen.getByRole('textbox', { name: /^番地/ })).toHaveValue('二条')
  })
})

describe('the store’s own checklist', () => {
  beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}) })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('asks the store’s items instead of the fixed rules and sends the answers', async () => {
    const withChecklist = normalizeReceptionForm({
      courses: [{ dogCount: 1, title: '愛犬 1頭' }],
      rules: [{ id: 'vaccination', title: '混合ワクチンを確認しました', detail: '' }],
      fieldConsentItems: [
        { consentKey: 'vaccination', label: '狂犬病と混合ワクチンを接種済みです。', body: null, required: true, termsVersion: '1' },
        { consentKey: 'toys', label: 'おもちゃはほかのワンちゃんに配慮して使います。', body: null, required: true, termsVersion: '1' },
      ],
    })
    const submit = vi.fn(async () => ({ code: '123456', storeName: 'わんテラス本店', ownerName: '架空 花子', dogCount: 1, totalAmount: 1600, expiresAt: '' }))
    render(<ReceptionFlow tenantId="tn_checklisttest" form={withChecklist} onSubmitReception={submit} />)
    fireEvent.click(screen.getByRole('radio', { name: /愛犬 1頭/ }))
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    fireEvent.change(screen.getByRole('textbox', { name: /^お名前/ }), { target: { value: '架空 花子' } })
    fireEvent.change(screen.getByRole('textbox', { name: /^電話番号/ }), { target: { value: '090-0000-0000' } })
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))
    fireEvent.change(screen.getByRole('textbox', { name: /^愛犬のお名前/ }), { target: { value: 'モカ' } })
    fireEvent.change(screen.getByRole('textbox', { name: /^犬種/ }), { target: { value: '柴犬' } })
    fireEvent.change(screen.getByRole('spinbutton', { name: /^年齢/ }), { target: { value: '3' } })
    fireEvent.click(screen.getByRole('radio', { name: 'メス' }))
    fireEvent.click(screen.getByRole('button', { name: '次へ進む' }))

    expect(screen.queryByText('混合ワクチンを確認しました')).not.toBeInTheDocument()
    const submitButton = screen.getByRole('button', { name: 'この内容で事前受付する' })
    fireEvent.click(screen.getByRole('checkbox', { name: /狂犬病と混合ワクチン/ }))
    expect(submitButton).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: /おもちゃ/ }))
    await act(async () => { fireEvent.click(submitButton) })

    expect(submit).toHaveBeenCalledWith(expect.objectContaining({
      confirmedRules: [],
      fieldConsents: [
        { consentKey: 'vaccination', termsVersion: '1', label: '狂犬病と混合ワクチンを接種済みです。', body: null, accepted: true },
        { consentKey: 'toys', termsVersion: '1', label: 'おもちゃはほかのワンちゃんに配慮して使います。', body: null, accepted: true },
      ],
    }))
  })
})
