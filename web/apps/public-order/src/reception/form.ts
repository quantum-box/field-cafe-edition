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
import { LEGACY_BOXES, type DogInput, type DogSex, type GuestBox, type GuestBoxes, type Limits, type OwnerInput } from './contract'
import { receptionFieldLabel, receptionTranslator, type ReceptionLocale } from '../../../../../shared/reception-language'
import { ageFromBirthDate, matchesCertificateName, validBirthDate } from '../../../../../shared/reception-prefill'
import type { CertificateDetails } from './certificate-details'

export interface DogForm {
  name: string
  birthDate?: string
  breed: string
  /** Kept as typed so an empty field and "0歳" stay distinguishable. */
  ageYears: string
  sex: DogSex | ''
}

/** The owner step as typed. The address is kept as separate lines until sent. */
export interface OwnerForm {
  name: string
  birthDate?: string
  nameKana: string
  phone: string
  email?: string
  postalCode?: string
  state?: string
  city?: string
  address1?: string
  address2?: string
}

export const EMPTY_OWNER: OwnerForm = {
  name: '',
  nameKana: '',
  phone: '',
  email: '',
  postalCode: '',
  state: '',
  city: '',
  address1: '',
  address2: '',
}


export const emptyDog = (): DogForm => ({ name: '', breed: '', ageYears: '', sex: '' })

export type ReturningLookupBy = 'phone' | 'email' | 'nameKana'

export function validateReturningLookup(by: ReturningLookupBy, value: string, limits: Limits, locale: ReceptionLocale): string | null {
  const t = receptionTranslator(locale)
  const input = value.trim()
  switch (by) {
    case 'phone': {
      const digits = digitsOf(input).length
      return /^[\d\s()-]+$/u.test(input) && digits >= limits.phoneDigits.min && digits <= limits.phoneDigits.max
        ? null : t('登録した電話番号を市外局番から入力してください。', 'Enter your registered phone number, including the area code.')
    }
    case 'email':
      return input.length <= 254 && isEmailLike(input)
        ? null : t('登録したメールアドレスを入力してください。', 'Enter your registered email address.')
    case 'nameKana': {
      const kana = input.normalize('NFKC').replace(/\s/gu, '')
      return input.length <= 100 && /[ぁ-ゖァ-ヺ]/u.test(kana) && /^[ぁ-ゖァ-ヺゝゞヽヾ・ー]+$/u.test(kana)
        ? null : t('登録したお名前のフリガナを入力してください。', 'Enter the full phonetic spelling of your registered name in kana.')
    }
  }
}

export function toReturningOwnerInput(by: ReturningLookupBy, value: string): OwnerInput {
  return { name: '', nameKana: '', phone: '', [by]: value.trim() }
}

export interface CertificatePrefillResult {
  owner: Partial<OwnerForm>
  dog: Partial<DogForm>
  nameMismatch: boolean
}

export function prefillFromCertificate(
  owner: OwnerForm,
  dog: DogForm,
  details: CertificateDetails,
  boxes: GuestBoxes,
  limits: Limits,
): CertificatePrefillResult {
  const ownerMatches = matchesCertificateName(owner.name, details.ownerName)
  const dogMatches = matchesCertificateName(dog.name, details.dogName)
  const prefill: CertificatePrefillResult = { owner: {}, dog: {}, nameMismatch: !ownerMatches || !dogMatches }
  if (!owner.name.trim() && details.ownerName) prefill.owner.name = details.ownerName
  if (ownerMatches && boxes.ownerBirthDate.shown && !owner.birthDate && details.ownerBirthDate) {
    prefill.owner.birthDate = details.ownerBirthDate
  }
  if (!dog.name.trim() && details.dogName) prefill.dog.name = details.dogName
  if (!dogMatches) return prefill
  if (!dog.breed.trim() && details.dogBreed) prefill.dog.breed = details.dogBreed
  if (!dog.sex && details.dogSex) prefill.dog.sex = details.dogSex
  if (!dog.birthDate && details.dogBirthDate) {
    if (boxes.dogBirthDate.shown) prefill.dog.birthDate = details.dogBirthDate
    const age = ageFromBirthDate(details.dogBirthDate, limits.dogAgeYears)
    if (!dog.ageYears.trim() && age) prefill.dog.ageYears = age
  }
  return prefill
}

const digitsOf = (value: string) => value.replace(/\D/g, '')

const isEmailLike = (value: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value)

const ADDRESS_LINES = ['postalCode', 'state', 'city', 'address1', 'address2'] as const

function hasAddress(owner: OwnerForm): boolean {
  return ADDRESS_LINES.some((line) => (owner[line] ?? '').trim() !== '')
}

/**
 * The first thing still missing, or `null` when the owner is complete.
 *
 * A box the store made required for guests (`boxes`) has to be filled in;
 * the staff's own requirement does not apply on the phone.
 */
export function validateOwner(
  owner: OwnerForm,
  limits: Limits,
  boxes: GuestBoxes = LEGACY_BOXES,
  locale: ReceptionLocale = 'ja',
): string | null {
  const t = receptionTranslator(locale)
  if (!owner.name.trim()) return t('お名前を入力してください。', 'Enter your name.')
  if (boxes.ownerBirthDate.shown && (boxes.ownerBirthDate.required || owner.birthDate) &&
      !validBirthDate(owner.birthDate ?? '')) {
    return t('生年月日をご確認ください。', 'Check your date of birth.')
  }
  if (boxes.nameKana.shown && boxes.nameKana.required && !owner.nameKana.trim()) {
    return t(`${boxes.nameKana.label}を入力してください。`, `Complete “${receptionFieldLabel(boxes.nameKana.label, locale)}”.`)
  }
  if (!owner.phone.trim()) return t('電話番号を入力してください。', 'Enter your phone number.')

  const digits = digitsOf(owner.phone).length
  if (digits < limits.phoneDigits.min || digits > limits.phoneDigits.max) {
    return t(`電話番号は市外局番からの${limits.phoneDigits.min}桁または${limits.phoneDigits.max}桁を、数字とハイフンで入力してください。`,
      `Enter a ${limits.phoneDigits.min}- or ${limits.phoneDigits.max}-digit phone number including the area code.`)
  }

  const email = boxes.email.shown ? owner.email?.trim() : ''
  if (boxes.email.shown && boxes.email.required && !email) {
    return t(`${boxes.email.label}を入力してください。`, `Complete “${receptionFieldLabel(boxes.email.label, locale)}”.`)
  }
  if (email && !isEmailLike(email)) return t('メールアドレスの形式をご確認ください。', 'Enter a valid email address.')

  if (boxes.address.shown && (boxes.address.required || hasAddress(owner))) {
    // The API takes an address only as a whole: postal code, prefecture,
    // city and street. A building name alone is not an address.
    if (!(owner.postalCode ?? '').trim()) return t('郵便番号を入力してください。', 'Enter your postal code.')
    if (!/^\d{3}-?\d{4}$/.test((owner.postalCode ?? '').trim())) {
      return t('郵便番号は7桁の数字で入力してください。', 'Enter a seven-digit postal code.')
    }
    if (!(owner.state ?? '').trim()) return t('都道府県を入力してください。', 'Enter your prefecture.')
    if (!(owner.city ?? '').trim()) return t('市区町村を入力してください。', 'Enter your city or ward.')
    if (!(owner.address1 ?? '').trim()) return t('番地を入力してください。', 'Enter your street address.')
  }

  return null
}

export function validateDog(index: number, dog: DogForm, limits: Limits, locale: ReceptionLocale = 'ja', birthDateBox = LEGACY_BOXES.dogBirthDate): string | null {
  const t = receptionTranslator(locale)
  const position = index + 1
  if (!dog.name.trim()) return t(`${position}頭目の愛犬のお名前を入力してください。`, `Enter the name of dog ${position}.`)
  if (birthDateBox.shown && (birthDateBox.required || dog.birthDate) &&
      !validBirthDate(dog.birthDate ?? '')) {
    return t(`${position}頭目の愛犬の誕生日をご確認ください。`, `Check the birth date of dog ${position}.`)
  }
  if (!dog.breed.trim()) return t(`${position}頭目の犬種を入力してください。`, `Enter the breed of dog ${position}.`)

  const age = Number(dog.ageYears)
  const ageIsValid =
    dog.ageYears.trim() !== '' &&
    Number.isInteger(age) &&
    age >= limits.dogAgeYears.min &&
    age <= limits.dogAgeYears.max
  if (!ageIsValid) {
    return t(`${position}頭目の年齢は${limits.dogAgeYears.min}〜${limits.dogAgeYears.max}歳の範囲で入力してください。`,
      `Enter an age between ${limits.dogAgeYears.min} and ${limits.dogAgeYears.max} for dog ${position}.`)
  }

  if (!dog.sex) return t(`${position}頭目の性別を選択してください。`, `Select the sex of dog ${position}.`)

  return null
}

export function validateDogs(dogs: DogForm[], limits: Limits, locale: ReceptionLocale = 'ja', birthDateBox = LEGACY_BOXES.dogBirthDate): string | null {
  for (const [index, dog] of dogs.entries()) {
    const error = validateDog(index, dog, limits, locale, birthDateBox)
    if (error) return error
  }
  return null
}

export function toDogInput(dog: DogForm, birthDateBox: GuestBox = LEGACY_BOXES.dogBirthDate): DogInput {
  return {
    name: dog.name.trim(),
    ...(birthDateBox.shown && dog.birthDate ? { birthDate: dog.birthDate } : {}),
    breed: dog.breed.trim(),
    ageYears: Number(dog.ageYears),
    // `validateDogs` has run by the time this is called, so the sex is chosen.
    sex: dog.sex as DogSex,
  }
}

/** What is sent. A box the store does not show is never sent, even if typed earlier. */
export function toOwnerInput(owner: OwnerForm, boxes: GuestBoxes = LEGACY_BOXES): OwnerInput {
  const input: OwnerInput = {
    name: owner.name.trim(),
    ...(boxes.ownerBirthDate.shown && owner.birthDate ? { birthDate: owner.birthDate } : {}),
    nameKana: boxes.nameKana.shown ? owner.nameKana.trim() : '',
    phone: owner.phone.trim(),
    email: (boxes.email.shown && owner.email?.trim()) || undefined,
  }
  if (boxes.address.shown && hasAddress(owner)) {
    input.address = {
      postalCode: (owner.postalCode ?? '').trim(),
      state: (owner.state ?? '').trim(),
      city: (owner.city ?? '').trim(),
      address1: (owner.address1 ?? '').trim(),
      address2: (owner.address2 ?? '').trim() || undefined,
    }
  }
  return input
}

/**
 * The tenant segment of a reception URL, as `src/auth.rs::is_tenant_id` reads
 * it: `tn_` and alphanumerics. Checked before the server is asked so a stray
 * path never becomes an upstream request.
 */
export function isTenantId(value: string): boolean {
  return value.length > 3 && value.length <= 64 && /^tn_[A-Za-z0-9]+$/.test(value)
}
