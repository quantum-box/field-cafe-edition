import { expect, test } from 'vitest'
import { saleEndDate, saleEndsAtFromDate, salePeriodHint, saleStartDate, saleStartsAtFromDate } from './salePeriod'

test('a picked day becomes Japan-time midnights, the end one day later', () => {
  expect(saleStartsAtFromDate('2026-12-01')).toBe('2026-12-01T00:00:00+09:00')
  expect(saleEndsAtFromDate('2026-12-31')).toBe('2027-01-01T00:00:00+09:00')
  expect(saleStartsAtFromDate('')).toBeNull()
  expect(saleEndsAtFromDate('not a date')).toBeNull()
})

test('stored instants read back as the days the shop picked', () => {
  expect(saleStartDate('2026-11-30T15:00:00+00:00')).toBe('2026-12-01')
  expect(saleEndDate('2026-12-25T15:00:00+00:00')).toBe('2026-12-25')
  expect(saleStartDate(null)).toBe('')
})

test('the hint says outside, until when, or nothing', () => {
  const period = { saleStartsAt: '2026-11-30T15:00:00Z', saleEndsAt: '2026-12-25T15:00:00Z' }
  expect(salePeriodHint(period, Date.parse('2026-11-30T14:59:59Z'))).toEqual({ label: '販売期間外（12/1から）', outside: true })
  expect(salePeriodHint(period, Date.parse('2026-12-10T00:00:00Z'))).toEqual({ label: '12/25まで', outside: false })
  expect(salePeriodHint(period, Date.parse('2026-12-25T15:00:00Z'))).toEqual({ label: '販売期間外', outside: true })
  expect(salePeriodHint({}, Date.now())).toBeNull()
  expect(salePeriodHint({ saleStartsAt: '2026-11-30T15:00:00Z' }, Date.parse('2026-12-10T00:00:00Z'))).toBeNull()
})
