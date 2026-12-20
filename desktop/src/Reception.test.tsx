import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import Reception from './Reception'
import { scan as combinationScan } from '../../tests/fixtures/combination-certificate.json'
import { currentStore, selectStore } from './auth/session'
import { CUSTOMER, PRE_RECEPTION, RECEPTION, RECEPTION_FORM, defaultRoutes, json, mockApi } from './test/mockApi'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  selectStore(null)
  window.localStorage.clear()
})

async function renderConnected(staff = false) {
  if (!currentStore()) selectStore({ id: 'tn_test', name: 'テスト店舗' })
  render(<Reception staff={staff} />)
  await screen.findByRole('heading', { name: '利用コースを選ぶ' })
}

async function readCertificatePhoto() {
  fireEvent.change(screen.getByLabelText('証明書 1 の写真'), { target: { files: [new File(['jpeg'], 'certificate.jpg', { type: 'image/jpeg' })] } })
  await screen.findByRole('button', { name: '証明書 1 の有効期限' })
}

async function continueAfterLookup() {
  await waitFor(() => expect(screen.getByRole('button', { name: /次へ進む/ })).toBeEnabled())
  next()
}

const next = () => fireEvent.click(screen.getByRole('button', { name: /次へ進む/ }))

function chooseCourse(size: 1 | 2) {
  fireEvent.click(screen.getByLabelText(new RegExp(`愛犬 ${size}頭`)))
  next()
}

function fillOwner() {
  fireEvent.change(screen.getByLabelText(/お名前 必須/), { target: { value: '山田 花子' } })
  fireEvent.change(screen.getByLabelText(/ふりがな 必須/), { target: { value: 'やまだ はなこ' } })
  fireEvent.change(screen.getByLabelText(/電話番号 必須/), { target: { value: '090-1234-5678' } })
}

function fillDog(index = 0) {
  fireEvent.change(screen.getAllByLabelText(/愛犬のお名前 必須/)[index], { target: { value: 'モカ' } })
  fireEvent.change(screen.getAllByLabelText(/犬種 必須/)[index], { target: { value: 'トイプードル' } })
  fireEvent.change(screen.getAllByLabelText(/年齢 必須/)[index], { target: { value: '5' } })
  fireEvent.click(screen.getAllByRole('radio', { name: 'メス' })[index])
}

test('renders the courses and prices published by the API', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  expect(screen.getByText('1,600円')).toBeInTheDocument()
  expect(screen.getByText('2,600円')).toBeInTheDocument()
  expect(screen.getAllByText('ドッグラン1日利用 + 飲食割引券650円')).toHaveLength(2)
})

test('will not advance until a course is chosen', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  next()
  expect(screen.getByRole('alert')).toHaveTextContent('愛犬の頭数を選んでください')
})

test('input fields cannot submit the reception through a native form', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  chooseCourse(1)
  expect(screen.getByLabelText<HTMLInputElement>(/お名前 必須/).form).toBeNull()
})

test('never skips a required phone when other fields are missing', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  chooseCourse(1)
  fireEvent.change(screen.getByLabelText(/お名前 必須/), { target: { value: '山田 花子' } })
  next()

  expect(screen.getByRole('alert')).toHaveTextContent('電話番号を入力してください。')
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('電話番号を入力してください。')
  expect(screen.queryByRole('button', { name: 'このまま進む' })).not.toBeInTheDocument()
})

test('rejects a phone number that is too short', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  chooseCourse(1)
  fillOwner()
  fireEvent.change(screen.getByLabelText(/電話番号 必須/), { target: { value: '0120' } })
  next()

  expect(screen.getByRole('alert')).toHaveTextContent('10桁または11桁')
})

test('validates a partially entered address and keeps it when navigating back', async () => {
  mockApi(defaultRoutes())
  await renderConnected()
  chooseCourse(1)
  fillOwner()
  fireEvent.change(screen.getByLabelText('郵便番号'), { target: { value: '100-0001' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('都道府県を入力してください。')
  fireEvent.change(screen.getByLabelText('都道府県'), { target: { value: '東京都' } })
  fireEvent.change(screen.getByLabelText('市区町村'), { target: { value: '千代田区' } })
  fireEvent.change(screen.getByLabelText('番地'), { target: { value: '千代田1-1' } })
  next()
  fireEvent.click(screen.getByRole('button', { name: '戻る' }))
  expect(screen.getByLabelText('郵便番号')).toHaveValue('100-0001')
})

test('warns about missing age and sex but never accepts out-of-range ages', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  chooseCourse(1)
  fillOwner()
  next()

  fireEvent.change(screen.getByLabelText(/愛犬のお名前 必須/), { target: { value: 'モカ' } })
  fireEvent.change(screen.getByLabelText(/犬種 必須/), { target: { value: 'トイプードル' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('年齢、性別')

  fireEvent.change(screen.getByLabelText(/年齢 必須/), { target: { value: '300' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('1頭目の年齢は0〜30歳の範囲で入力してください。')

  fireEvent.change(screen.getByLabelText(/年齢 必須/), { target: { value: '5' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('未入力の項目 性別')
})

test('sends every entered field and shows the number issued by the API', async () => {
  let sent: unknown
  const routes = defaultRoutes()
  routes.unshift([
    /\/v1\/pre-receptions$/,
    (_url, init) => {
      if (init?.method !== 'POST') return json({ preReceptions: [] })
      sent = JSON.parse(String(init.body))
      return json({ code: '123456' }, 201)
    },
  ])
  mockApi(routes)
  await renderConnected()

  chooseCourse(1)
  fillOwner()
  fireEvent.change(screen.getByLabelText('メール'), { target: { value: 'hanako@example.com' } })
  fireEvent.change(screen.getByLabelText('郵便番号'), { target: { value: '100-0001' } })
  fireEvent.change(screen.getByLabelText('都道府県'), { target: { value: '東京都' } })
  fireEvent.change(screen.getByLabelText('市区町村'), { target: { value: '千代田区' } })
  fireEvent.change(screen.getByLabelText('番地'), { target: { value: '千代田1-1' } })
  fireEvent.change(screen.getByLabelText(/建物名・部屋番号/), { target: { value: 'サンプル101' } })
  next()
  fillDog()
  next()
  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))

  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
  await waitFor(() =>
    expect(sent).toEqual({
      owner: {
        name: '山田 花子',
        nameKana: 'やまだ はなこ',
        phone: '09012345678',
        email: 'hanako@example.com',
        address: { country: 'JP', postalCode: '1000001', state: '東京都', city: '千代田区', address1: '千代田1-1', address2: 'サンプル101' },
      },
      dogs: [{ name: 'モカ', breed: 'トイプードル', ageYears: 5, sex: 'female' }],
      confirmedRules: ['vaccination', 'health', 'supervision', 'manners'],
    }),
  )
})

test('collects one entry per dog on the two dog course', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  chooseCourse(2)
  fillOwner()
  next()

  expect(screen.getAllByLabelText(/愛犬のお名前 必須/)).toHaveLength(2)
  fillDog(0)
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('2頭目の愛犬のお名前を入力してください。')
})

test('shows the message the API returns and keeps what was entered', async () => {
  const routes = defaultRoutes()
  routes.unshift([
    /\/v1\/pre-receptions$/,
    (_url, init) =>
      init?.method === 'POST'
        ? json(
            { error: 'invalid_reception', message: 'ご利用前の確認事項をすべてご確認ください。' },
            400,
          )
        : json({ preReceptions: [] }),
  ])
  mockApi(routes)
  await renderConnected()

  chooseCourse(1)
  fillOwner()
  next()
  fillDog()
  next()
  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))

  expect(await screen.findByText('ご利用前の確認事項をすべてご確認ください。')).toBeInTheDocument()
  expect(screen.getByText('山田 花子', { selector: '.review-list strong' })).toBeInTheDocument()
})

test('does not report that the service is available when the database is unreachable', async () => {
  mockApi([
    [
      /\/healthz$/,
      () => json({ status: 'degraded', service: 'field-cafe-api', database: 'unreachable' }, 503),
    ],
    [/\/v1\/reception-form$/, () => json({ message: 'サーバ側で問題が発生しました。' }, 503)],
  ])
  render(<Reception />)

  expect(await screen.findByText('サーバ側で問題が発生しました。')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: '受付サービスへ再接続する' })).toBeInTheDocument()
})

/// 受付票はお客さまの手元に残る紙なので、他店舗の屋号が載ってはいけない。
test('prints the store the terminal is signed in as on the receipt', async () => {
  mockApi(defaultRoutes())
  selectStore({ id: 'tn_01store', name: 'Smoke Test 0822' })
  await renderConnected()
  // 受付票は受付が済んでから出る。入力中の画面には置かない。
  expect(document.querySelector('.receipt-paper')).toBeNull()
  chooseCourse(1)
  fillOwner()
  next()
  fillDog()
  next()
  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')

  expect(
    screen.getByText('Smoke Test 0822', { selector: '.receipt-footer span' }),
  ).toBeInTheDocument()
})

/** スマートフォンで事前受付した方は、4段階を歩かずに受付コードで受付できる。 */
test('completes a reception from a pre-reception code', async () => {
  let confirmed: string | undefined
  const routes = defaultRoutes()
  routes.unshift([
    /\/v1\/pre-receptions\/482913\/confirm$/,
    (url, init) => {
      if (init?.method === 'POST') confirmed = url
      return json({ ...RECEPTION, status: 'accepted' }, 201)
    },
  ])
  mockApi(routes)
  await renderConnected()

  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  expect(screen.getByRole('heading', { name: '事前受付コードを入力する' })).toBeInTheDocument()

  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '482913' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))

  // 中身を見せてから受付する。
  expect(await screen.findByText('佐藤 太郎')).toBeInTheDocument()
  expect(screen.getByText('レオ')).toBeInTheDocument()
  expect(screen.getAllByText(/柴犬/).length).toBeGreaterThan(0)
  expect(confirmed).toBeUndefined()

  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))

  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
  expect(confirmed).toMatch(/\/v1\/pre-receptions\/482913\/confirm$/)
})

test('explains a code that is not found and lets the guest try again', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '12' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  expect(screen.getByRole('alert')).toHaveTextContent('6桁の数字')

  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '000000' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('見つかりません'))

  // 戻れば、段階式の受付に何も残らない。
  fireEvent.click(screen.getByRole('button', { name: 'はじめの画面へ戻る' }))
  expect(screen.getByRole('heading', { name: '利用コースを選ぶ' })).toBeInTheDocument()
})

test('uses the explicitly selected free Field plan when confirming a pre-reception', async () => {
  let body: { reception?: { planId?: string } } | undefined
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM,
    receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'plan', label: '会員プラン', enabled: true, required: true }],
    membershipPlans: [{ id: 'free-plan', name: '無料会員', feeJpy: 0, active: true }, { id: 'paid-plan', name: '有料会員', feeJpy: 500, active: true }],
  })])
  routes.unshift([/\/v1\/pre-receptions\/482913\/confirm$/, (_url, init) => { body = JSON.parse(String(init?.body)); return json({ ...RECEPTION, status: 'accepted' }, 201) }])
  mockApi(routes)
  await renderConnected()
  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '482913' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  await screen.findByRole('radiogroup', { name: '会員プラン' })
  expect(screen.getByRole('radio', { name: /有料会員/ })).toBeDisabled()
  fireEvent.click(screen.getByRole('radio', { name: '無料会員' }))
  await waitFor(() => expect(screen.getByRole('button', { name: /この内容で受付する/ })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(body?.reception?.planId).toBe('free-plan')
})

test('offers only names from a phone alone and clears the selected name when the number changes', async () => {
  const fetch = mockApi([
    [/\/v1\/receptions\/customer-names$/, () => json([
      { customerId: 'cus_first', name: '見本 花子' }, { customerId: 'cus_second', name: '見本 太郎' },
    ])],
    ...defaultRoutes(),
  ])
  await renderConnected()
  chooseCourse(1)
  const phone = screen.getByLabelText(/電話番号 必須/)
  expect(screen.getAllByRole('textbox')[0]).toBe(phone)
  const name = screen.getByLabelText(/お名前 必須/)
  fireEvent.change(phone, { target: { value: '09000002468' } })
  const first = await screen.findByRole('radio', { name: '見本 花子' }, { timeout: 3000 })
  expect(screen.getByRole('radio', { name: '見本 太郎' })).not.toBeChecked()
  expect(name).toHaveValue('')
  fireEvent.click(first)
  expect(name).toHaveValue('見本 花子')
  expect(screen.getByLabelText(/ふりがな 必須/)).toHaveValue('')
  expect(screen.getByLabelText('メール')).toHaveValue('')
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/customer-lookup'), expect.anything())
  fireEvent.change(phone, { target: { value: '090' } })
  expect(screen.queryByRole('radiogroup', { name: '登録済みのお名前' })).not.toBeInTheDocument()
  expect(name).toHaveValue('')
})

test('suggests only a matching name on the owner step, without overwriting input or carrying a changed phone forward', async () => {
  const contacts: string[] = []
  mockApi([
    [/\/v1\/receptions\/customer-names$/, (_url, init) => {
      contacts.push(JSON.parse(String(init?.body)).contact)
      return json(['山田花子', '山田太郎'].map((name, i) => ({
        customerId: 'cus_' + i, name,
      })))
    }],
    ...defaultRoutes(),
  ])
  await renderConnected()
  chooseCourse(1)
  fillOwner()
  const phone = screen.getByLabelText(/電話番号 必須/)
  await waitFor(() => expect(screen.getByRole('heading', { name: 'お客さま情報' })).toHaveFocus())
  phone.focus()
  const guest = await screen.findByRole('radio', { name: '山田花子' }, { timeout: 3000 })
  expect(phone).toHaveFocus()
  expect(guest).not.toBeChecked()
  expect(screen.queryByText(/山田太郎/)).not.toBeInTheDocument()
  fireEvent.click(guest)
  expect(screen.getByLabelText('メール')).toHaveValue('')
  expect(phone).toHaveValue('09012345678')
  fireEvent.change(phone, { target: { value: '０９０－１２３４－５６７８' } })
  expect(phone).toHaveValue('09012345678')
  expect(screen.getByLabelText(/お名前 必須/)).toHaveValue('山田 花子')
  expect(screen.getByRole('radio', { name: '山田花子' })).toBeChecked()
  fireEvent.change(phone, { target: { value: '090' } })
  expect(screen.queryByRole('radio', { name: /山田花子/ })).not.toBeInTheDocument()
  expect(contacts).toEqual(['09012345678'])
})

test('checks the normalized phone before the checklist and keeps the chosen guest through confirmation', async () => {
  const routes = defaultRoutes()
  let confirmed: unknown
  const contacts: string[] = []
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM,
    receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: false }] })])
  routes.unshift([/\/v1\/receptions\/customer-names$/, (_url, init) => {
    contacts.push(JSON.parse(String(init?.body)).contact)
    return json(['山田花子', '山田太郎'].map((name, index) => ({
      customerId: 'cus_' + index, name,
    })))
  }])
  let attempts = 0
  routes.unshift([/\/v1\/reception-membership\/customers\/cus_0\/dog-matches$/, () => ++attempts === 1
    ? json({ message: '登録情報を読み込めませんでした' }, 503)
    : json([])])
  routes.unshift([/\/v1\/pre-receptions\/123456\/confirm$/, (_url, init) => {
    confirmed = JSON.parse(String(init?.body)).reception
    return json({ ...RECEPTION, status: 'accepted' }, 201)
  }])
  const fetch = mockApi(routes)
  await renderConnected()
  chooseCourse(1); fillOwner()
  fireEvent.change(screen.getByLabelText(/電話番号 必須/), { target: { value: '+81 90 1234 5678' } })
  next()
  const guest = await screen.findByRole('radio', { name: '山田花子' })
  expect(contacts).toEqual(['09012345678'])
  expect(guest).not.toBeChecked()
  expect(screen.queryByText(/山田太郎/)).not.toBeInTheDocument()
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('電話番号の下に表示されたお名前を選んでください')
  expect(screen.queryByLabelText(/愛犬のお名前 必須/)).not.toBeInTheDocument()
  fireEvent.click(guest)
  next()
  fillDog()
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/reception-membership/customers/'), expect.anything())
  next()
  fireEvent.click(await screen.findByRole('button', { name: '愛犬の登録情報を再取得する' }))
  fireEvent.click(await screen.findByRole('radio', { name: '新規登録する' }))
  screen.getAllByRole('checkbox').forEach(box => fireEvent.click(box))
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(confirmed).toMatchObject({ confirmedCustomerId: 'cus_0', confirmedSubjectIds: [null] })
})

test('offers a retry instead of asking for an unavailable member after lookup fails', async () => {
  const routes = defaultRoutes()
  let attempts = 0
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM,
    receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'plan', label: '会員プラン', enabled: true, required: false }] })])
  routes.unshift([/\/v1\/receptions\/customer-names$/, () => ++attempts === 1 ? json({ message: 'unavailable' }, 503) : json([])])
  mockApi(routes)
  await renderConnected()
  chooseCourse(1); fillOwner(); next()
  expect(await screen.findByRole('alert')).toHaveTextContent('登録情報を確認できませんでした')
  expect(screen.getByRole('button', { name: /次へ進む/ })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: '会員を再検索する' }))
  await continueAfterLookup()
  expect(attempts).toBe(2)
  fillDog()
  next()
  expect(screen.getByRole('heading', { name: 'ご利用前の確認' })).toBeInTheDocument()
})

test('requires explicit customer selection to send a returning member identity', async () => {
  let body: { reception?: { confirmedCustomerId?: string; confirmedSubjectIds?: (string | null)[] } } | undefined
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM,
    receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'plan', label: '会員プラン', enabled: true, required: true }], membershipPlans: [] })])
  routes.unshift([/\/v1\/receptions\/customer-names$/, () => json([{ customerId: 'cus_verified', name: PRE_RECEPTION.owner.name }])])
  routes.unshift([/\/v1\/reception-membership\/customers\/cus_verified\/dog-matches$/, () => json([{ id: 'dog_verified', subjectType: 'dog', name: 'レオ', archived: false }])])
  routes.unshift([/\/v1\/pre-receptions\/482913\/confirm$/, (_url, init) => { body = JSON.parse(String(init?.body)); return json({ ...RECEPTION, status: 'accepted' }, 201) }])
  mockApi(routes)
  await renderConnected()
  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '482913' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  const member = await screen.findByRole('radio', { name: '佐藤 太郎' }, { timeout: 5000 })
  expect(member).not.toHaveAccessibleName(/cus_verified|080-9876-5432/)
  expect(member).not.toBeChecked()
  fireEvent.click(member)
  await screen.findByRole('radiogroup', { name: /愛犬 .* の登録確認/ })
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  expect(body).toBeUndefined()
  expect(screen.getByRole('alert')).toHaveTextContent('確認')
  fireEvent.click(screen.getByRole('radio', { name: 'レオ' }))
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(body?.reception?.confirmedCustomerId).toBe('cus_verified')
  expect(body?.reception?.confirmedSubjectIds).toEqual(['dog_verified'])
})

test('requires staff to choose the existing certificate after choosing its dog', async () => {
  let body: { reception?: { confirmedSubjectIds?: string[]; confirmedCredentialIds?: string[]; credentialUpdates?: { id: string; expectedUpdatedAt: string; expiresOn: string | null }[] } } | undefined
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true }] })])
  routes.unshift([/\/v1\/receptions\/customer-names$/, () => json([{ customerId: 'cus_verified', name: PRE_RECEPTION.owner.name }])])
  routes.unshift([/\/v1\/reception-membership\/customers\/cus_verified$/, () => json({ activePlan: null, subjects: [{ id: 'dog_verified', subjectType: 'dog', name: 'モカ', archived: false }], credentials: [{ id: 'cert_verified', subjectId: 'dog_verified', kind: 'certificate', label: '混合ワクチン', issuedOn: null, expiresOn: '2027-01-01', verifiedAt: null, archived: false, updatedAt: '2026-10-01T00:00:00Z' }] })])
  routes.unshift([/\/v1\/pre-receptions\/482913\/confirm$/, (_url, init) => { body = JSON.parse(String(init?.body)); return json({ ...RECEPTION, status: 'accepted' }, 201) }])
  mockApi(routes)
  await renderConnected(true)
  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '482913' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  fireEvent.click(await screen.findByRole('radio', { name: '佐藤 太郎' }))
  fireEvent.click(await screen.findByRole('radio', { name: 'モカ' }))
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  expect(body).toBeUndefined()
  expect(screen.getByRole('alert')).toHaveTextContent('証明書')
  fireEvent.click(screen.getByRole('checkbox', { name: /混合ワクチン.*2027-01-01/ }))
  fireEvent.click(screen.getByRole('button', { name: 'この証明書を更新' }))
  fireEvent.click(screen.getByRole('button', { name: '混合ワクチン の更新の有効期限' }))
  fireEvent.change(screen.getByRole('textbox', { name: '年' }), { target: { value: '2028' } })
  fireEvent.click(screen.getByRole('button', { name: '2028年1月1日' }))
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  expect(body).toBeUndefined()
  expect(screen.getByRole('alert')).toHaveTextContent('更新する証明書')
  fireEvent.click(screen.getByLabelText('更新した証明書を確認した'))
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(body?.reception?.confirmedSubjectIds).toEqual(['dog_verified'])
  expect(body?.reception?.confirmedCredentialIds).toEqual(['cert_verified'])
  expect(body?.reception?.credentialUpdates?.[0]).toMatchObject({ id: 'cert_verified', expectedUpdatedAt: '2026-10-01T00:00:00Z', expiresOn: '2028-01-01' })
})

test('staff can enter a new certificate when confirming a pre-reception', async () => {
  let body: { reception?: { newCredentials?: { dogIndex: number; kind: string; label: string; expiresOn?: string; verified: boolean }[] } } | undefined
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-credentials\/extract\?includeDetails=true$/, () => json({ issuedOn: '2026-01-10', expiresOn: '2028-09-17', expiryAbsent: false })])
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true }] })])
  routes.unshift([/\/v1\/pre-receptions\/482913\/confirm$/, (_url, init) => { body = JSON.parse(String(init?.body)); return json({ ...RECEPTION, status: 'accepted' }, 201) }])
  mockApi(routes)
  await renderConnected()
  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '482913' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  await addCredential()
  expect(screen.queryByLabelText('証明書 1 の種類コード')).not.toBeInTheDocument()
  expect(screen.queryByLabelText('証明書 1 の名前')).not.toBeInTheDocument()
  await readCertificatePhoto()
  fireEvent.click(screen.getByLabelText('証明書を確認した'))
  await waitFor(() => expect(screen.getByRole('button', { name: /この内容で受付する/ })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(body?.reception?.newCredentials).toEqual([{ dogIndex: 0, kind: 'vaccination', label: 'ワクチン接種証明書', issuedOn: '2026-01-10', expiresOn: '2028-09-17', verified: true }])
})

test('stages direct staff certificate registration and retains the code if confirmation fails', async () => {
  let stages = 0
  let codeStoredAtConfirm = false
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-credentials\/extract\?includeDetails=true$/, () => json({ issuedOn: '2026-01-10', expiresOn: '2028-09-17', expiryAbsent: false })])
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true }] })])
  routes.unshift([/\/v1\/pre-receptions$/, (_url, init) => { if (init?.method === 'POST') { stages++; return json({ code: '123456' }, 201) }; return json({ preReceptions: [] }) }])
  routes.unshift([/\/v1\/pre-receptions\/123456\/confirm$/, () => { codeStoredAtConfirm = window.localStorage.getItem('field-cafe.pending-staff.tn_test') === '123456'; return json({ message: '結果を確認してください' }, 502) }])
  mockApi(routes)
  selectStore({ id: 'tn_test', name: 'テスト店舗' })
  await renderConnected()
  chooseCourse(1); fillOwner()
  await addCredential()
  await readCertificatePhoto()
  fireEvent.click(screen.getByRole('checkbox', { name: '証明書を確認した' }))
  await continueAfterLookup(); fillDog(); await continueAfterLookup()
  screen.getAllByRole('checkbox').forEach(checkbox => { if (!(checkbox as HTMLInputElement).checked) fireEvent.click(checkbox) })
  await waitFor(() => expect(screen.getByRole('button', { name: /次へ進む/ })).toBeEnabled())
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  expect(await screen.findByText(/前回の受付コード 123456/)).toBeInTheDocument()
  expect(codeStoredAtConfirm).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  await waitFor(() => expect(screen.getByText('前回の受付結果を確認してください。')).toBeInTheDocument())
  expect(stages).toBe(1)
})

test('restores a completed receipt after a lost confirmation response without another write', async () => {
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/pre-receptions\/123456\/result$/, (_url, init) => {
    expect(init?.method ?? 'GET').toBe('GET')
    return json({ status: 'confirmed', reception: RECEPTION })
  }])
  mockApi(routes)
  selectStore({ id: 'tn_test', name: 'テスト店舗' })
  window.localStorage.setItem('field-cafe.pending-staff.tn_test', '123456')
  await renderConnected()
  fireEvent.click(await screen.findByRole('button', { name: '受付結果を確認' }))
  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
  expect(window.localStorage.getItem('field-cafe.pending-staff.tn_test')).toBeNull()
})

test('a different device can retrieve an already confirmed receipt by code', async () => {
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/pre-receptions\/123456$/, () => json({ message: '受付済みです' }, 409)])
  routes.unshift([/\/v1\/pre-receptions\/123456\/result$/, () => json({ status: 'confirmed', reception: RECEPTION })])
  mockApi(routes)
  selectStore({ id: 'tn_test', name: 'テスト店舗' })
  await renderConnected()
  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '123456' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
})

test('direct staff reception stages a free plan and clears the recovery code on success', async () => {
  let confirmed: { reception?: { planId?: string } } | undefined
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'plan', label: '会員プラン', enabled: true, required: true }], membershipPlans: [{ id: 'free-plan', name: '無料会員', feeJpy: 0, active: true }] })])
  routes.unshift([/\/v1\/pre-receptions$/, () => json({ code: '654321' }, 201)])
  routes.unshift([/\/v1\/pre-receptions\/654321\/confirm$/, (_url, init) => { confirmed = JSON.parse(String(init?.body)); return json({ ...RECEPTION, status: 'accepted' }, 201) }])
  mockApi(routes); selectStore({ id: 'tn_test', name: 'テスト店舗' })
  await renderConnected(); chooseCourse(1); fillOwner(); await continueAfterLookup(); fillDog(); await continueAfterLookup()
  screen.getAllByRole('checkbox').forEach(checkbox => fireEvent.click(checkbox))
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('未入力の項目 会員プラン')
  fireEvent.click(await screen.findByRole('radio', { name: '無料会員' }))
  await waitFor(() => expect(screen.getByRole('button', { name: /次へ進む/ })).toBeEnabled())
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(confirmed?.reception?.planId).toBe('free-plan')
  expect(window.localStorage.getItem('field-cafe.pending-staff.tn_test')).toBeNull()
})

const fieldConsentItem = {
  consentKey: 'facility_terms', label: '施設利用規約に同意する', body: 'サンプル施設の利用規約です。',
  required: true, termsVersion: 'v2', active: true,
}

test('collects the actual Field consent wording before registering and resets it for the next guest', async () => {
  let sent: { fieldConsents?: unknown[] } | undefined
  const routes = defaultRoutes()
  routes.unshift(
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, fieldConsentItems: [fieldConsentItem] })],
    [/\/v1\/pre-receptions$/, (_url, init) => {
      sent = JSON.parse(String(init?.body))
      return json({ code: '123456' }, 201)
    }],
  )
  mockApi(routes)
  await renderConnected()
  chooseCourse(1)
  fillOwner()
  next()
  fillDog()
  next()
  for (const rule of RECEPTION_FORM.rules) fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(rule.title) }))
  expect(screen.getByRole('button', { name: /次へ進む/ })).toBeDisabled()
  expect(screen.getByText(fieldConsentItem.body)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('checkbox', { name: /施設利用規約/ }))
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
  expect(sent?.fieldConsents).toEqual([{
    consentKey: 'facility_terms', label: fieldConsentItem.label, body: fieldConsentItem.body,
    termsVersion: 'v2', accepted: true,
  }])
  fireEvent.click(screen.getByRole('button', { name: 'はじめの画面へ戻る' }))
  await screen.findByRole('heading', { name: '利用コースを選ぶ' })
  chooseCourse(1)
  fillOwner()
  next()
  fillDog()
  next()
  expect(screen.getByRole('checkbox', { name: /施設利用規約/ })).not.toBeChecked()
})

test('returning to the first screen does not wait for the form to load again', async () => {
  mockApi(defaultRoutes())
  await renderConnected()
  chooseCourse(1)
  fillOwner()
  next()
  fillDog()
  next()
  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  fireEvent.click(screen.getByRole('button', { name: 'はじめの画面へ戻る' }))
  expect(screen.getByRole('heading', { name: '利用コースを選ぶ' })).toBeInTheDocument()
  expect(screen.queryByText('受付フォームを読み込んでいます…')).not.toBeInTheDocument()
})

test('the receipt says when no certificate was checked', async () => {
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: false }] })])
  routes.unshift([/\/v1\/pre-receptions\/482913\/confirm$/, () => json({ ...RECEPTION, status: 'accepted' }, 201)])
  mockApi(routes)
  await renderConnected()
  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '482913' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  await waitFor(() => expect(screen.getByRole('button', { name: /この内容で受付する/ })).toBeEnabled())
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(screen.getByRole('note')).toHaveTextContent('証明書：未確認')
})

test('collects Field consents at the terminal when confirming a pre-reception code', async () => {
  let sent: unknown
  const routes = defaultRoutes()
  routes.unshift(
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, fieldConsentItems: [fieldConsentItem] })],
    [/\/v1\/pre-receptions\/482913\/confirm$/, (_url, init) => {
      sent = JSON.parse(String(init?.body))
      return json({ ...RECEPTION, status: 'accepted' }, 201)
    }],
  )
  mockApi(routes)
  await renderConnected()
  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '482913' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  const consent = await screen.findByRole('checkbox', { name: /施設利用規約/ })
  expect(screen.getByRole('button', { name: /この内容で受付する/ })).toBeDisabled()
  fireEvent.click(consent)
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
  expect(sent).toMatchObject({ fieldConsents: [{
    consentKey: 'facility_terms', label: fieldConsentItem.label, body: fieldConsentItem.body,
    termsVersion: 'v2', accepted: true,
  }] })
})

test('uses Field labels, visibility and typed custom answers in the registration payload', async () => {
  let sent: any
  const definitions = [
    { fieldKey: 'contact_ok', entityType: 'consumer', fieldType: 'boolean', label: '連絡可否', required: true, active: true, options: null, placeholder: null, sortOrder: 0 },
    { fieldKey: 'size', entityType: 'customer_subject', fieldType: 'select', label: '愛犬のサイズ', required: true, active: true, options: ['小型', '大型'], placeholder: null, sortOrder: 0 },
  ]
  const routes = defaultRoutes()
  routes.unshift(
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [
      { fieldKey: 'subject_name', label: 'わんちゃんのお名前', enabled: true, required: true },
      { fieldKey: 'customer_phone', label: 'ご連絡先', enabled: true, required: false },
      { fieldKey: 'customer_name_kana', label: '読みがな', enabled: false, required: true },
      { fieldKey: 'subject_sex', label: '性別', enabled: false, required: true },
    ], customFieldDefinitions: definitions })],
    [/\/v1\/pre-receptions$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json({ code: '123456' }, 201) }],
  )
  mockApi(routes)
  await renderConnected()
  chooseCourse(1)
  expect(screen.queryByLabelText(/読みがな/)).not.toBeInTheDocument()
  expect(screen.getByLabelText('ご連絡先')).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText(/お名前 必須/), { target: { value: 'サンプル 太郎' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('連絡可否')
  fireEvent.click(screen.getByRole('radio', { name: 'いいえ' }))
  next()
  fireEvent.change(screen.getByLabelText(/わんちゃんのお名前/), { target: { value: 'モカ' } })
  fireEvent.change(screen.getByLabelText(/犬種 必須/), { target: { value: '柴犬' } })
  fireEvent.change(screen.getByLabelText(/年齢 必須/), { target: { value: '0' } })
  expect(screen.queryByLabelText(/性別/)).not.toBeInTheDocument()
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('愛犬のサイズ')
  fireEvent.click(screen.getByRole('radio', { name: '小型' }))
  next()
  for (const rule of RECEPTION_FORM.rules) fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(rule.title) }))
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(sent.owner).toMatchObject({ nameKana: '', phone: '', customFields: { contact_ok: false } })
  expect(sent.dogs[0]).toMatchObject({ sex: '', ageYears: 0, customFields: { size: '小型' } })
})

test('asks breed, age and the checks once when Field also defines them, and offers the owner sex as choices', async () => {
  let sent: any
  const subjectField = (fieldKey: string, fieldType: string, label: string) =>
    ({ fieldKey, entityType: 'customer_subject', fieldType, label, required: false, active: true, options: null, placeholder: null, sortOrder: 0 })
  const consent = { id: 'mci_1', consentKey: 'health', label: '健康上の異常がないこと', body: null, required: false, active: true, termsVersion: '1', sortOrder: 0 }
  const routes = defaultRoutes()
  routes.unshift(
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, rules: [], fieldConsentItems: [consent], receptionFields: [
      { fieldKey: 'subject_name', label: '愛犬のお名前', enabled: true, required: true },
      { fieldKey: 'customer_sex', label: '男性・女性', enabled: true, required: false },
    ], customFieldDefinitions: [subjectField('breed', 'text', '犬種'), subjectField('age', 'number', '年齢')] })],
    [/\/v1\/pre-receptions$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json({ code: '123456' }, 201) }],
  )
  mockApi(routes)
  await renderConnected()
  chooseCourse(1)
  fireEvent.change(screen.getByLabelText(/お名前 必須/), { target: { value: 'サンプル 太郎' } })
  expect(screen.getAllByRole('radio').map((option) => option.textContent)).toEqual(['未選択', '男性', '女性', 'その他'])
  fireEvent.click(screen.getByRole('radio', { name: 'その他' }))
  next()
  fireEvent.change(screen.getByLabelText(/愛犬のお名前/), { target: { value: 'モカ' } })
  expect(screen.getAllByLabelText(/犬種/)).toHaveLength(1)
  expect(screen.getAllByLabelText(/年齢/)).toHaveLength(1)
  fireEvent.change(screen.getByLabelText(/犬種 必須/), { target: { value: '柴犬' } })
  fireEvent.change(screen.getByLabelText(/年齢 必須/), { target: { value: '3' } })
  next()
  expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(sent.owner.sex).toBe('その他')
  expect(sent.confirmedRules).toEqual([])
  expect(sent.dogs[0].customFields).toEqual({ breed: '柴犬', age: 3 })
})

test('registers only when the last step’s confirmation button is pressed', async () => {
  const stage = vi.fn(() => json({ code: '123456' }, 201))
  const confirm = vi.fn(() => json({ ...RECEPTION, status: 'accepted' }, 201))
  mockApi([
    [/\/v1\/pre-receptions$/, stage],
    [/\/v1\/pre-receptions\/123456\/confirm$/, confirm],
    ...defaultRoutes(),
  ])
  await renderConnected()
  chooseCourse(1)
  fillOwner()
  next()
  fillDog()
  next()
  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))
  const nextButton = screen.getByRole('button', { name: /次へ進む/ })
  fireEvent.click(nextButton)
  await waitFor(() => expect(nextButton).not.toBeInTheDocument())
  expect(await screen.findByRole('heading', { name: '入力内容の確認' })).toBeInTheDocument()
  expect(stage).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()

  const confirmButton = screen.getByRole<HTMLButtonElement>('button', { name: /この内容で受付する/ })
  await act(async () => { confirmButton.form?.requestSubmit() })
  expect(stage).not.toHaveBeenCalled()
  expect(confirm).not.toHaveBeenCalled()
  expect(screen.queryByRole('heading', { name: '受付票' })).not.toBeInTheDocument()

  fireEvent.click(confirmButton)
  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
  expect(stage).toHaveBeenCalledTimes(1)
  expect(confirm).toHaveBeenCalledTimes(1)
})

const postalResult = (address1 = '千代田') => ({ postalCode: '1000001', state: '東京都', city: '千代田区', address1 })

test('fills address from a normalized postal code and retains the building', async () => {
  mockApi([[/\/v1\/postal-code-addresses\?postalCode=/, () => json({ items: [postalResult()] })], ...defaultRoutes()])
  await renderConnected()
  chooseCourse(1)
  fireEvent.change(screen.getByLabelText('建物名・部屋番号'), { target: { value: 'サンプル101' } })
  fireEvent.change(screen.getByLabelText('郵便番号'), { target: { value: '１００－０００１' } })
  await waitFor(() => expect(screen.getByLabelText('都道府県')).toHaveValue('東京都'))
  expect(screen.getByLabelText('市区町村')).toHaveValue('千代田区')
  expect(screen.getByLabelText('番地')).toHaveValue('千代田')
  expect(screen.getByLabelText('建物名・部屋番号')).toHaveValue('サンプル101')
})

test('allows selection when a postal code has multiple addresses', async () => {
  mockApi([[/\/v1\/postal-code-addresses\?postalCode=/, () => json({ items: [postalResult(), postalResult('別の町')] })], ...defaultRoutes()])
  await renderConnected()
  chooseCourse(1)
  fireEvent.change(screen.getByLabelText('郵便番号'), { target: { value: '1000001' } })
  fireEvent.click(await screen.findByRole('radio', { name: '東京都千代田区別の町' }))
  expect(screen.getByLabelText('番地')).toHaveValue('別の町')
})

test('keeps manual entry available when postal lookup fails', async () => {
  mockApi([[/\/v1\/postal-code-addresses\?postalCode=/, () => json({}, 503)], ...defaultRoutes()])
  await renderConnected()
  chooseCourse(1)
  fireEvent.change(screen.getByLabelText('郵便番号'), { target: { value: '1000001' } })
  await screen.findByText('住所を取得できませんでした。再検索するか、手入力してください。')
  fireEvent.change(screen.getByLabelText('都道府県'), { target: { value: '東京都' } })
  expect(screen.getByLabelText('都道府県')).toHaveValue('東京都')
})

test('ignores a lookup response after the address is manually edited', async () => {
  let finish!: (response: Response) => void
  mockApi([[/\/v1\/postal-code-addresses\?postalCode=/, () => new Promise<Response>((resolve) => { finish = resolve })], ...defaultRoutes()])
  await renderConnected()
  chooseCourse(1)
  fireEvent.change(screen.getByLabelText('郵便番号'), { target: { value: '1000001' } })
  await waitFor(() => expect(finish).toBeTypeOf('function'))
  fireEvent.change(screen.getByLabelText('番地'), { target: { value: '手入力1-2' } })
  finish(json({ items: [postalResult()] }))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(screen.getByLabelText('番地')).toHaveValue('手入力1-2')
  expect(screen.getByLabelText('都道府県')).toHaveValue('')
})

test('reports a missing postal address without changing the form', async () => {
  mockApi([[/\/v1\/postal-code-addresses\?postalCode=/, () => json({ items: [] })], ...defaultRoutes()])
  await renderConnected()
  chooseCourse(1)
  fireEvent.change(screen.getByLabelText('郵便番号'), { target: { value: '0000000' } })
  await screen.findByText('住所が見つかりません。郵便番号を確認するか、手入力してください。')
  expect(screen.getByLabelText('都道府県')).toHaveValue('')
})

test('hides postal lookup when Field disables the address field', async () => {
  mockApi([[/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [
    { fieldKey: 'customer_address', label: '住所', enabled: false, required: false },
  ] })], ...defaultRoutes()])
  await renderConnected()
  chooseCourse(1)
  expect(screen.queryByLabelText('郵便番号')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '郵便番号から再検索' })).not.toBeInTheDocument()
})

test('finds the next pricing boundary in Japan time', async () => {
  const { msUntilNextPricingBoundary } = await import('./Reception')
  // 14:59 JST → 1 minute to the evening course.
  expect(msUntilNextPricingBoundary(new Date('2026-11-08T05:59:00Z'))).toBe(60_000)
  // 15:00 JST → next switch is midnight JST, 9 hours later.
  expect(msUntilNextPricingBoundary(new Date('2026-11-08T06:00:00Z'))).toBe(9 * 3_600_000)
  // 23:30 JST → 30 minutes.
  expect(msUntilNextPricingBoundary(new Date('2026-11-08T14:30:00Z'))).toBe(30 * 60_000)
})

test('manual certificates can be submitted unverified for later staff review', async () => {
  let sent: { reception?: { newCredentials?: unknown[] } } | undefined
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true }] })])
  routes.unshift([/\/v1\/pre-receptions\/482913\/confirm$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json({ ...RECEPTION, status: 'accepted' }, 201) }])
  mockApi(routes)
  await renderConnected()
  fireEvent.click(screen.getByRole('button', { name: '事前受付コードを入力する' }))
  fireEvent.change(screen.getByLabelText(/受付コード 必須/), { target: { value: '482913' } })
  fireEvent.click(screen.getByRole('button', { name: /内容を確認する/ }))
  await addCredential()
  fireEvent.click(screen.getByRole('button', { name: '手入力する' }))
  fireEvent.change(screen.getByLabelText('証明書 1 の接種日'), { target: { value: '2026-11-10' } })
  expect(screen.getByLabelText('証明書 1 の有効期限')).toHaveValue('')
  expect(screen.getByRole('region', { name: 'スタッフの目視確認' })).toBeInTheDocument()
  expect(screen.queryByRole('checkbox', { name: /原本で目視確認しました/ })).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('証明書 1 の有効期限'), { target: { value: '2027-12-01' } })
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(sent?.reception?.newCredentials).toEqual([{ dogIndex: 0, kind: 'vaccination', label: 'ワクチン接種証明書', issuedOn: '2026-11-10', expiresOn: '2027-12-01', verified: false }])
  expect(screen.getByRole('note')).toHaveTextContent('証明書：スタッフ確認待ち')
})

test.each([combinationScan.expiresOn, '2029-04-03'])('checks in an existing member from one certificate scan with printed expiry %s', async expiresOn => {
  const photo = new File(['photo-bytes'], 'certificate.jpg', { type: 'image/jpeg' })
  const contacts: string[] = []
  const staged: unknown[] = []
  const confirmed: unknown[] = []
  const uploads: unknown[] = []
  const member = { customerId: 'cus_hanako', owner: { name: '架空花子', phone: '09000001234' }, dogs: CUSTOMER.dogs }
  mockApi([
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [
      ...RECEPTION_FORM.receptionFields,
      { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true },
      { fieldKey: 'customer_birth_date', label: '生年月日', enabled: true, required: true },
      { fieldKey: 'subject_birth_date', label: '愛犬の誕生日', enabled: true, required: true },
    ] })],
    [/\/v1\/reception-credentials\/extract\?includeDetails=true$/, (_url, init) => {
      uploads.push(init?.body)
      return json({ ...combinationScan, expiresOn })
    }],
    [/\/v1\/receptions\/customer-names$/, (_url, init) => {
      contacts.push(JSON.parse(String(init?.body)).contact)
      return json([{ customerId: 'cus_other', name: '架空太郎' }, { customerId: member.customerId, name: member.owner.name }])
    }],
    [/\/v1\/reception-membership\/customers\/cus_hanako\/dog-matches$/, (_url, init) => {
      expect(JSON.parse(String(init?.body))).toEqual({ names: ['モカ'] })
      return json([{ id: 'dog_moka', subjectType: 'dog', name: 'モカ', archived: false }])
    }],
    [/\/v1\/pre-receptions$/, (_url, init) => {
      staged.push(JSON.parse(String(init?.body)))
      return json({ code: '123456' }, 201)
    }],
    [/\/v1\/pre-receptions\/123456\/confirm$/, (_url, init) => {
      const input = JSON.parse(String(init?.body)).reception
      confirmed.push(input)
      if (input.confirmedCustomerId !== member.customerId) {
        return json({ message: '既存会員の本人をスタッフが確認して選択してください。' }, 400)
      }
      return json({ ...RECEPTION, status: 'accepted', customer: { ...input.owner, customerId: member.customerId }, dogs: input.dogs }, 201)
    }],
    ...defaultRoutes(),
  ])
  await renderConnected()
  chooseCourse(1)
  expect(screen.getByLabelText(/電話番号 必須/)).toAppearBefore(screen.getByRole('button', { name: '接種証明書を先に読み取る' }))
  fireEvent.click(screen.getByRole('button', { name: '接種証明書を先に読み取る' }))
  fireEvent.change(screen.getByLabelText('接種証明書の写真'), { target: { files: [photo] } })
  expect(await screen.findByRole('button', { name: '証明書 1 の有効期限' })).toHaveTextContent(expiresOn.replaceAll('-', '/'))
  expect(screen.getByLabelText(/お名前 必須/)).toHaveValue('架空 花子')
  const phone = screen.getByLabelText(/電話番号 必須/)
  expect(phone).toHaveValue('09000001234')
  expect(phone).toAppearBefore(screen.getByRole('checkbox', { name: '証明書を確認した' }))
  expect(phone).toAppearBefore(screen.getByLabelText(/お名前 必須/))
  expect(screen.getByLabelText('番地')).toHaveValue('神南1-2-3')
  fireEvent.click(screen.getByRole('checkbox', { name: '証明書を確認した' }))
  const candidate = await screen.findByRole('radio', { name: '架空花子' }, { timeout: 3000 })
  expect(screen.queryByText(/架空太郎/)).not.toBeInTheDocument()
  expect(staged).toHaveLength(0)
  fireEvent.click(candidate)
  next()
  expect(screen.getByLabelText(/愛犬のお名前 必須/)).toHaveValue('モカ')
  expect(screen.queryByRole('radio', { name: '架空花子' })).not.toBeInTheDocument()
  await continueAfterLookup()
  fireEvent.click(await screen.findByRole('radio', { name: 'モカ' }))
  RECEPTION_FORM.rules.forEach(rule => fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(rule.title) })))
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(uploads).toHaveLength(1)
  expect(uploads[0]).toBe(photo)
  expect(contacts).toEqual(['09000001234'])
  expect(staged).toHaveLength(1)
  expect(confirmed).toEqual(staged)
  expect(confirmed[0]).toMatchObject({
    confirmedCustomerId: 'cus_hanako', confirmedSubjectIds: ['dog_moka'],
    owner: {
      name: '架空 花子', nameKana: 'カクウ ハナコ', birthDate: '1986-07-14', phone: '09000001234',
      address: { country: 'JP', postalCode: '1500041', state: '東京都', city: '渋谷区', address1: '神南1-2-3' },
    },
    dogs: [{ name: 'モカ', breed: '柴犬', birthDate: '2021-03-16', sex: 'female' }],
    newCredentials: [{ dogIndex: 0, kind: 'combination_vaccination', issuedOn: '2026-04-03', expiresOn, verified: true }],
  })
})

test('fills owner fields and preserves the exact printed expiry immediately on the first scan', async () => {
  const details = {
    ownerName: '架空 花子', ownerNameKana: 'カクウ ハナコ', ownerPhone: '090-1111-2222',
    ownerAddress: { postalCode: '', state: '東京都', city: '渋谷区', address1: '神南1-2-3', address2: 'サンプル101' },
    dogName: 'モカ', dogBreed: '柴', dogSex: 'female',
  }
  mockApi([
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [
      ...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true },
    ] })],
    [/\/v1\/reception-credentials\/extract\?includeDetails=true$/, () => json({
      issuedOn: '2026-04-03', expiresOn: '2028-09-17', expiryAbsent: false, vaccineType: 'combination_vaccination', details,
    })],
    ...defaultRoutes(),
  ])
  await renderConnected()
  chooseCourse(1)
  fireEvent.change(screen.getByLabelText('都道府県'), { target: { value: '東京都' } })
  fireEvent.change(screen.getByLabelText(/電話番号 必須/), { target: { value: '090-9999-9999' } })
  fireEvent.click(screen.getByRole('button', { name: '接種証明書を先に読み取る' }))
  fireEvent.change(screen.getByLabelText('接種証明書の写真'), { target: { files: [new File(['jpeg'], 'photo.jpg', { type: 'image/jpeg' })] } })
  expect(await screen.findByRole('button', { name: '証明書 1 の有効期限' })).toHaveTextContent('2028/09/17')
  expect(screen.getByRole('checkbox', { name: '証明書を確認した' })).not.toBeChecked()
  expect(screen.getByLabelText(/お名前 必須/)).toHaveValue('架空 花子')
  expect(screen.getByLabelText(/ふりがな 必須/)).toHaveValue('カクウ ハナコ')
  expect(screen.getByLabelText(/電話番号 必須/)).toHaveValue('09099999999')
  expect(screen.getByLabelText('郵便番号')).toHaveValue('')
  expect(screen.getByLabelText('市区町村')).toHaveValue('渋谷区')
  expect(screen.getByLabelText('番地')).toHaveValue('神南1-2-3')
  expect(screen.getByLabelText('建物名・部屋番号')).toHaveValue('サンプル101')
})

test('a first scan without a printed expiry still fills the owner but does not add a dated certificate', async () => {
  mockApi([
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [
      ...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true },
    ] })],
    [/\/v1\/reception-credentials\/extract\?includeDetails=true$/, () => json({
      issuedOn: '2026-04-03', expiresOn: null, expiryAbsent: true, details: { ownerName: '架空 花子' },
    })],
    ...defaultRoutes(),
  ])
  await renderConnected()
  chooseCourse(1)
  fireEvent.click(screen.getByRole('button', { name: '接種証明書を先に読み取る' }))
  fireEvent.change(screen.getByLabelText('接種証明書の写真'), { target: { files: [new File(['jpeg'], 'photo.jpg', { type: 'image/jpeg' })] } })
  expect(await screen.findByRole('button', { name: '接種証明書の有効期限' })).toHaveTextContent('日付を選択')
  expect(screen.getByLabelText(/お名前 必須/)).toHaveValue('架空 花子')
  expect(screen.queryByRole('button', { name: '証明書 1 の有効期限' })).not.toBeInTheDocument()
})

test('does not mix a different owner’s certificate into an existing entry', async () => {
  mockApi([
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [
      ...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true },
    ] })],
    [/\/v1\/reception-credentials\/extract\?includeDetails=true$/, () => json({
      issuedOn: '2026-04-03', expiresOn: '2029-04-03', expiryAbsent: false,
      details: { ownerName: '別人 花子', ownerPhone: '090-1111-2222', dogName: 'モカ' },
    })],
    ...defaultRoutes(),
  ])
  await renderConnected()
  chooseCourse(1)
  fireEvent.change(screen.getByLabelText(/お名前 必須/), { target: { value: '架空 花子' } })
  fireEvent.click(screen.getByRole('button', { name: '接種証明書を先に読み取る' }))
  fireEvent.change(screen.getByLabelText('接種証明書の写真'), { target: { files: [new File(['jpeg'], 'photo.jpg', { type: 'image/jpeg' })] } })
  expect(await screen.findByText(/飼い主名が入力欄と異なります/)).toBeInTheDocument()
  expect(screen.getByLabelText(/お名前 必須/)).toHaveValue('架空 花子')
  expect(screen.getByLabelText(/電話番号 必須/)).toHaveValue('')
  expect(screen.queryByRole('checkbox', { name: '証明書を確認した' })).not.toBeInTheDocument()
})

test('applies a rabies certificate before the guest fields and retains it for the selected dog', async () => {
  let staged: unknown
  const certificate = { issuedOn: '2026-01-10', expiresOn: '2027-01-10', expiryAbsent: false, vaccineType: 'rabies',
    details: { ownerName: '架空 花子', ownerBirthDate: '1986-07-14', dogName: 'ラテ', dogBirthDate: '2021-03-16' } }
  mockApi([
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [
      ...RECEPTION_FORM.receptionFields,
      { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true },
      { fieldKey: 'customer_birth_date', label: '生年月日', enabled: true, required: true },
      { fieldKey: 'subject_birth_date', label: '愛犬の誕生日', enabled: true, required: true },
    ] })],
    [/\/v1\/reception-credentials\/extract\?includeDetails=true$/, () => json(certificate)],
    [/\/v1\/pre-receptions$/, (_url, init) => { staged = JSON.parse(String(init?.body)); return json({ code: '123456' }, 201) }],
    ...defaultRoutes(),
  ])
  await renderConnected()
  chooseCourse(2)
  const name = screen.getByLabelText(/お名前 必須/)
  expect(name).toHaveValue('')
  fireEvent.change(screen.getByLabelText(/電話番号 必須/), { target: { value: '090-1234-5678' } })
  fireEvent.click(screen.getByRole('button', { name: '接種証明書を先に読み取る' }))
  fireEvent.change(screen.getByLabelText('2頭目の接種証明書の写真'), { target: { files: [new File(['jpeg'], 'rabies.jpg', { type: 'image/jpeg' })] } })
  expect(await screen.findByText('狂犬病予防接種証明書')).toBeInTheDocument()
  expect(name).toHaveValue('架空 花子')
  expect(screen.getByRole('button', { name: '生年月日' })).toHaveTextContent('1986/07/14')
  expect(screen.getByLabelText(/電話番号 必須/)).toHaveValue('09012345678')
  fireEvent.change(screen.getByLabelText(/ふりがな 必須/), { target: { value: 'かくう はなこ' } })
  // 証明書の控えは愛犬の入力より前、お客さま情報の画面で済ませる。
  expect(screen.getByRole('radio', { name: '狂犬病予防接種証明書' })).toBeChecked()
  expect(screen.getByRole('button', { name: '証明書 1 の有効期限' })).toHaveTextContent('2027/01/10')
  const verified = screen.getByRole('checkbox', { name: '証明書を確認した' })
  expect(verified).not.toBeChecked()
  fireEvent.click(verified)
  await continueAfterLookup()
  expect(screen.getAllByLabelText(/愛犬のお名前 必須/).map(input => (input as HTMLInputElement).value)).toEqual(['', 'ラテ'])
  fireEvent.click(screen.getByRole('button', { name: '1頭に変更する' }))
  fireEvent.click(screen.getByRole('button', { name: 'ラテを残す' }))
  expect(screen.getByRole('button', { name: '愛犬の誕生日' })).toHaveTextContent('2021/03/16')
  fireEvent.change(screen.getByLabelText(/犬種 必須/), { target: { value: 'トイプードル' } })
  fireEvent.click(screen.getByRole('radio', { name: 'メス' }))
  await continueAfterLookup()
  expect(screen.queryByRole('button', { name: '証明書を追加する' })).not.toBeInTheDocument()
  RECEPTION_FORM.rules.forEach(rule => fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(rule.title) })))
  await waitFor(() => expect(screen.getByRole('button', { name: /次へ進む/ })).toBeEnabled())
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(staged).toMatchObject({
    owner: { name: '架空 花子', birthDate: '1986-07-14' },
    dogs: [{ name: 'ラテ', birthDate: '2021-03-16' }],
    newCredentials: [{ dogIndex: 0, kind: 'rabies', label: '狂犬病予防接種証明書', issuedOn: '2026-01-10', expiresOn: '2027-01-10', verified: true }],
  })
})


test('reads one certificate per dog without losing the first scan, filling the address and keeping the photo', async () => {
  const certificates = [
    { issuedOn: '2026-01-10', expiresOn: '2027-01-10', expiryAbsent: false, vaccineType: 'rabies', details: {
      ownerName: '架空 花子', ownerPhone: '090-1234-5678', dogName: 'モカ', dogBreed: '柴', dogSex: 'female',
      ownerAddress: { postalCode: '150-0041', state: '東京都', city: '渋谷区', address1: '神南1-2-3', address2: 'サンプル101' } } },
    { issuedOn: '2026-02-01', expiresOn: '2027-02-01', expiryAbsent: false, vaccineType: 'combination_vaccination', details: {
      ownerName: '架空 花子', dogName: 'ラテ', dogBreed: 'トイプードル', dogSex: 'male' } },
  ]
  const postal = vi.fn(() => json({ items: [postalResult()] }))
  mockApi([
    [/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true }] })],
    [/\/v1\/reception-credentials\/extract\?includeDetails=true$/, () => json(certificates.shift())],
    [/\/v1\/postal-code-addresses\?postalCode=/, postal],
    ...defaultRoutes(),
  ])
  await renderConnected()
  chooseCourse(2)
  fireEvent.click(screen.getByRole('button', { name: '接種証明書を先に読み取る' }))
  fireEvent.change(screen.getByLabelText('1頭目の接種証明書の写真'), { target: { files: [new File(['a'], 'moka.jpg', { type: 'image/jpeg' })] } })
  expect(await screen.findByText('柴')).toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('2頭目の接種証明書の写真'), { target: { files: [new File(['b'], 'latte.jpg', { type: 'image/jpeg' })] } })
  expect(await screen.findByText('トイプードル')).toBeInTheDocument()
  expect(screen.getByText('柴')).toBeInTheDocument()

  expect(screen.getByLabelText(/お名前 必須/)).toHaveValue('架空 花子')
  expect(screen.getByLabelText(/電話番号 必須/)).toHaveValue('09012345678')
  expect(screen.getByLabelText('郵便番号')).toHaveValue('150-0041')
  expect(screen.getByLabelText('都道府県')).toHaveValue('東京都')
  expect(screen.getByLabelText('市区町村')).toHaveValue('渋谷区')
  expect(screen.getByLabelText('番地')).toHaveValue('神南1-2-3')
  expect(screen.getByLabelText('建物名・部屋番号')).toHaveValue('サンプル101')
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(postal).not.toHaveBeenCalled()
  expect(screen.getByLabelText('番地')).toHaveValue('神南1-2-3')
  expect(screen.getByRole('button', { name: '証明書 1 の有効期限' })).toHaveTextContent('2027/01/10')
  expect(screen.getByRole('button', { name: '証明書 2 の有効期限' })).toHaveTextContent('2027/02/01')
  expect(screen.getByRole('img', { name: '証明書 1 の写真' })).toBeInTheDocument()
  expect(screen.getByRole('img', { name: '証明書 2 の写真' })).toBeInTheDocument()
  screen.getAllByRole('checkbox', { name: '証明書を確認した' }).forEach(box => fireEvent.click(box))

  fireEvent.change(screen.getByLabelText(/ふりがな 必須/), { target: { value: 'かくう はなこ' } })
  next()
  expect(screen.getAllByLabelText(/愛犬のお名前 必須/).map(input => (input as HTMLInputElement).value)).toEqual(['モカ', 'ラテ'])
  expect(screen.getAllByLabelText(/犬種 必須/).map(input => (input as HTMLInputElement).value)).toEqual(['柴', 'トイプードル'])
})

test('automatically restores a staged certificate when staff opens a saved code', async () => {
  let sent: { reception?: { newCredentials?: unknown[] } } | undefined
  const draft = { owner: PRE_RECEPTION.owner, dogs: PRE_RECEPTION.dogs, confirmedRules: PRE_RECEPTION.confirmedRules, newCredentials: [{ dogIndex: 0, kind: 'vaccination', label: 'ワクチン接種証明書', issuedOn: '2026-11-10', expiresOn: '2027-11-10', verified: false }] }
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true }] })])
  routes.unshift([/\/v1\/pre-receptions\/482913$/, () => json({ ...PRE_RECEPTION, reception: draft })])
  routes.unshift([/\/v1\/pre-receptions\/482913\/confirm$/, (_url, init) => { sent = JSON.parse(String(init?.body)); return json({ ...RECEPTION, status: 'accepted' }, 201) }])
  mockApi(routes)
  render(<Reception initialCode="482913" />)
  expect(await screen.findByRole('heading', { name: '事前受付内容を確認する' })).toBeInTheDocument()
  expect(await screen.findByLabelText('証明書 1 の有効期限')).toHaveValue('2027-11-10')
  expect(screen.getByLabelText('証明書 1 の接種日')).toHaveValue('2026-11-10')
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))
  await screen.findByText('RCP-0007')
  expect(sent?.reception?.newCredentials).toEqual(draft.newCredentials)
})

test('restores staged certificates after matching an existing customer', async () => {
  const draft = { owner: { name: CUSTOMER.name, nameKana: CUSTOMER.nameKana, phone: CUSTOMER.phone }, dogs: PRE_RECEPTION.dogs, confirmedRules: PRE_RECEPTION.confirmedRules, confirmedCustomerId: CUSTOMER.customerId, confirmedSubjectIds: [null], newCredentials: [{ dogIndex: 0, kind: 'vaccination', label: 'ワクチン接種証明書', issuedOn: '2026-11-10', expiresOn: '2027-11-10', verified: false }] }
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true }] })])
  routes.unshift([/\/v1\/pre-receptions\/482913$/, () => json({ ...PRE_RECEPTION, owner: draft.owner, reception: draft })])
  routes.unshift([/\/v1\/reception-membership\/customers\//, () => json({ activePlan: null, subjects: [], credentials: [] })])
  const fetch = mockApi(routes)
  render(<Reception staff initialCode="482913" />)
  await waitFor(() => expect(fetch).toHaveBeenCalledWith(expect.stringContaining(`/reception-membership/customers/${CUSTOMER.customerId}`), expect.anything()))
  expect(await screen.findByLabelText('証明書 1 の有効期限')).toHaveValue('2027-11-10')
})

test('retains the selected customer when confirming a staged day pass without a membership plan', async () => {
  let sent: { reception?: { confirmedCustomerId?: string } } | undefined
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/pre-receptions\/482913$/, () => json({
    ...PRE_RECEPTION,
    reception: { owner: PRE_RECEPTION.owner, dogs: PRE_RECEPTION.dogs, confirmedRules: PRE_RECEPTION.confirmedRules, confirmedCustomerId: 'cus_returning' },
  })])
  routes.unshift([/\/v1\/pre-receptions\/482913\/confirm$/, (_url, init) => {
    sent = JSON.parse(String(init?.body))
    return json({ ...RECEPTION, status: 'accepted' }, 201)
  }])
  mockApi(routes)
  render(<Reception initialCode="482913" />)
  await screen.findByRole('heading', { name: '事前受付内容を確認する' })
  const confirm = screen.getByRole('button', { name: /この内容で受付する/ })
  await waitFor(() => expect(confirm).toBeEnabled())
  fireEvent.click(confirm)
  await screen.findByRole('heading', { name: '受付票' })
  expect(sent?.reception?.confirmedCustomerId).toBe('cus_returning')
  expect(sent?.reception).not.toHaveProperty('confirmedSubjectIds')
})

test('hands off a public returning code to staff from the self check-in screen', async () => {
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/pre-receptions\/482913$/, () => json({ ...PRE_RECEPTION, returningVisit: true })])
  const fetch = mockApi(routes)
  render(<Reception initialCode="482913" />)
  expect(await screen.findByText(/スタッフにお伝えください/)).toBeInTheDocument()
  expect(screen.queryByRole('search')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: /この内容で受付する/ })).not.toBeInTheDocument()
  expect(fetch).not.toHaveBeenCalledWith(expect.stringContaining('/customer-names'), expect.anything())
})

test('keeps the second dog and its certificate when choosing the one-dog pass after going back', async () => {
  let staged: { dogs: { name: string }[]; newCredentials: { dogIndex: number; expiresOn: string }[] } | undefined
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [
    ...RECEPTION_FORM.receptionFields, { fieldKey: 'credential', label: '接種証明書', enabled: true, required: true },
  ] })])
  routes.unshift([/\/v1\/pre-receptions$/, (_url, init) => {
    if (init?.method === 'POST') staged = JSON.parse(String(init.body))
    return json({ code: '123456' }, 201)
  }])
  mockApi(routes)
  await renderConnected()
  chooseCourse(2)
  fillOwner()
  await addCredential()
  fireEvent.click(screen.getByRole('radio', { name: '2頭目' }))
  fireEvent.click(screen.getByRole('button', { name: '手入力する' }))
  fireEvent.change(screen.getByLabelText('証明書 1 の有効期限'), { target: { value: '2027-11-10' } })
  await continueAfterLookup()
  fillDog(0)
  fillDog(1)
  fireEvent.change(screen.getAllByLabelText(/愛犬のお名前 必須/)[1], { target: { value: 'ラテ' } })
  await continueAfterLookup()
  for (let step = 0; step < 3; step += 1) fireEvent.click(screen.getByRole('button', { name: '戻る' }))
  fireEvent.click(screen.getByLabelText(/愛犬 1頭/))
  fireEvent.click(screen.getByRole('button', { name: 'ラテを残す' }))
  next()
  expect(screen.getByLabelText(/お名前 必須/)).toHaveValue('山田 花子')
  expect(screen.getByLabelText('証明書 1 の有効期限')).toHaveValue('2027-11-10')
  next()
  expect(screen.getByLabelText(/愛犬のお名前 必須/)).toHaveValue('ラテ')
  next()
  screen.getAllByRole('checkbox').filter(box => box.closest('.rules-list')).forEach(box => fireEvent.click(box))
  await waitFor(() => expect(screen.getByRole('button', { name: /次へ進む/ })).toBeEnabled())
  next()
  fireEvent.click(await screen.findByRole('button', { name: /この内容で受付する/ }))
  await screen.findByRole('heading', { name: '受付票' })
  expect(staged?.dogs).toHaveLength(1)
  expect(staged?.dogs[0].name).toBe('ラテ')
  expect(staged?.newCredentials).toMatchObject([{ dogIndex: 0, expiresOn: '2027-11-10' }])
})

test('switches the tablet reception and validation messages to English', async () => {
  mockApi(defaultRoutes())
  await renderConnected()
  fireEvent.click(screen.getByRole('button', { name: 'English' }))
  expect(screen.getByRole('heading', { name: 'Dog park check-in' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('radio', { name: /1 dog/ }))
  fireEvent.click(screen.getByRole('button', { name: /Continue/ }))
  expect(screen.getByLabelText('Name Required')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /Continue/ }))
  expect(screen.getByRole('alert')).toHaveTextContent('Enter your name.')
})


test('does not restore acceptance when the consent terms changed after staging', async () => {
  const consent = { consentKey: 'terms', termsVersion: 'v2', label: '新しい利用規約', body: '新しい内容', required: true, active: true }
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, fieldConsentItems: [consent] })])
  routes.unshift([/\/v1\/pre-receptions\/482913$/, () => json({ ...PRE_RECEPTION, reception: { owner: PRE_RECEPTION.owner, dogs: PRE_RECEPTION.dogs, confirmedRules: PRE_RECEPTION.confirmedRules, fieldConsents: [{ ...consent, termsVersion: 'v1', accepted: true }] } })])
  mockApi(routes)
  render(<Reception initialCode="482913" />)
  expect(await screen.findByRole('checkbox', { name: /新しい利用規約/ })).not.toBeChecked()
  expect(screen.getByRole('button', { name: /この内容で受付する/ })).toBeDisabled()
})

// 受付コードの確認が終わるまで、証明書の欄は無効のまま先に表示される。
// 無効のうちに押すと何も起きないので、押せるようになるのを待つ。
async function addCredential() {
  const button = await screen.findByRole('button', { name: '証明書を追加する' })
  await waitFor(() => expect(button).toBeEnabled())
  fireEvent.click(button)
}

test('shows everything entered on the last step and lets the guest go back to fix it', async () => {
  mockApi(defaultRoutes())
  await renderConnected()
  chooseCourse(1)
  fillOwner()
  next()
  fillDog()
  next()
  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))
  next()

  expect(await screen.findByRole('heading', { name: '入力内容の確認' })).toBeInTheDocument()
  expect(screen.getByText('山田 花子')).toBeInTheDocument()
  expect(screen.getByText('09012345678')).toBeInTheDocument()
  expect(screen.getByText('モカ')).toBeInTheDocument()
  expect(screen.getByText('トイプードル / 5歳 / メス')).toBeInTheDocument()
  expect(screen.getByText('4 / 4 項目 確認済み')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: 'お客さまを変更' }))
  expect(screen.getByLabelText(/お名前 必須/)).toHaveValue('山田 花子')
})

test('treats the store checklist the guest agreed to on their phone as already agreed', async () => {
  const consent = { consentKey: 'toys', termsVersion: '1', label: 'おもちゃはほかのワンちゃんに配慮して使います。', body: null, required: true, active: true }
  let body: { fieldConsents?: { consentKey: string; accepted: boolean }[] } | undefined
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, rules: [], fieldConsentItems: [consent] })])
  routes.unshift([/\/v1\/pre-receptions\/482913$/, () => json({ ...PRE_RECEPTION, confirmedRules: [], fieldConsents: [{ consentKey: 'toys', termsVersion: '1', label: consent.label, body: null, accepted: true }] })])
  routes.unshift([/\/v1\/pre-receptions\/482913\/confirm$/, (_url, init) => { body = JSON.parse(String(init?.body)); return json({ ...RECEPTION, status: 'accepted' }, 201) }])
  mockApi(routes)
  render(<Reception initialCode="482913" />)

  const checkbox = await screen.findByRole('checkbox', { name: /おもちゃ/ })
  expect(checkbox).toBeChecked()
  expect(checkbox).toBeDisabled()
  expect(screen.getByText('お客さま同意済み')).toBeInTheDocument()
  expect(screen.getByText('すべての項目に、お客さまが事前受付で同意済みです。')).toBeInTheDocument()
  const confirmButton = screen.getByRole('button', { name: /この内容で受付する/ })
  await waitFor(() => expect(confirmButton).toBeEnabled())
  fireEvent.click(confirmButton)
  await screen.findByText('RCP-0007')
  expect(body?.fieldConsents).toMatchObject([{ consentKey: 'toys', accepted: true }])
})

test('keeps the street number the guest typed when the pre-reception is opened', async () => {
  let lookups = 0
  const routes = defaultRoutes()
  routes.unshift([/\/v1\/postal-code-addresses\?postalCode=/, () => { lookups++; return json({ items: [postalResult()] }) }])
  routes.unshift([/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields.filter(field => field.fieldKey !== 'customer_address'), { fieldKey: 'customer_address', label: '住所', enabled: true, required: false }] })])
  routes.unshift([/\/v1\/pre-receptions\/482913$/, () => json({ ...PRE_RECEPTION, owner: { ...PRE_RECEPTION.owner, address: { country: 'JP', postalCode: '1000001', state: '東京都', city: '千代田区', address1: '千代田1-1' } } })])
  mockApi(routes)
  render(<Reception initialCode="482913" />)

  await screen.findByText(/千代田1-1/)
  await new Promise(resolve => setTimeout(resolve, 600))
  expect(lookups).toBe(0)
  expect(screen.getByText(/千代田1-1/)).toBeInTheDocument()
})

test('checks registration before review, allows correction and sends no draft while checking', async () => {
  const stage = vi.fn(() => json({ code: '123456' }))
  const check = vi.fn().mockImplementationOnce(() => json({ message: '会員プランを選択してください。' }, 400))
    .mockImplementationOnce(() => json({ valid: true }))
  mockApi([[/\/v1\/receptions\/validate$/, check], [/\/v1\/pre-receptions$/, stage], ...defaultRoutes()])
  await renderConnected()
  chooseCourse(1); fillOwner(); next(); fillDog(); next()
  screen.getAllByRole('checkbox').forEach(box => fireEvent.click(box))
  next()
  expect(await screen.findByRole('alert')).toHaveTextContent('会員プランを選択してください')
  expect(screen.queryByRole('heading', { name: '入力内容の確認' })).not.toBeInTheDocument()
  expect(stage).not.toHaveBeenCalled()
  next()
  expect(await screen.findByRole('heading', { name: '入力内容の確認' })).toBeInTheDocument()
  expect(check).toHaveBeenCalledTimes(2)
  expect(stage).not.toHaveBeenCalled()
})

test('shows missing certificates and invalid birthdays on the step where they are entered', async () => {
  mockApi([[/\/v1\/reception-form$/, () => json({ ...RECEPTION_FORM, receptionFields: [...RECEPTION_FORM.receptionFields,
    { fieldKey: 'credential', enabled: true, required: true, label: '接種証明書' },
    { fieldKey: 'customer_birth_date', enabled: true, required: false, label: '生年月日' },
    { fieldKey: 'subject_birth_date', enabled: true, required: true, label: '誕生日' },
  ] })], ...defaultRoutes()])
  await renderConnected()
  chooseCourse(1); fillOwner()
  const birthday = screen.getByRole('textbox', { name: '生年月日' })
  fireEvent.change(birthday, { target: { value: '１９９０１０１２' } })
  expect(birthday).toHaveValue('1990/10/12')
  await continueAfterLookup()
  expect(screen.getByRole('alert')).toHaveTextContent('接種証明書（未確認）')
  await addCredential()
  fireEvent.click(screen.getByRole('button', { name: '手入力する' }))
  fireEvent.change(screen.getByLabelText('証明書 1 の有効期限'), { target: { value: '2028-09-17' } })
  next()
  fireEvent.change(screen.getByLabelText(/愛犬のお名前 必須/), {target: {value:'モカ'}})
  fireEvent.change(screen.getByLabelText(/犬種 必須/), {target: {value:'柴犬'}})
  fireEvent.click(screen.getByRole('radio', {name:'メス'}))
  const birth = screen.getByRole('textbox', { name: /誕生日/ })
  fireEvent.change(birth, { target: { value: '20240229' } })
  expect(birth).toHaveValue('2024/02/29')
  expect((screen.getByLabelText(/年齢 必須/) as HTMLInputElement).value).not.toBe('')
  fireEvent.change(screen.getByLabelText(/年齢 必須/), {target:{value:'17'}})
  fireEvent.change(birth, { target: { value: '20230229' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('誕生日')
  fireEvent.click(screen.getByRole('button', {name:'誕生日'}))
  fireEvent.click(screen.getByRole('button', {name:'2023年3月1日'}))
  expect(birth).toHaveValue('2023/03/01')
  expect(screen.getByLabelText(/年齢 必須/)).toHaveValue(17)
  next()
  expect(screen.getByRole('heading', {name:'ご利用前の確認'})).toBeInTheDocument()
})

test('acknowledges only the current gaps, checks consent and stages the exact reviewed answers once', async () => {
  const check = vi.fn((_url: string, _init?: RequestInit) => json({ valid: true }))
  const stage = vi.fn((_url: string, _init?: RequestInit) => json({ code: '123456' }, 201))
  mockApi([[/\/v1\/pre-receptions$/, stage], [/\/v1\/receptions\/validate$/, check], ...defaultRoutes()])
  await renderConnected()
  chooseCourse(1)
  fillOwner()
  fireEvent.change(screen.getByLabelText(/ふりがな 必須/), { target: { value: '' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('ふりがな')
  const proceed = () => fireEvent.click(screen.getByRole('button', { name: /このまま進む/ }))
  fireEvent.change(screen.getByLabelText('メール'), {target:{value:'test@example.org'}})
  expect(screen.queryByRole('button', { name: /このまま進む/ })).not.toBeInTheDocument()
  next()
  proceed()
  fireEvent.change(screen.getByLabelText(/愛犬のお名前 必須/), { target: {value:'モカ'} })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('犬種、年齢、性別')
  proceed()
  expect(screen.getByRole('button', { name: /次へ進む/ })).toBeDisabled()
  expect(stage).not.toHaveBeenCalled()
  screen.getAllByRole('checkbox').forEach(box => fireEvent.click(box))
  next()
  const submit = await screen.findByRole('button', { name: /この内容で受付する/ })
  expect(screen.getByText(/未入力のまま受付する項目/)).toHaveTextContent('ふりがな、犬種、年齢、性別')
  fireEvent.click(submit)
  await screen.findByText('RCP-0007')
  expect(check).toHaveBeenCalledTimes(1)
  expect(stage).toHaveBeenCalledTimes(1)
  expect(stage.mock.calls[0][1]?.body).toEqual(check.mock.calls[0][1]?.body)
  expect(JSON.parse(String(stage.mock.calls[0][1]?.body))).toMatchObject({
    acknowledgedMissingFields: ['customer_name_kana','customer_subject.breed','customer_subject.age','subject_sex'],
    dogs: [{ name:'モカ', ageYears:null, breed:'', sex:'' }],
  })
})
