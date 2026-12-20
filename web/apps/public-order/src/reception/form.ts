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
import { dogGapLabels, receptionFieldLabel, receptionTranslator, type ReceptionLocale } from '../../../../../shared/reception-language'
import { checkPhone, compactDomesticPhone, hasAddressInput, HOME_COUNTRY, toAddressInput, validateAddress } from '../../../../../shared/international-contact'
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
  country?: string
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
  country: HOME_COUNTRY,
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
      return checkPhone(input, limits, locale).ok
        ? null : t('登録した電話番号を市外局番から入力してください。海外の番号は「+」と国番号から入力してください。', 'Enter your registered phone number, including the area code, or + and the country code for a number outside Japan.')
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
  if (ownerMatches && boxes.nameKana.shown && !owner.nameKana.trim() && details.ownerNameKana) {
    prefill.owner.nameKana = details.ownerNameKana
  }
  if (ownerMatches && !owner.phone.trim() && details.ownerPhone) prefill.owner.phone = compactDomesticPhone(details.ownerPhone)
  // The certificate's address is Japanese. A partly typed address is the guest's own.
  if (ownerMatches && boxes.address.shown && (owner.country || HOME_COUNTRY) === HOME_COUNTRY && !hasAddress(owner) && details.ownerAddress) {
    Object.assign(prefill.owner, details.ownerAddress)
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

const isEmailLike = (value: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value)

const addressOf = (owner: OwnerForm) => ({
  country: owner.country,
  postalCode: owner.postalCode ?? '',
  state: owner.state ?? '',
  city: owner.city ?? '',
  address1: owner.address1 ?? '',
  address2: owner.address2,
})

const hasAddress = (owner: OwnerForm) => hasAddressInput(addressOf(owner))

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
  allowMissing = false,
): string | null {
  const t = receptionTranslator(locale)
  if (!owner.name.trim()) return t('お名前を入力してください。', 'Enter your name.')
  if (boxes.nameKana.shown && Array.from(owner.nameKana.trim()).length > 100) return t('ふりがなは100文字以内で入力してください。', 'Limit the phonetic name to 100 characters.')
  if (Array.from(owner.name.trim()).length > 100) return t('お名前は100文字以内で入力してください。', 'Limit your name to 100 characters.')
  if (boxes.ownerBirthDate.shown && ((!allowMissing && boxes.ownerBirthDate.required) || owner.birthDate) &&
      !validBirthDate(owner.birthDate ?? '')) {
    return t('生年月日をご確認ください。', 'Check your date of birth.')
  }
  if (boxes.nameKana.shown && (!allowMissing && boxes.nameKana.required) && !owner.nameKana.trim()) {
    return t(`${boxes.nameKana.label}を入力してください。`, `Complete “${receptionFieldLabel(boxes.nameKana.label, locale)}”.`)
  }
  if (!owner.phone.trim()) return t('電話番号を入力してください。', 'Enter your phone number.')

  const phone = checkPhone(owner.phone, limits, locale)
  if (!phone.ok) return phone.error

  const email = boxes.email.shown ? owner.email?.trim() : ''
  if (email && Array.from(email).length > 254) return t('メールアドレスは254文字以内で入力してください。', 'Limit the email address to 254 characters.')
  if (boxes.email.shown && (!allowMissing && boxes.email.required) && !email) {
    return t(`${boxes.email.label}を入力してください。`, `Complete “${receptionFieldLabel(boxes.email.label, locale)}”.`)
  }
  if (email && !isEmailLike(email)) return t('メールアドレスの形式をご確認ください。', 'Enter a valid email address.')

  // The API takes an address only as a whole. A building name alone is not an address.
  if (boxes.address.shown && ((!allowMissing && boxes.address.required) || hasAddress(owner))) {
    const error = validateAddress(addressOf(owner), locale)
    if (error) return error
  }

  return null
}

export function validateDog(index: number, dog: DogForm, limits: Limits, locale: ReceptionLocale = 'ja', birthDateBox = LEGACY_BOXES.dogBirthDate, allowMissing = false): string | null {
  const t = receptionTranslator(locale)
  const position = index + 1
  if (!dog.name.trim()) return t(`${position}頭目の愛犬のお名前を入力してください。`, `Enter the name of dog ${position}.`)
  if (birthDateBox.shown && ((!allowMissing && birthDateBox.required) || dog.birthDate) &&
      !validBirthDate(dog.birthDate ?? '')) {
    return t(`${position}頭目の愛犬の誕生日をご確認ください。`, `Check the birth date of dog ${position}.`)
  }
  if (!allowMissing && !dog.breed.trim()) return t(`${position}頭目の犬種を入力してください。`, `Enter the breed of dog ${position}.`)
  if (Array.from(dog.name.trim()).length > 60 || Array.from(dog.breed.trim()).length > 60) {
    return t(`${position}頭目のお名前と犬種はそれぞれ60文字以内で入力してください。`, `Limit the name and breed of dog ${position} to 60 characters each.`)
  }

  const age = Number(dog.ageYears)
  const ageIsValid =
    dog.ageYears.trim() !== '' &&
    Number.isInteger(age) &&
    age >= limits.dogAgeYears.min &&
    age <= limits.dogAgeYears.max
  if (!ageIsValid && (!allowMissing || dog.ageYears.trim())) {
    return t(`${position}頭目の年齢は${limits.dogAgeYears.min}〜${limits.dogAgeYears.max}歳の範囲で入力してください。`,
      `Enter an age between ${limits.dogAgeYears.min} and ${limits.dogAgeYears.max} for dog ${position}.`)
  }

  if (!allowMissing && !dog.sex) return t(`${position}頭目の性別を選択してください。`, `Select the sex of dog ${position}.`)

  return null
}

export function validateDogs(dogs: DogForm[], limits: Limits, locale: ReceptionLocale = 'ja', birthDateBox = LEGACY_BOXES.dogBirthDate, allowMissing = false): string | null {
  for (const [index, dog] of dogs.entries()) {
    const error = validateDog(index, dog, limits, locale, birthDateBox, allowMissing)
    if (error) return error
  }
  return null
}

export function toDogInput(dog: DogForm, birthDateBox: GuestBox = LEGACY_BOXES.dogBirthDate): DogInput {
  return {
    name: dog.name.trim(),
    ...(birthDateBox.shown && dog.birthDate ? { birthDate: dog.birthDate } : {}),
    breed: dog.breed.trim(),
    ageYears: dog.ageYears.trim() ? Number(dog.ageYears) : null,
    sex: dog.sex,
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
    input.address = toAddressInput(addressOf(owner))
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


export function guestGaps(boxes: GuestBoxes, owner: OwnerForm, dogs: DogForm[], returning: boolean, locale: ReceptionLocale) {
  const t = receptionTranslator(locale)
  const customer = new Map<string, string>()
  if (!returning) {
    for (const [key, box, value] of [
      ['customer_name_kana', boxes.nameKana, owner.nameKana.trim()],
      ['customer_email', boxes.email, owner.email?.trim()],
      ['customer_address', boxes.address, hasAddress(owner)],
      ['customer_birth_date', boxes.ownerBirthDate, owner.birthDate],
    ] as const) {
      if (box.shown && box.required && !value) customer.set(key, receptionFieldLabel(box.label, locale))
    }
  }
  const perDog = dogs.map(dog => {
    const subjects = new Map<string, string>()
    if (!dog.breed.trim()) subjects.set('customer_subject.breed', t('犬種', 'Breed'))
    if (!dog.ageYears.trim()) subjects.set('customer_subject.age', t('年齢', 'Age'))
    if (!dog.sex) subjects.set('subject_sex', t('性別', 'Sex'))
    if (boxes.dogBirthDate.shown && boxes.dogBirthDate.required && !dog.birthDate) subjects.set('subject_birth_date', t('誕生日', 'Birth date'))
    return subjects
  })
  const subjects = dogGapLabels(perDog, locale)
  return { customer, subjects }
}
