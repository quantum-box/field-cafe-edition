/**
 * セルフ受付の入力状態と検証。
 *
 * 検証条件と文言は API 側の `validate` と対になっている。上下限は
 * `GET /v1/reception-form` の `limits` から受け取り、画面側では持たない。
 */

import type { DogSex, Limits, ReceptionDogInput, ReceptionOwnerInput } from './api'

export interface DogForm {
  name: string
  breed: string
  /** 未入力と 0歳 を区別するため、入力欄の値をそのまま保持する。 */
  ageYears: string
  sex: DogSex | ''
}

export const EMPTY_OWNER: ReceptionOwnerInput = {
  name: '',
  nameKana: '',
  phone: '',
  email: '',
}

export const emptyDog = (): DogForm => ({ name: '', breed: '', ageYears: '', sex: '' })

const digitsOf = (value: string) => value.replace(/\D/g, '')

const isEmailLike = (value: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value)

/** 最初に見つかった不足を返す。問題がなければ `null`。 */
export function validateOwner(owner: ReceptionOwnerInput, limits: Limits): string | null {
  if (!owner.name.trim()) return 'お名前を入力してください。'
  if (!owner.nameKana.trim()) return 'ふりがなを入力してください。'
  if (!owner.phone.trim()) return '電話番号を入力してください。'

  const digits = digitsOf(owner.phone).length
  if (digits < limits.phoneDigits.min || digits > limits.phoneDigits.max) {
    return `電話番号は市外局番からの${limits.phoneDigits.min}桁または${limits.phoneDigits.max}桁を、数字とハイフンで入力してください。`
  }

  const email = owner.email?.trim()
  if (email && !isEmailLike(email)) return 'メールアドレスの形式をご確認ください。'

  const address = owner.address
  if (address && Object.values(address).some((value) => value?.trim())) {
    if (!/^([0-9]{7}|[0-9]{3}-[0-9]{4})$/.test(address.postalCode.trim())) return '郵便番号は7桁の数字で入力してください。'
    if (!address.state.trim()) return '都道府県を入力してください。'
    if (!address.city.trim()) return '市区町村を入力してください。'
    if (!address.address1.trim()) return '番地を入力してください。'
  }
  return null
}

export function validateDog(index: number, dog: DogForm, limits: Limits): string | null {
  const position = index + 1
  if (!dog.name.trim()) return `${position}頭目の愛犬のお名前を入力してください。`
  if (!dog.breed.trim()) return `${position}頭目の犬種を入力してください。`

  const age = Number(dog.ageYears)
  const ageIsValid =
    dog.ageYears.trim() !== '' &&
    Number.isInteger(age) &&
    age >= limits.dogAgeYears.min &&
    age <= limits.dogAgeYears.max
  if (!ageIsValid) {
    return `${position}頭目の年齢は${limits.dogAgeYears.min}〜${limits.dogAgeYears.max}歳の範囲で入力してください。`
  }

  if (!dog.sex) return `${position}頭目の性別を選択してください。`

  return null
}

export function validateDogs(dogs: DogForm[], limits: Limits): string | null {
  for (const [index, dog] of dogs.entries()) {
    const error = validateDog(index, dog, limits)
    if (error) return error
  }
  return null
}

export function toDogInput(dog: DogForm): ReceptionDogInput {
  return {
    name: dog.name.trim(),
    breed: dog.breed.trim(),
    ageYears: Number(dog.ageYears),
    // 送信前に validateDogs を通しているので、ここで性別は必ず選択済み。
    sex: dog.sex as DogSex,
  }
}

export function toOwnerInput(owner: ReceptionOwnerInput): ReceptionOwnerInput {
  return {
    name: owner.name.trim(),
    nameKana: owner.nameKana.trim(),
    phone: owner.phone.trim(),
    email: owner.email?.trim() || undefined,
    address: owner.address && Object.values(owner.address).some((value) => value?.trim()) ? {
      postalCode: owner.address.postalCode.trim().replace('-', ''),
      state: owner.address.state.trim(),
      city: owner.address.city.trim(),
      address1: owner.address.address1.trim(),
      address2: owner.address.address2?.trim() || undefined,
    } : undefined,
  }
}
