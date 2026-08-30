import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import Reception from './Reception'
import { selectStore } from './auth/session'
import { RECEPTION, defaultRoutes, json, mockApi } from './test/mockApi'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  selectStore(null)
})

async function renderConnected() {
  render(<Reception />)
  await screen.findByText('受付できます')
  await screen.findByRole('heading', { name: '利用コースを選ぶ' })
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
  fireEvent.change(screen.getAllByLabelText(/性別 必須/)[index], { target: { value: 'female' } })
}

test('renders the courses and prices published by the API', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  expect(screen.getByText('1,600円')).toBeInTheDocument()
  expect(screen.getByText('2,600円')).toBeInTheDocument()
  expect(screen.getAllByText('ドッグラン1日利用 + ご飲食利用券')).toHaveLength(2)
})

test('will not advance until a course is chosen', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  next()
  expect(screen.getByRole('alert')).toHaveTextContent('愛犬の頭数を選んでください')
})

test('names the owner field that is still missing', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  chooseCourse(1)
  fireEvent.change(screen.getByLabelText(/お名前 必須/), { target: { value: '山田 花子' } })
  next()

  expect(screen.getByRole('alert')).toHaveTextContent('ふりがなを入力してください。')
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

/** 住所は TACHYON Field が読み戻せないので、そもそも聞かない。 */
test('does not ask for an address it could never show back', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  chooseCourse(1)
  expect(screen.queryByLabelText(/住所/)).not.toBeInTheDocument()
})

test('keeps the age and sex required rather than accepting the defaults', async () => {
  mockApi(defaultRoutes())
  await renderConnected()

  chooseCourse(1)
  fillOwner()
  next()

  fireEvent.change(screen.getByLabelText(/愛犬のお名前 必須/), { target: { value: 'モカ' } })
  fireEvent.change(screen.getByLabelText(/犬種 必須/), { target: { value: 'トイプードル' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('1頭目の年齢は0〜30歳の範囲で入力してください。')

  fireEvent.change(screen.getByLabelText(/年齢 必須/), { target: { value: '300' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('1頭目の年齢は0〜30歳の範囲で入力してください。')

  fireEvent.change(screen.getByLabelText(/年齢 必須/), { target: { value: '5' } })
  next()
  expect(screen.getByRole('alert')).toHaveTextContent('1頭目の性別を選択してください。')
})

test('sends every entered field and shows the number issued by the API', async () => {
  let sent: unknown
  const routes = defaultRoutes()
  routes.unshift([
    /\/v1\/receptions$/,
    (_url, init) => {
      if (init?.method !== 'POST') return json({ receptions: [] })
      sent = JSON.parse(String(init.body))
      return json({ ...RECEPTION, status: 'accepted' }, 201)
    },
  ])
  mockApi(routes)
  await renderConnected()

  chooseCourse(1)
  fillOwner()
  fireEvent.change(screen.getByLabelText(/メール 任意/), { target: { value: 'hanako@example.com' } })
  next()
  fillDog()
  next()
  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))

  expect(await screen.findByText('RCP-0007')).toBeInTheDocument()
  await waitFor(() =>
    expect(sent).toEqual({
      owner: {
        name: '山田 花子',
        nameKana: 'やまだ はなこ',
        phone: '090-1234-5678',
        email: 'hanako@example.com',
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
    /\/v1\/receptions$/,
    (_url, init) =>
      init?.method === 'POST'
        ? json(
            { error: 'invalid_reception', message: 'ご利用前の確認事項をすべてご確認ください。' },
            400,
          )
        : json({ receptions: [] }),
  ])
  mockApi(routes)
  await renderConnected()

  chooseCourse(1)
  fillOwner()
  next()
  fillDog()
  next()
  screen.getAllByRole('checkbox').forEach((checkbox) => fireEvent.click(checkbox))
  fireEvent.click(screen.getByRole('button', { name: /この内容で受付する/ }))

  expect(await screen.findByText('ご利用前の確認事項をすべてご確認ください。')).toBeInTheDocument()
  expect(screen.getByText('山田 花子', { selector: '.receipt-entry strong' })).toBeInTheDocument()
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

  expect(await screen.findByText('ただいま受付できません')).toBeInTheDocument()
})

/// 受付票はお客さまの手元に残る紙なので、他店舗の屋号が載ってはいけない。
test('prints the store the terminal is signed in as on the receipt', async () => {
  mockApi(defaultRoutes())
  selectStore({ id: 'tn_01store', name: 'Smoke Test 0822' })
  await renderConnected()

  expect(
    screen.getByText('Smoke Test 0822', { selector: '.receipt-footer span' }),
  ).toBeInTheDocument()
})
