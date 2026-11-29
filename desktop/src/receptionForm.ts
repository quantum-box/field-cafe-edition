import { receptionFieldLabel, receptionTranslator, type ReceptionLocale } from '../../shared/reception-language'
/**
 * セルフ受付の入力状態と検証。
 *
 * 検証条件と文言は API 側の `validate` と対になっている。上下限は
 * `GET /v1/reception-form` の `limits` から受け取り、画面側では持たない。
 */

import type { CustomFieldDefinition, DogSex, Limits, ReceptionDogInput, ReceptionOwnerInput, ReceptionForm, CustomValues } from './api'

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
    values[field.fieldKey] = field.fieldKey === 'breed' ? dog.breed.trim() : Number(dog.ageYears)
  }
  return values
}

export const emptyDog = (): DogForm => ({ name: '', breed: '', ageYears: '', sex: '' })

export function matchesCertificateName(entered: string, printed?: string) {
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s/gu, '').toLowerCase()
  return !entered.trim() || !printed || normalize(entered) === normalize(printed)
}

export function ageFromBirthDate(birthDate: string, limits: Limits['dogAgeYears']): string {
  if (!validDate(birthDate)) return ''
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date())
  const years = Number(today.slice(0, 4)) - Number(birthDate.slice(0, 4))
  const age = years - Number(today.slice(5) < birthDate.slice(5))
  return age >= limits.min && age <= limits.max ? String(age) : ''
}

const digitsOf = (value: string) => value.replace(/\D/g, '')

const isEmailLike = (value: string) => /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(value)

/** 最初に見つかった不足を返す。問題がなければ `null`。 */
export function validateOwner(owner: ReceptionOwnerInput, limits: Limits, form?: ReceptionForm, locale: ReceptionLocale = 'ja'): string | null {
  const t = receptionTranslator(locale)
  if (form?.receptionFields) owner = toOwnerInput(owner, form)
  if (!owner.name.trim()) return t('お名前を入力してください。', 'Enter your name.')
  if (requiredField(form, 'customer_name_kana', true) && !owner.nameKana.trim()) return t(`${fieldSetting(form, 'customer_name_kana', 'ふりがな').label}を入力してください。`, 'Enter your name in kana.')
  if (requiredField(form, 'customer_phone', true) && !owner.phone.trim()) return t(`${fieldSetting(form, 'customer_phone', '電話番号').label}を入力してください。`, 'Enter your phone number.')

  const digits = digitsOf(owner.phone).length
  if (owner.phone.trim() && (digits < limits.phoneDigits.min || digits > limits.phoneDigits.max)) {
    return t(`電話番号は市外局番からの${limits.phoneDigits.min}桁または${limits.phoneDigits.max}桁を、数字とハイフンで入力してください。`,
      `Enter a ${limits.phoneDigits.min}- or ${limits.phoneDigits.max}-digit phone number including the area code.`)
  }

  const email = owner.email?.trim()
  if (email && !isEmailLike(email)) return t('メールアドレスの形式をご確認ください。', 'Enter a valid email address.')

  for (const [key, value] of [['customer_email', owner.email], ['customer_birth_date', owner.birthDate], ['customer_sex', owner.sex], ['customer_address', owner.address?.address1]] as const) {
    if (requiredField(form, key, false) && !value?.trim()) return t(`${fieldSetting(form, key).label}を入力してください。`, `Complete “${receptionFieldLabel(fieldSetting(form, key).label, locale)}”.`)
  }
  if (owner.birthDate && !validDate(owner.birthDate)) return t('生年月日をご確認ください。', 'Check your date of birth.')
  const customError = validateCustom(form, 'consumer', owner.customFields, locale)
  if (customError) return customError
  const address = owner.address
  if (address && Object.values(address).some((value) => value?.trim())) {
    if (!/^([0-9]{7}|[0-9]{3}-[0-9]{4})$/.test(address.postalCode.trim())) return t('郵便番号は7桁の数字で入力してください。', 'Enter a seven-digit postal code.')
    if (!address.state.trim()) return t('都道府県を入力してください。', 'Enter your prefecture.')
    if (!address.city.trim()) return t('市区町村を入力してください。', 'Enter your city or ward.')
    if (!address.address1.trim()) return t('番地を入力してください。', 'Enter your street address.')
  }
  return null
}

export function validateDog(index: number, dog: DogForm, limits: Limits, form?: ReceptionForm, locale: ReceptionLocale = 'ja'): string | null {
  const t = receptionTranslator(locale)
  const position = index + 1
  if (!dog.name.trim()) return t(`${position}頭目の${fieldSetting(form, 'subject_name', '愛犬のお名前').label}を入力してください。`, `Enter the name of dog ${position}.`)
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

  if (requiredField(form, 'subject_sex', true) && !dog.sex) return t(`${position}頭目の${fieldSetting(form, 'subject_sex', '性別').label}を選択してください。`, `Select the sex of dog ${position}.`)

  for (const [key, value] of [['subject_birth_date', dog.birthDate], ['subject_note', dog.note]] as const) {
    if (requiredField(form, key, false) && !value?.trim()) return t(`${position}頭目の${fieldSetting(form, key).label}を入力してください。`, `Complete “${receptionFieldLabel(fieldSetting(form, key).label, locale)}” for dog ${position}.`)
  }
  if (fieldSetting(form, 'subject_birth_date').enabled && dog.birthDate && !validDate(dog.birthDate)) return t('愛犬の誕生日をご確認ください。', 'Check your dog’s date of birth.')
  return validateCustom(form, 'customer_subject', dog.customFields, locale)
}

export function validateDogs(dogs: DogForm[], limits: Limits, form?: ReceptionForm, locale: ReceptionLocale = 'ja'): string | null {
  for (const [index, dog] of dogs.entries()) {
    const error = validateDog(index, dog, limits, form, locale)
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
    ageYears: Number(dog.ageYears),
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
    address: owner.address && Object.values(owner.address).some((value) => value?.trim()) ? {
      postalCode: owner.address.postalCode.trim().replace('-', ''),
      state: owner.address.state.trim(),
      city: owner.address.city.trim(),
      address1: owner.address.address1.trim(),
      address2: owner.address.address2?.trim() || undefined,
    } : undefined,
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

function validDate(value: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}

function cleanCustomValues(values: CustomValues, form: ReceptionForm | undefined, entity: string): CustomValues {
  return Object.fromEntries(Object.entries(values).filter(([key, value]) =>
    value !== null && !(typeof value === 'string' && !value.trim()) &&
    (!form?.customFieldDefinitions || form.customFieldDefinitions.some((field) => field.active && field.entityType === entity && field.fieldKey === key)),
  ))
}
