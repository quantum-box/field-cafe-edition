import type { ReceptionForm, ReturningCustomer } from './api'

export const demoStore = { id: 'tn_reception_story', name: 'サンプルカフェ' }
export const demoMember = {
  customerId: 'cus_reception_story',
  owner: { name: '山田 花子', nameKana: 'ヤマダ ハナコ', phone: '090-1234-5678', email: 'hanako@example.com' },
  dogs: [{ dogId: 1, name: 'モカ', breed: 'トイプードル', ageYears: 5, sex: 'female' }],
  lastVisitedAt: '2026-11-22T11:30:00',
} satisfies ReturningCustomer
export const demoMemberNumber = 'DR-0042'
export const demoForm = {
  receptionFields: [
    { fieldKey: 'customer_name_kana', label: 'ふりがな', enabled: true, required: true },
    { fieldKey: 'customer_phone', label: '電話番号', enabled: true, required: true },
    { fieldKey: 'customer_email', label: 'メール', enabled: true, required: false },
    { fieldKey: 'subject_name', label: '愛犬のお名前', enabled: true, required: true },
    { fieldKey: 'subject_sex', label: '性別', enabled: true, required: true },
  ],
  customFieldDefinitions: [],
  courses: [
    { dogCount: 1, title: '愛犬 1頭', amount: 1600, note: 'ドッグラン1日利用 + 飲食割引券650円', period: 'day', mealVoucherAmount: 650 },
    { dogCount: 2, title: '愛犬 2頭', amount: 2600, note: 'ドッグラン1日利用 + 飲食割引券650円', period: 'day', mealVoucherAmount: 650 },
  ],
  rules: [
    { id: 'vaccination', title: 'ワクチン接種証明書を持参します', detail: '店頭でスタッフにご提示ください。' },
    { id: 'supervision', title: '愛犬から目を離しません', detail: '場内では愛犬の近くで見守ってください。' },
  ],
  limits: { phoneDigits: { min: 10, max: 11 }, dogAgeYears: { min: 0, max: 30 } },
} satisfies ReceptionForm
