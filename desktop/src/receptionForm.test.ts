import { expect, test } from 'vitest'
import { mergeCertificateAddress, registrationGaps, emptyDog, receptionFormFor, validateDog, validateOwner, toDogInput, toOwnerInput, type DogForm } from './receptionForm'
import type { Limits, ReceptionForm, ReceptionOwnerInput } from './api'

const limits: Limits = { dogAgeYears: { min: 0, max: 30 }, phoneDigits: { min: 10, max: 11 } }

const owner = (overrides: Partial<ReceptionOwnerInput> = {}): ReceptionOwnerInput => ({
  name: '山田 花子',
  nameKana: 'やまだ はなこ',
  phone: '090-1234-5678',
  email: '',
  ...overrides,
})

const dog = (overrides: Partial<DogForm> = {}): DogForm => ({
  ...emptyDog(),
  name: 'モカ',
  breed: 'トイプードル',
  ageYears: '5',
  sex: 'female',
  ...overrides,
})

test('accepts a complete owner', () => {
  expect(validateOwner(owner(), limits)).toBeNull()
})

test('reports each missing owner field in Japanese', () => {
  expect(validateOwner(owner({ name: '  ' }), limits)).toBe('お名前を入力してください。')
  expect(validateOwner(owner({ nameKana: '' }), limits)).toBe('ふりがなを入力してください。')
  expect(validateOwner(owner({ phone: ' ' }), limits)).toBe('電話番号を入力してください。')
})

test('checks the phone number length against the limits from the API', () => {
  expect(validateOwner(owner({ phone: '0120' }), limits)).toContain('10桁または11桁')
  expect(validateOwner(owner({ phone: '03-1234-5678' }), limits)).toBeNull()
})

test('checks the optional email only when it is filled in', () => {
  expect(validateOwner(owner({ email: '' }), limits)).toBeNull()
  expect(validateOwner(owner({ email: 'not-an-email' }), limits)).toBe(
    'メールアドレスの形式をご確認ください。',
  )
})

test('identifies both dogs for one missing field without duplicating the API key', () => {
  const dogs = [dog({ ageYears: '' }), dog({ ageYears: '', name: 'ポチ' })]
  const { subjects } = registrationGaps({} as ReceptionForm, owner(), dogs, 'ja')
  expect([...subjects]).toEqual([['customer_subject.age', '1頭目の年齢、2頭目の年齢']])
})

test('accepts a complete dog', () => {
  expect(validateDog(0, dog(), limits)).toBeNull()
})

test('requires the age to be entered rather than defaulting to zero', () => {
  expect(validateDog(1, dog({ ageYears: '' }), limits)).toBe(
    '2頭目の年齢は0〜30歳の範囲で入力してください。',
  )
  expect(validateDog(0, dog({ ageYears: '0' }), limits)).toBeNull()
})

test('rejects an age outside the range accepted by the API', () => {
  expect(validateDog(0, dog({ ageYears: '300' }), limits)).toContain('0〜30歳')
  expect(validateDog(0, dog({ ageYears: '-1' }), limits)).toContain('0〜30歳')
  expect(validateDog(0, dog({ ageYears: '3.5' }), limits)).toContain('0〜30歳')
})

test('requires the sex to be chosen', () => {
  expect(validateDog(0, dog({ sex: '' }), limits)).toBe('1頭目の性別を選択してください。')
})

test('trims values before sending them to the API', () => {
  expect(toDogInput(dog({ name: ' モカ ', breed: ' 柴犬 ', ageYears: '4' }))).toEqual({
    name: 'モカ',
    breed: '柴犬',
    ageYears: 4,
    sex: 'female',
  })
})

const address = { postalCode: '100-0001', state: '東京都', city: '千代田区', address1: '千代田1-1', address2: '' }
test('omits an entirely blank address to preserve an existing customer address', () => {
  expect(toOwnerInput(owner({ address: { postalCode: '', state: '', city: '', address1: '', address2: '' } })).address).toBeUndefined()
})
test('checks structured address completeness and postal code formatting', () => {
  expect(validateOwner(owner({ address }), limits)).toBeNull()
  for (const postalCode of ['123', '12345678', '123--4567', 'abc1234567']) {
    expect(validateOwner(owner({ address: { ...address, postalCode } }), limits)).toContain('郵便番号')
  }
  expect(validateOwner(owner({ address: { ...address, city: ' ' } }), limits)).toContain('市区町村')
  expect(validateOwner(owner({ address: { ...address, address1: '' } }), limits)).toContain('番地')
})

test('a Field custom field that repeats the built-in breed or age is filled from the built-in box', () => {
  const definition = (fieldKey: string, fieldType: string, label: string) =>
    ({ fieldKey, entityType: 'customer_subject', fieldType, label, required: true, active: true, sortOrder: 0 })
  const form = {
    customFieldDefinitions: [definition('breed', 'text', '犬種'), definition('age', 'number', '年齢'), definition('size', 'text', '体格')],
  } as unknown as ReceptionForm

  // 犬種・年齢は固定欄で聞くので、追加項目として空でも不足にしない。
  expect(validateDog(0, dog(), limits, form)).toBe('体格を入力してください。')
  expect(toDogInput(dog({ customFields: { size: '小型' } }), form).customFields).toEqual({ size: '小型', breed: 'トイプードル', age: 5 })
})

test('applies the guest-only requirements to guests but not to staff entry', () => {
  const form = {
    receptionFields: [
      { fieldKey: 'customer_name_kana', label: 'ふりがな', enabled: true, required: false, requiredForSelfEntry: false },
      { fieldKey: 'customer_phone', label: '電話番号', enabled: true, required: false, requiredForSelfEntry: false },
      { fieldKey: 'customer_birth_date', label: '生年月日', enabled: true, required: false, requiredForSelfEntry: true },
      { fieldKey: 'customer_email', label: 'メール', enabled: true, required: true, requiredForSelfEntry: false },
    ],
    customFieldDefinitions: [],
  } as unknown as ReceptionForm
  const filled = owner({ phone: '', email: 'hanako@example.com' })

  expect(validateOwner(filled, limits, receptionFormFor(form, true))).toBeNull()
  expect(validateOwner(filled, limits, receptionFormFor(form, false))).toBe('生年月日を入力してください。')
  expect(validateOwner({ ...filled, birthDate: '1990-01-01' }, limits, receptionFormFor(form, false))).toBeNull()
  // スタッフ用の必須は、スタッフの入力でもそのまま当てる。
  expect(validateOwner({ ...filled, email: '' }, limits, receptionFormFor(form, true))).toBe('メールを入力してください。')
})

test('merges only compatible Japanese address fields from the certificate', () => {
  const scanned = { postalCode: '150-0041', state: '東京都', city: '渋谷区', address1: '神南1-2-3' }
  const partial = { country: 'JP', postalCode: '1500041', state: '', city: '', address1: '', address2: 'マンション101' }
  expect(mergeCertificateAddress(partial, scanned)).toEqual({
    ...scanned, postalCode: partial.postalCode, country: 'JP', address2: partial.address2,
  })
  expect(mergeCertificateAddress({ ...partial, country: 'US' }, scanned)).toBeUndefined()
  expect(mergeCertificateAddress({ ...partial, city: '千代田区' }, scanned)).toBeUndefined()
  expect(mergeCertificateAddress({ ...partial, postalCode: '1000001' }, scanned)).toBeUndefined()
})
