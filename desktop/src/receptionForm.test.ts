import { expect, test } from 'vitest'
import { emptyDog, validateDog, validateOwner, toDogInput, type DogForm } from './receptionForm'
import type { Limits, ReceptionOwnerInput } from './api'

const limits: Limits = { dogAgeYears: { min: 0, max: 30 }, phoneDigits: { min: 10, max: 11 } }

const owner = (overrides: Partial<ReceptionOwnerInput> = {}): ReceptionOwnerInput => ({
  name: '山田 花子',
  nameKana: 'やまだ はなこ',
  phone: '090-1234-5678',
  email: '',
  address: '',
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
