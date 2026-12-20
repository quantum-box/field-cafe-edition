/**
 * What the Field Cafe API tells a phone about a dog run reception, read into
 * the shapes the reception screens render (ADR-0004).
 *
 * The API speaks camelCase already, so this file mostly guards against a
 * missing or oddly typed field rather than translating names. Everything the
 * screen shows — the store's name, the courses and their prices, the rules a
 * guest has to tick, the input limits — comes from here. Nothing below is
 * defined a second time in a component.
 */

type JsonObject = Record<string, unknown>

function objectValue(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' ? (value as JsonObject) : {}
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function integerValue(value: unknown, fallback: number): number {
  const number = typeof value === 'number' ? value : Number(value)
  const truncated = Math.trunc(Number.isFinite(number) ? number : fallback)
  return Number.isSafeInteger(truncated) ? truncated : fallback
}

function arrayValue(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

export interface Course {
  dogCount: number
  amount: number
  title: string
  note: string
  /** `day` until 15:00 JST, `evening` from then; the API sends only the current one. */
  period: 'day' | 'evening'
  /** Meal discount voucher included with the course, in yen. */
  mealVoucherAmount: number
}

export interface Rule {
  id: string
  title: string
  detail: string
}

/**
 * One item of the store's own checklist in Field. When the store has one, the
 * phone asks for it instead of the fixed rules, so staff need not ask again.
 */
export interface ConsentItem {
  consentKey: string
  label: string
  body: string | null
  required: boolean
  termsVersion: string
}

/** The exact wording the guest saw, and whether they agreed. */
export interface FieldConsentAnswer {
  consentKey: string
  termsVersion: string
  label: string
  body: string | null
  accepted: boolean
}

export interface Range {
  min: number
  max: number
}

export interface Limits {
  dogAgeYears: Range
  phoneDigits: Range
  internationalPhoneDigits: Range
}

/**
 * One box the guest is asked to fill in, as the store set it up in Field.
 * `required` is the store's "required when the guest fills it in", which is
 * set apart from what the staff may leave blank at the counter.
 */
export interface GuestBox {
  shown: boolean
  required: boolean
  label: string
}

/** The boxes on the phone whose presence and requirement the store decides. */
export interface GuestBoxes {
  nameKana: GuestBox
  email: GuestBox
  address: GuestBox
  ownerBirthDate: GuestBox
  dogBirthDate: GuestBox
}

/** `GET /v1/public/reception/{tenant_id}`. */
export interface ReceptionForm {
  storeName: string
  courses: Course[]
  rules: Rule[]
  /** The store's own checklist; empty when the fixed rules apply. */
  consentItems: ConsentItem[]
  limits: Limits
  boxes: GuestBoxes
}

export type DogSex = 'male' | 'female'

export interface OwnerAddressInput {
  /** ISO 3166-1 alpha-2. */
  country: string
  postalCode: string
  state: string
  city: string
  address1: string
  address2?: string
}

export interface OwnerInput {
  name: string
  nameKana: string
  phone: string
  email?: string
  address?: OwnerAddressInput
  birthDate?: string
}

export interface DogInput {
  name: string
  breed: string
  ageYears: number | null
  sex: DogSex | ''
  birthDate?: string
}

/** `POST /v1/public/reception/{tenant_id}/pre-receptions` body. */
export interface PreReceptionInput {
  acknowledgedMissingFields?: string[]
  owner: OwnerInput
  dogs: DogInput[]
  confirmedRules: string[]
  fieldConsents?: FieldConsentAnswer[]
  returningVisit?: boolean
}

/** What the phone is told once the reception has been taken into custody. */
export interface PreReception {
  code: string
  storeName: string
  ownerName: string
  dogCount: number
  totalAmount: number
  /** JST wall-clock time without an offset, as the API stores it. */
  expiresAt: string
  returningVisit?: boolean
}

function rangeValue(value: unknown, fallback: Range): Range {
  const object = objectValue(value)
  const min = integerValue(object.min, fallback.min)
  const max = integerValue(object.max, fallback.max)
  return max >= min ? { min, max } : fallback
}

/**
 * What the phone showed before stores could set the guest's boxes: furigana
 * and email offered but optional, no address. An API that does not send the
 * settings yet keeps that form.
 */
export const LEGACY_BOXES: GuestBoxes = {
  nameKana: { shown: true, required: false, label: 'ふりがな' },
  email: { shown: true, required: false, label: 'メール' },
  address: { shown: false, required: false, label: '住所' },
  ownerBirthDate: { shown: false, required: false, label: '生年月日' },
  dogBirthDate: { shown: false, required: false, label: '誕生日' },
}

const BOX_KEYS: Record<keyof GuestBoxes, string> = {
  nameKana: 'customer_name_kana',
  email: 'customer_email',
  address: 'customer_address',
  ownerBirthDate: 'customer_birth_date',
  dogBirthDate: 'subject_birth_date',
}

function normalizeBoxes(value: unknown): GuestBoxes {
  const entries = arrayValue(value).map(objectValue)
  if (entries.length === 0) return LEGACY_BOXES
  const box = (name: keyof GuestBoxes): GuestBox => {
    const entry = entries.find((item) => item.fieldKey === BOX_KEYS[name])
    // The API lists every box it knows; one it left out is not on the sheet.
    if (!entry) return { ...LEGACY_BOXES[name], shown: false, required: false }
    const shown = entry.enabled === true
    return {
      shown,
      required: shown && entry.required === true,
      label: nullableString(entry.label)?.trim() ?? LEGACY_BOXES[name].label,
    }
  }
  return {
    nameKana: box('nameKana'), email: box('email'), address: box('address'),
    ownerBirthDate: box('ownerBirthDate'), dogBirthDate: box('dogBirthDate'),
  }
}

export function normalizeReceptionForm(value: unknown): ReceptionForm {
  const object = objectValue(value)

  const courses = arrayValue(object.courses)
    .map((entry) => {
      const course = objectValue(entry)
      return {
        dogCount: integerValue(course.dogCount, 0),
        amount: Math.max(0, integerValue(course.amount, 0)),
        title: stringValue(course.title),
        note: stringValue(course.note),
        period: course.period === 'evening' ? ('evening' as const) : ('day' as const),
        mealVoucherAmount: Math.max(0, integerValue(course.mealVoucherAmount, 0)),
      }
    })
    .filter((course) => course.dogCount > 0 && course.title !== '')

  const rules = arrayValue(object.rules)
    .map((entry) => {
      const rule = objectValue(entry)
      return {
        id: stringValue(rule.id),
        title: stringValue(rule.title),
        detail: stringValue(rule.detail),
      }
    })
    .filter((rule) => rule.id !== '' && rule.title !== '')

  const consentItems = arrayValue(object.fieldConsentItems)
    .map((entry) => {
      const item = objectValue(entry)
      return {
        consentKey: stringValue(item.consentKey),
        label: stringValue(item.label),
        body: nullableString(item.body),
        required: item.required === true,
        termsVersion: stringValue(item.termsVersion),
      }
    })
    .filter((item) => item.consentKey !== '' && item.label !== '' && item.termsVersion !== '')

  const limits = objectValue(object.limits)

  return {
    storeName: nullableString(object.storeName)?.trim() ?? '',
    courses,
    rules,
    consentItems,
    limits: {
      dogAgeYears: rangeValue(limits.dogAgeYears, { min: 0, max: 30 }),
      phoneDigits: rangeValue(limits.phoneDigits, { min: 10, max: 11 }),
      internationalPhoneDigits: rangeValue(limits.internationalPhoneDigits, { min: 8, max: 15 }),
    },
    boxes: normalizeBoxes(object.receptionFields),
  }
}

export function normalizePreReception(value: unknown): PreReception {
  const object = objectValue(value)
  return {
    code: stringValue(object.code),
    storeName: nullableString(object.storeName)?.trim() ?? '',
    ownerName: stringValue(object.ownerName),
    dogCount: Math.max(0, integerValue(object.dogCount, 0)),
    totalAmount: Math.max(0, integerValue(object.totalAmount, 0)),
    expiresAt: stringValue(object.expiresAt),
    ...(object.returningVisit === true ? { returningVisit: true } : {}),
  }
}

export function formatYen(value: number): string {
  return `${value.toLocaleString('ja-JP')}円`
}

/** The API stores JST without an offset; read it back as such. */
export function formatExpiry(value: string, locale: 'ja' | 'en' = 'ja'): string {
  const parsed = new Date(value.includes('+') || value.endsWith('Z') ? value : `${value}+09:00`)
  if (Number.isNaN(parsed.getTime())) return ''
  return new Intl.DateTimeFormat(locale === 'en' ? 'en-US' : 'ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Tokyo',
  }).format(parsed)
}
