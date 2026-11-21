// 期間限定メニューの販売期間。
//
// Field は販売期間を UTC の時刻 (`saleStartsAt` / `saleEndsAt`) で持ち、
// `[saleStartsAt, saleEndsAt)` の半開区間で注文を受け付ける。メニュー画面では
// 日本時間の日付で「開始日」「終了日（この日まで販売）」を選ぶので、
//   開始日 → その日の 0:00 (+09:00)
//   終了日 → 翌日の 0:00 (+09:00)
// に写す。日本に夏時間は無いので +09:00 固定で正しい。

const JST_OFFSET_MS = 9 * 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

function jstMidnight(date: string): number | null {
  if (!DATE_PATTERN.test(date)) return null
  const time = Date.parse(`${date}T00:00:00+09:00`)
  return Number.isNaN(time) ? null : time
}

function jstDate(time: number): string {
  return new Date(time + JST_OFFSET_MS).toISOString().slice(0, 10)
}

/** 開始日 (YYYY-MM-DD, 日本時間) → `saleStartsAt`。空は制限なし (null)。 */
export function saleStartsAtFromDate(date: string): string | null {
  const time = jstMidnight(date.trim())
  return time === null ? null : `${jstDate(time)}T00:00:00+09:00`
}

/** 終了日 (この日まで販売) → `saleEndsAt` (翌日 0:00)。空は制限なし (null)。 */
export function saleEndsAtFromDate(date: string): string | null {
  const time = jstMidnight(date.trim())
  return time === null ? null : `${jstDate(time + DAY_MS)}T00:00:00+09:00`
}

/** `saleStartsAt` → 開始日 (日本時間)。 */
export function saleStartDate(value: string | null | undefined): string {
  if (!value) return ''
  const time = Date.parse(value)
  return Number.isNaN(time) ? '' : jstDate(time)
}

/** `saleEndsAt` (この時刻を含まない) → 終了日 (この日まで販売、日本時間)。 */
export function saleEndDate(value: string | null | undefined): string {
  if (!value) return ''
  const time = Date.parse(value)
  return Number.isNaN(time) ? '' : jstDate(time - 1)
}

const monthDay = (date: string) => `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`

/**
 * 一覧に添える一言。期間外なら「販売期間外」、期間中で終わりがあれば
 * 「○/○まで」、始まる前は「○/○から」のうえで期間外と分かるようにする。
 * 期間が無ければ null。
 */
export function salePeriodHint(
  period: { saleStartsAt?: string | null; saleEndsAt?: string | null },
  now: number = Date.now(),
): { label: string; outside: boolean } | null {
  const start = period.saleStartsAt ? Date.parse(period.saleStartsAt) : NaN
  const end = period.saleEndsAt ? Date.parse(period.saleEndsAt) : NaN
  if (Number.isNaN(start) && Number.isNaN(end)) return null
  if (!Number.isNaN(start) && now < start) {
    return { label: `販売期間外（${monthDay(jstDate(start))}から）`, outside: true }
  }
  if (!Number.isNaN(end) && end <= now) return { label: '販売期間外', outside: true }
  if (!Number.isNaN(end)) return { label: `${monthDay(jstDate(end - 1))}まで`, outside: false }
  return null
}

/** 今が販売期間の外か。期間が無ければ false。 */
export function isOutsideSalePeriod(
  period: { saleStartsAt?: string | null; saleEndsAt?: string | null },
  now: number = Date.now(),
): boolean {
  return salePeriodHint(period, now)?.outside ?? false
}
