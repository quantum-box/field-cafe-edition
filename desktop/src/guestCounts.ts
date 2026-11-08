import type { GuestCount } from './api'

/**
 * 客層: 性別×年齢層ごとの人数。注文と一緒に Field の注文へ送る（`guest_counts`）。
 * 入力は任意で、0 人の組み合わせは送らない。
 */
export const GUEST_GENDERS = [
  { id: 'male', label: '男性' },
  { id: 'female', label: '女性' },
] as const

export const GUEST_AGE_BANDS = [
  { id: 'child', label: '子ども' },
  { id: '10s', label: '10代' },
  { id: '20s', label: '20代' },
  { id: '30s', label: '30代' },
  { id: '40s', label: '40代' },
  { id: '50s', label: '50代' },
  { id: '60plus', label: '60代〜' },
] as const

export type GuestGender = (typeof GUEST_GENDERS)[number]['id']
export type GuestAgeBand = (typeof GUEST_AGE_BANDS)[number]['id']

/** `${gender}:${ageBand}` → 人数 */
export type GuestTally = Record<string, number>

export const MAX_GUESTS = 99

export const tallyKey = (gender: GuestGender, ageBand: GuestAgeBand) => `${gender}:${ageBand}`

export function guestTotal(tally: GuestTally): number {
  return Object.values(tally).reduce((sum, count) => sum + count, 0)
}

export function changeGuest(tally: GuestTally, gender: GuestGender, ageBand: GuestAgeBand, delta: number): GuestTally {
  const key = tallyKey(gender, ageBand)
  const current = tally[key] ?? 0
  const next = Math.max(0, current + delta)
  if (delta > 0 && guestTotal(tally) >= MAX_GUESTS) return tally
  const result = { ...tally }
  if (next === 0) delete result[key]
  else result[key] = next
  return result
}

/** API へ送る形。0 人の組み合わせは落とす。 */
export function toGuestCounts(tally: GuestTally): GuestCount[] {
  return GUEST_GENDERS.flatMap((gender) =>
    GUEST_AGE_BANDS.flatMap((band) => {
      const count = tally[tallyKey(gender.id, band.id)] ?? 0
      return count > 0 ? [{ gender: gender.id, ageBand: band.id, count }] : []
    }),
  )
}

/** 例: 「3名（男性1・女性2）」。入力が無ければ空文字。 */
export function describeGuests(tally: GuestTally): string {
  const total = guestTotal(tally)
  if (total === 0) return ''
  const parts = GUEST_GENDERS.map((gender) => {
    const count = GUEST_AGE_BANDS.reduce((sum, band) => sum + (tally[tallyKey(gender.id, band.id)] ?? 0), 0)
    return count > 0 ? `${gender.label}${count}` : null
  }).filter(Boolean)
  return `${total}名（${parts.join('・')}）`
}

/** 下書きから戻すときに、知らない値や壊れた値を捨てる。 */
export function sanitizeTally(value: unknown): GuestTally {
  if (!value || typeof value !== 'object') return {}
  const known = new Set(GUEST_GENDERS.flatMap((gender) => GUEST_AGE_BANDS.map((band) => tallyKey(gender.id, band.id))))
  const result: GuestTally = {}
  for (const [key, count] of Object.entries(value as Record<string, unknown>)) {
    if (known.has(key) && typeof count === 'number' && Number.isInteger(count) && count > 0 && count <= MAX_GUESTS) {
      result[key] = count
    }
  }
  return result
}
