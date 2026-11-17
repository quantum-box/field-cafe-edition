import { expect, test } from 'vitest'
import { changeGuest, describeGuests, guestTotal, sanitizeTally, toGuestCounts } from './guestCounts'

test('counts go up and down per gender and age band, never below zero', () => {
  let tally = changeGuest({}, 'female', '30s', 1)
  tally = changeGuest(tally, 'female', '30s', 1)
  tally = changeGuest(tally, 'male', 'child', 1)
  tally = changeGuest(tally, 'male', 'child', -1)
  tally = changeGuest(tally, 'male', 'child', -1)
  expect(tally).toEqual({ 'female:30s': 2 })
  expect(guestTotal(tally)).toBe(2)
})

test('sends only the bands that have someone, in a fixed order', () => {
  const tally = { 'female:30s': 2, 'male:child': 1 }
  expect(toGuestCounts(tally)).toEqual([
    { gender: 'male', ageBand: 'child', count: 1 },
    { gender: 'female', ageBand: '30s', count: 2 },
  ])
  expect(describeGuests(tally)).toBe('3名（男性1・女性2）')
  expect(describeGuests({})).toBe('')
})

test('stops at 99 guests and drops unknown or broken saved values', () => {
  expect(changeGuest({ 'male:20s': 99 }, 'female', '20s', 1)).toEqual({ 'male:20s': 99 })
  expect(sanitizeTally({ 'male:20s': 2, 'other:20s': 1, 'female:70s': 1, 'female:10s': -1 })).toEqual({ 'male:20s': 2 })
})
