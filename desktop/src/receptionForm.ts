import { dogGapLabels, receptionFieldLabel, receptionTranslator, type ReceptionLocale } from '../../shared/reception-language'
import { validBirthDate, validDate } from '../../shared/reception-prefill'
import { HOME_COUNTRY, checkPhone, hasAddressInput, toAddressInput, validateAddress } from '../../shared/international-contact'
export { ageFromBirthDate, matchesCertificateName } from '../../shared/reception-prefill'
/**
 * セルフ受付の入力状態と検証。
 *
 * 検証条件と文言は API 側の `validate` と対になっている。上下限は
 * `GET /v1/reception-form` の `limits` から受け取り、画面側では持たない。
 */

import type { ReceptionAddress, CustomFieldDefinition, DogSex, Limits, ReceptionDogInput, ReceptionOwnerInput, ReceptionForm, CustomValues } from './api'

export const PHONE_LOOKUP_DELAY_MS = 350

export function phoneForLookup(input: string, limits: Limits, editing = true) {
  const result = checkPhone(input, limits, 'ja')
  if (!result.ok) return ''
  // 携帯・IP電話は、固定電話の桁数に達した時点ではまだ入力途中。
  const digits = result.phone.replace(/\D/gu, '')
  if (editing && /^0[5789]0/u.test(digits) && digits.length < limits.phoneDigits.max) return ''
  return result.phone
}

export interface DogForm {
  birthDate?: string
  note?: string
  customFields?: CustomValues
  name: string
  breed: string
  /** 未入力と 0歳 を区別するため、入力欄の値をそのまま保持する。 */
  ageYears: string
  sex: DogSex | ''
}

/** Preserve entered fields. Do not combine two conflicting addresses. */
export function mergeCertificateAddress(current?: ReceptionAddress, scanned?: ReceptionAddress): ReceptionAddress | undefined {
  if (!scanned || (current?.country && current.country !== HOME_COUNTRY)) return
  const result = { postalCode: '', state: '', city: '', address1: '', address2: '', ...current }
  const normalize = (key: string, text: string) => {
    const compact = text.normalize('NFKC').replace(/\s/gu, '')
    return key === 'postalCode' ? compact.replace('-', '') : compact
  }
  let changed = false
  for (const key of ['postalCode', 'state', 'city', 'address1', 'address2'] as const) {
    const value = scanned[key]?.trim()
    if (!value) continue
    const entered = result[key]?.trim()
    if (entered) {
      if (normalize(key, entered) !== normalize(key, value)) return
      continue
    }
    result[key] = value
    changed = true
  }
  return changed ? result : undefined
}

export const EMPTY_OWNER: ReceptionOwnerInput = {
  name: '',
  nameKana: '',
  phone: '',
  email: '',
}

/** お客さまの性別の選択肢。Field は語彙を店舗に任せているので、この表記のまま保存する。 */
export const OWNER_SEX_OPTIONS = ['男性', '女性', 'その他'] as const

/**
 * 固定の犬種・年齢欄と同じことを聞く Field の追加項目。
 * 画面には出さず、固定欄の値を写して送るので、入力は一度で済む。
 */
export function duplicatesBuiltInField(field: CustomFieldDefinition) {
  return field.entityType === 'customer_subject' &&
    ((field.fieldKey === 'breed' && field.fieldType === 'text') || (field.fieldKey === 'age' && field.fieldType === 'number'))
}

function builtInCustomValues(dog: DogForm, form?: ReceptionForm): CustomValues {
  const values: CustomValues = {}
  for (const field of form?.customFieldDefinitions?.filter((field) => field.active && duplicatesBuiltInField(field)) ?? []) {
    if (!(field.fieldKey === 'breed' ? dog.breed : dog.ageYears).trim()) continue
    values[field.fieldKey] = field.fieldKey === 'breed' ? dog.breed.trim() : Number(dog.ageYears)
  }
  return values
}

export const emptyDog = (): DogForm => ({ name: '', breed: '', ageYears: '', sex: '' })


const isEmailLike = (value: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value)

/** 最初に見つかった不足を返す。問題がなければ `null`。 */
export function validateOwner(owner: ReceptionOwnerInput, limits: Limits, form?: ReceptionForm, locale: ReceptionLocale = 'ja'): string | null {
  const t = receptionTranslator(locale)
  if (form?.receptionFields) owner = toOwnerInput(owner, form)
  if (!owner.name.trim()) return t('お名前を入力してください。', 'Enter your name.')
  if (Array.from(owner.nameKana.trim()).length > 100) return t('ふりがなは100文字以内で入力してください。', 'Limit the phonetic name to 100 characters.')
  if (Array.from(owner.name.trim()).length > 100) return t('お名前は100文字以内で入力してください。', 'Limit your name to 100 characters.')
  if (requiredField(form, 'customer_name_kana', true) && !owner.nameKana.trim()) return t(`${fieldSetting(form, 'customer_name_kana', 'ふりがな').label}を入力してください。`, 'Enter your name in kana.')
  if (requiredField(form, 'customer_phone', true) && !owner.phone.trim()) return t(`${fieldSetting(form, 'customer_phone', '電話番号').label}を入力してください。`, 'Enter your phone number.')

  if (owner.phone.trim()) {
    const phone = checkPhone(owner.phone, limits, locale)
    if (!phone.ok) return phone.error
  }

  const email = owner.email?.trim()
  if (email && Array.from(email).length > 254) return t('メールアドレスは254文字以内で入力してください。', 'Limit the email address to 254 characters.')
  if (email && !isEmailLike(email)) return t('メールアドレスの形式をご確認ください。', 'Enter a valid email address.')

  for (const [key, value] of [['customer_email', owner.email], ['customer_birth_date', owner.birthDate], ['customer_sex', owner.sex], ['customer_address', owner.address?.address1]] as const) {
    if (requiredField(form, key, false) && !value?.trim()) return t(`${fieldSetting(form, key).label}を入力してください。`, `Complete “${receptionFieldLabel(fieldSetting(form, key).label, locale)}”.`)
  }
  if (owner.birthDate && !validBirthDate(owner.birthDate)) return t('生年月日をご確認ください。', 'Check your date of birth.')
  const customError = validateCustom(form, 'consumer', owner.customFields, locale)
  if (customError) return customError
  if (hasAddressInput(owner.address)) return validateAddress(owner.address!, locale)
  return null
}

export function validateDog(index: number, dog: DogForm, limits: Limits, form?: ReceptionForm, locale: ReceptionLocale = 'ja', allowMissing = false): string | null {
  const t = receptionTranslator(locale)
  const position = index + 1
  if (!dog.name.trim()) return t(`${position}頭目の${fieldSetting(form, 'subject_name', '愛犬のお名前').label}を入力してください。`, `Enter the name of dog ${position}.`)
  if (!allowMissing && !dog.breed.trim()) return t(`${position}頭目の犬種を入力してください。`, `Enter the breed of dog ${position}.`)
  if (Array.from(dog.name.trim()).length > 60 || Array.from(dog.breed.trim()).length > 60) {
    return t(`${position}頭目のお名前と犬種はそれぞれ60文字以内で入力してください。`, `Limit the name and breed of dog ${position} to 60 characters each.`)
  }

  for (const [key, value] of [['subject_birth_date', dog.birthDate], ['subject_note', dog.note]] as const) {
    if (requiredField(form, key, false) && !value?.trim()) return t(`${position}頭目の${fieldSetting(form, key).label}を入力してください。`, `Complete “${receptionFieldLabel(fieldSetting(form, key).label, locale)}” for dog ${position}.`)
  }
  if (fieldSetting(form, 'subject_birth_date').enabled && dog.birthDate && !validBirthDate(dog.birthDate)) return t(`${position}頭目の誕生日を西暦8桁で正しく入力してください。`, `Check the birth date of dog ${position} (YYYYMMDD).`)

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

  if (requiredField(form, 'subject_sex', true) && !dog.sex) return t(`${position}頭目の${fieldSetting(form, 'subject_sex', '性別').label}を選択してください。`, `Select the sex of dog ${position}.`)

  return validateCustom(form, 'customer_subject', dog.customFields, locale)
}

export function validateDogs(dogs: DogForm[], limits: Limits, form?: ReceptionForm, locale: ReceptionLocale = 'ja', allowMissing = false): string | null {
  for (const [index, dog] of dogs.entries()) {
    const error = validateDog(index, dog, limits, form, locale, allowMissing)
    if (error) return error
  }
  return null
}

export function toDogInput(dog: DogForm, form?: ReceptionForm): ReceptionDogInput {
  dog = { ...dog }
  if (form?.receptionFields) {
    if (!fieldSetting(form, 'subject_sex').enabled) dog.sex = ''
    if (!fieldSetting(form, 'subject_birth_date').enabled) dog.birthDate = undefined
    if (!fieldSetting(form, 'subject_note').enabled) dog.note = undefined
  }
  const mirrored = builtInCustomValues(dog, form)
  return {
    ...(dog.birthDate ? { birthDate: dog.birthDate } : {}),
    ...(dog.note?.trim() ? { note: dog.note.trim() } : {}),
    ...(dog.customFields || Object.keys(mirrored).length ? { customFields: { ...cleanCustomValues(dog.customFields ?? {}, form, 'customer_subject'), ...mirrored } } : {}),
    name: dog.name.trim(),
    breed: dog.breed.trim(),
    ageYears: dog.ageYears.trim() ? Number(dog.ageYears) : null,
    sex: dog.sex,
  }
}

export function toOwnerInput(owner: ReceptionOwnerInput, form?: ReceptionForm): ReceptionOwnerInput {
  owner = { ...owner }
  if (form?.receptionFields) {
    for (const [key, fieldKey] of [['nameKana', 'customer_name_kana'], ['phone', 'customer_phone'], ['email', 'customer_email'], ['birthDate', 'customer_birth_date'], ['sex', 'customer_sex']] as const) {
      if (!fieldSetting(form, fieldKey).enabled) owner[key] = ''
    }
    if (!fieldSetting(form, 'customer_address').enabled) owner.address = undefined
  }
  return {
    ...(owner.birthDate ? { birthDate: owner.birthDate } : {}),
    ...(owner.sex?.trim() ? { sex: owner.sex.trim() } : {}),
    ...(owner.customFields ? { customFields: cleanCustomValues(owner.customFields, form, 'consumer') } : {}),
    name: owner.name.trim(),
    nameKana: owner.nameKana.trim(),
    phone: owner.phone.trim(),
    email: owner.email?.trim() || undefined,
    address: hasAddressInput(owner.address) ? toAddressInput(owner.address!) : undefined,
  }
}

/**
 * 入力する人に合わせた受付フォーム。
 *
 * Field には「必須」（店頭スタッフ用）と「お客様入力で必須」の2つがある。
 * スタッフの入力には前者だけを当て、お客さま向けの必須は求めない。お客さま
 * 自身の入力には両方を当てる（受付は店舗の資格情報で Field に登録するので、
 * スタッフ用の必須も満たしている必要がある）。
 */
export function receptionFormFor(form: ReceptionForm, staffEntry: boolean): ReceptionForm {
  if (staffEntry) return form
  return {
    ...form,
    receptionFields: form.receptionFields.map((field) => ({ ...field, required: field.required || Boolean(field.requiredForSelfEntry) })),
  }
}

export function fieldSetting(form: ReceptionForm | undefined, key: string, label = key, required = false) {
  return form?.receptionFields?.find((field) => field.fieldKey === key) ?? { fieldKey: key, label, enabled: !form?.receptionFields, required }
}

function requiredField(form: ReceptionForm | undefined, key: string, fallback: boolean) {
  const field = fieldSetting(form, key, key, fallback)
  return field.enabled && field.required
}

export function validateCustom(form: ReceptionForm | undefined, entity: string, values: CustomValues = {}, locale: ReceptionLocale = 'ja'): string | null {
  const t = receptionTranslator(locale)
  for (const field of form?.customFieldDefinitions?.filter((field) => field.active && field.entityType === entity && !duplicatesBuiltInField(field)) ?? []) {
    const value = values[field.fieldKey]
    const missing = value === undefined || value === null || (typeof value === 'string' && !value.trim())
    if (missing) {
      if (field.required) return t(`${field.label}を入力してください。`, `Complete “${field.label}”.`)
      continue
    }
    const valid = field.fieldType === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : field.fieldType === 'boolean' ? typeof value === 'boolean'
      : field.fieldType === 'select' ? typeof value === 'string' && field.options?.includes(value)
      : field.fieldType === 'date' ? typeof value === 'string' && validDate(value)
      : typeof value === 'string'
    if (!valid) return t(`${field.label}の入力内容をご確認ください。`, `Check “${field.label}”.`)
  }
  return null
}

function cleanCustomValues(values: CustomValues, form: ReceptionForm | undefined, entity: string): CustomValues {
  return Object.fromEntries(Object.entries(values).filter(([key, value]) =>
    value !== null && !(typeof value === 'string' && !value.trim()) &&
    (!form?.customFieldDefinitions || form.customFieldDefinitions.some((field) => field.active && field.entityType === entity && field.fieldKey === key)),
  ))
}


// Compare the current answers with the live form. Only blank values may be
// acknowledged. A supplied value still runs through the usual type checks.
export function registrationGaps(form: ReceptionForm, owner: ReceptionOwnerInput, dogs: DogForm[], locale: ReceptionLocale) {
  const t = receptionTranslator(locale)
  const customer = new Map<string, string>()
  const collect = (target: Map<string, string>, key: string, value: string | undefined) => {
    const setting = fieldSetting(form, key, key)
    if (setting.enabled && setting.required && !value?.trim()) target.set(key, receptionFieldLabel(setting.label, locale))
  }
  const custom = (target: Map<string, string>, entity: string, values: CustomValues = {}) => {
    for (const field of form.customFieldDefinitions ?? []) {
      if (!field.active || !field.required || field.entityType !== entity || duplicatesBuiltInField(field)) continue
      const value = values[field.fieldKey]
      if (value == null || (typeof value === 'string' && !value.trim())) target.set(entity + '.' + field.fieldKey, field.label)
    }
  }
  collect(customer, 'customer_name_kana', owner.nameKana)
  collect(customer, 'customer_email', owner.email)
  collect(customer, 'customer_address', owner.address?.address1)
  collect(customer, 'customer_birth_date', owner.birthDate)
  collect(customer, 'customer_sex', owner.sex)
  custom(customer, 'consumer', owner.customFields)
  const perDog = dogs.map(dog => {
    const subjects = new Map<string, string>()
    if (!dog.breed.trim()) subjects.set('customer_subject.breed', t('犬種', 'Breed'))
    if (!dog.ageYears.trim()) subjects.set('customer_subject.age', t('年齢', 'Age'))
    collect(subjects, 'subject_birth_date', dog.birthDate)
    collect(subjects, 'subject_sex', dog.sex)
    collect(subjects, 'subject_note', dog.note)
    custom(subjects, 'customer_subject', dog.customFields)
    return subjects
  })
  const subjects = dogGapLabels(perDog, locale)
  return { customer, subjects }
}
