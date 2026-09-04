/**
 * The reception form's input state and the checks that run before a step
 * advances.
 *
 * The conditions and wording pair with the API's `validate` (src/receptions.rs)
 * and with the terminal's copy of the same checks (desktop/src/receptionForm.ts):
 * a phone and the store's tablet ask the guest for the same things in the same
 * words. The limits come from `GET /v1/public/reception/{tenant_id}`; nothing
 * here knows a number the API did not send.
 */
import type { DogInput, DogSex, Limits, OwnerInput } from './contract'

export interface DogForm {
  name: string
  breed: string
  /** Kept as typed so an empty field and "0歳" stay distinguishable. */
  ageYears: string
  sex: DogSex | ''
}

export const EMPTY_OWNER: OwnerInput = { name: '', nameKana: '', phone: '', email: '' }

export const emptyDog = (): DogForm => ({ name: '', breed: '', ageYears: '', sex: '' })

const digitsOf = (value: string) => value.replace(/\D/g, '')

const isEmailLike = (value: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value)

/** The first thing still missing, or `null` when the owner is complete. */
export function validateOwner(owner: OwnerInput, limits: Limits): string | null {
  if (!owner.name.trim()) return 'お名前を入力してください。'
  if (!owner.nameKana.trim()) return 'ふりがなを入力してください。'
  if (!owner.phone.trim()) return '電話番号を入力してください。'

  const digits = digitsOf(owner.phone).length
  if (digits < limits.phoneDigits.min || digits > limits.phoneDigits.max) {
    return `電話番号は市外局番からの${limits.phoneDigits.min}桁または${limits.phoneDigits.max}桁を、数字とハイフンで入力してください。`
  }

  const email = owner.email?.trim()
  if (email && !isEmailLike(email)) return 'メールアドレスの形式をご確認ください。'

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

export function toDogInput(dog: DogForm): DogInput {
  return {
    name: dog.name.trim(),
    breed: dog.breed.trim(),
    ageYears: Number(dog.ageYears),
    // `validateDogs` has run by the time this is called, so the sex is chosen.
    sex: dog.sex as DogSex,
  }
}

export function toOwnerInput(owner: OwnerInput): OwnerInput {
  return {
    name: owner.name.trim(),
    nameKana: owner.nameKana.trim(),
    phone: owner.phone.trim(),
    email: owner.email?.trim() || undefined,
  }
}

/**
 * The tenant segment of a reception URL, as `src/auth.rs::is_tenant_id` reads
 * it: `tn_` and alphanumerics. Checked before the server is asked so a stray
 * path never becomes an upstream request.
 */
export function isTenantId(value: string): boolean {
  return value.length > 3 && value.length <= 64 && /^tn_[A-Za-z0-9]+$/.test(value)
}
