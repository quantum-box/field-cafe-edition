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

export interface Range {
  min: number
  max: number
}

export interface Limits {
  dogAgeYears: Range
  phoneDigits: Range
}

/** `GET /v1/public/reception/{tenant_id}`. */
export interface ReceptionForm {
  storeName: string
  courses: Course[]
  rules: Rule[]
  limits: Limits
}

export type DogSex = 'male' | 'female'

export interface OwnerInput {
  name: string
  nameKana: string
  phone: string
  email?: string
}

export interface DogInput {
  name: string
  breed: string
  ageYears: number
  sex: DogSex
}

/** `POST /v1/public/reception/{tenant_id}/pre-receptions` body. */
export interface PreReceptionInput {
  owner: OwnerInput
  dogs: DogInput[]
  confirmedRules: string[]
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
}

function rangeValue(value: unknown, fallback: Range): Range {
  const object = objectValue(value)
  const min = integerValue(object.min, fallback.min)
  const max = integerValue(object.max, fallback.max)
  return max >= min ? { min, max } : fallback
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

  const limits = objectValue(object.limits)

  return {
    storeName: nullableString(object.storeName) ?? 'Field Cafe',
    courses,
    rules,
    limits: {
      dogAgeYears: rangeValue(limits.dogAgeYears, { min: 0, max: 30 }),
      phoneDigits: rangeValue(limits.phoneDigits, { min: 10, max: 11 }),
    },
  }
}

export function normalizePreReception(value: unknown): PreReception {
  const object = objectValue(value)
  return {
    code: stringValue(object.code),
    storeName: nullableString(object.storeName) ?? 'Field Cafe',
    ownerName: stringValue(object.ownerName),
    dogCount: Math.max(0, integerValue(object.dogCount, 0)),
    totalAmount: Math.max(0, integerValue(object.totalAmount, 0)),
    expiresAt: stringValue(object.expiresAt),
  }
}

export function formatYen(value: number): string {
  return `${value.toLocaleString('ja-JP')}円`
}

/** The API stores JST without an offset; read it back as such. */
export function formatExpiry(value: string): string {
  const parsed = new Date(value.includes('+') || value.endsWith('Z') ? value : `${value}+09:00`)
  if (Number.isNaN(parsed.getTime())) return ''
  return new Intl.DateTimeFormat('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Tokyo',
  }).format(parsed)
}
