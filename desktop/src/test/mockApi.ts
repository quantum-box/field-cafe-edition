import { vi } from 'vitest'
import type {
  CustomerDetail,
  CustomerRecord,
  DashboardResponse,
  PreReceptionSummary,
  ReceptionForm,
  ReceptionRecord,
} from '../api'

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>

/** URL ごとに応答を差し替える fetch のモック。 */
export function mockApi(routes: [RegExp, Handler][]) {
  return vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      const route = routes.find(([pattern]) => pattern.test(url))
      if (!route) return json({ message: `未定義のリクエスト: ${url}` }, 404)
      return route[1](url, init)
    })
}

export const HEALTH = { status: 'ok', service: 'field-cafe-api', database: 'ok' }

export const RECEPTION_FORM: ReceptionForm = {
  receptionFields: [
    { fieldKey: 'customer_name_kana', label: 'ふりがな', enabled: true, required: true },
    { fieldKey: 'customer_phone', label: '電話番号', enabled: true, required: true },
    { fieldKey: 'customer_email', label: 'メール', enabled: true, required: false },
    { fieldKey: 'customer_address', label: '住所', enabled: true, required: false },
    { fieldKey: 'subject_name', label: '愛犬のお名前', enabled: true, required: true },
    { fieldKey: 'subject_sex', label: '性別', enabled: true, required: true },
  ],
  customFieldDefinitions: [],
  courses: [
    { dogCount: 1, amount: 1_600, title: '愛犬 1頭', note: 'ドッグラン1日利用 + 飲食割引券650円', period: 'day', mealVoucherAmount: 650 },
    { dogCount: 2, amount: 2_600, title: '愛犬 2頭', note: 'ドッグラン1日利用 + 飲食割引券650円', period: 'day', mealVoucherAmount: 650 },
  ],
  rules: [
    { id: 'vaccination', title: '混合ワクチンを確認しました', detail: '接種証明書が有効期間内であること' },
    { id: 'health', title: '本日の体調に問題はありません', detail: '皮膚病・伝染性疾患などの異常がないこと' },
    { id: 'supervision', title: '愛犬から目を離しません', detail: 'トラブル時は当事者同士で対応すること' },
    { id: 'manners', title: '施設内のマナーに同意します', detail: '無駄吠え防止・持ち込みルールを守ること' },
  ],
  limits: { dogAgeYears: { min: 0, max: 30 }, phoneDigits: { min: 10, max: 11 } },
}

export const DASHBOARD: DashboardResponse = {
  businessDate: '2026-08-25',
  today: {
    receptionCount: 3,
    dogCount: 4,
    totalAmount: 6_800,
    guestCount: 2,
    firstVisitCount: 1,
    pendingPreReceptionCount: 1,
  },
}

/** スマートフォンで入力され、まだ店頭でコードを入力していない事前受付。 */
export const PRE_RECEPTION: PreReceptionSummary = {
  code: '482913',
  status: 'pending',
  createdAt: '2026-08-25T08:50:00',
  expiresAt: '2026-08-27T08:50:00',
  owner: { name: '佐藤 太郎', nameKana: 'さとう たろう', phone: '080-9876-5432', email: null },
  dogs: [{ name: 'レオ', breed: '柴犬', ageYears: 4, sex: 'male' }],
  dogCount: 1,
  totalAmount: 1_600,
  confirmedRules: ['vaccination', 'health', 'supervision', 'manners'],
}

export const CUSTOMER: CustomerRecord = {
  customerId: 'cus_7',
  name: '山田 花子',
  nameKana: 'ヤマダ ハナコ',
  phone: '090-1234-5678',
  email: 'hanako@example.com',
  visitCount: 3,
  lastVisitedAt: '2026-08-25T09:30:00',
  totalAmount: 6_800,
  dogs: [{ dogId: 11, name: 'モカ', breed: 'トイプードル', ageYears: 5, sex: 'female' }],
}

export const RECEPTION: ReceptionRecord = {
  receptionId: 42,
  receptionNumber: 'RCP-0007',
  businessDate: '2026-08-25',
  receivedAt: '2026-08-25T09:30:00',
  dogCount: 1,
  totalAmount: 1_600,
  confirmedRules: ['vaccination', 'health', 'supervision', 'manners'],
  customer: {
    customerId: CUSTOMER.customerId,
    name: CUSTOMER.name,
    nameKana: CUSTOMER.nameKana ?? '',
    phone: CUSTOMER.phone ?? '',
  },
  dogs: CUSTOMER.dogs,
}

export const CUSTOMER_DETAIL: CustomerDetail = { ...CUSTOMER, receptions: [RECEPTION] }

/** 参照系がすべて成功する既定のルート。 */
export const defaultRoutes = (): [RegExp, Handler][] => [
  [/\/healthz$/, () => json(HEALTH)],
  [/\/v1\/reception-form$/, () => json(RECEPTION_FORM)],
  [/\/v1\/dashboard$/, () => json(DASHBOARD)],
  [/\/v1\/customers\/[^?]+$/, () => json(CUSTOMER_DETAIL)],
  [/\/v1\/customers(\?|$)/, () => json({ customers: [CUSTOMER] })],
  [/\/v1\/receptions\/validate$/, () => json({ valid: true })],
  [/\/v1\/receptions\/customer-names$/, () => json([])],
  [/\/v1\/receptions\/customer-lookup$/, () => json([])],
  [/\/v1\/receptions\/field-direct\?/, () => json({ receptions: [] })],
  [/\/v1\/receptions(\?|$)/, () => json({ receptions: [RECEPTION] })],
  [/\/v1\/pre-receptions\/482913\/confirm$/, () => json({ ...RECEPTION, status: 'accepted' }, 201)],
  [/\/v1\/pre-receptions\/123456\/confirm$/, () => json({ ...RECEPTION, status: 'accepted' }, 201)],
  [/\/v1\/pre-receptions\/482913$/, () => json(PRE_RECEPTION)],
  [/\/v1\/pre-receptions\/[^/]+$/, () => json({ message: 'この受付コードは見つかりません。番号をもう一度ご確認ください。' }, 404)],
  [/\/v1\/pre-receptions(\?|$)/, (_url, init) => init?.method === 'POST' ? json({ code: '123456' }, 201) : json({ preReceptions: [PRE_RECEPTION] })],
  // モバイルオーダー側は空のメニューで足りる。
  [/\/v1\/menu\/items/, () => json({ items: [] })],
  [/\/v1\/menu/, () => json({ categories: [], items: [] })],
  [/\/v1\/orders/, () => json({ orders: [] })],
]
