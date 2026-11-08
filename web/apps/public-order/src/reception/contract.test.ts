import { describe, expect, it } from 'vitest'

import { formatExpiry, normalizePreReception, normalizeReceptionForm } from './contract'

describe('the public reception contract', () => {
  it('reads the form the API publishes and falls back for what is missing', () => {
    const form = normalizeReceptionForm({
      storeName: 'Bernard Square',
      courses: [
        { dogCount: 1, amount: 1600, title: '愛犬 1頭', note: 'ドッグラン1日利用', period: 'day', mealVoucherAmount: 650 },
        { dogCount: 0, amount: 0, title: 'ignored' },
      ],
      rules: [{ id: 'vaccination', title: '混合ワクチンを確認しました', detail: '' }, { id: '' }],
      limits: { dogAgeYears: { min: 0, max: 30 } },
    })

    expect(form.storeName).toBe('Bernard Square')
    expect(form.courses).toHaveLength(1)
    expect(form.rules).toEqual([
      { id: 'vaccination', title: '混合ワクチンを確認しました', detail: '' },
    ])
    expect(form.limits.phoneDigits).toEqual({ min: 10, max: 11 })
  })

  it('names the store even when the API left it blank', () => {
    expect(normalizeReceptionForm({ storeName: '  ' }).storeName).toBe('Field Cafe')
  })

  it('reads the code and the expiry the phone has to show', () => {
    expect(
      normalizePreReception({
        status: 'pending',
        code: '482913',
        storeName: 'Bernard Square',
        ownerName: '山田 花子',
        dogCount: 2,
        totalAmount: 2600,
        expiresAt: '2026-09-06T10:00:00',
      }),
    ).toEqual({
      code: '482913',
      storeName: 'Bernard Square',
      ownerName: '山田 花子',
      dogCount: 2,
      totalAmount: 2600,
      expiresAt: '2026-09-06T10:00:00',
    })
  })

  it('formats the JST expiry the API stores without an offset', () => {
    expect(formatExpiry('2026-09-06T10:05:00')).toBe('9/6 10:05')
    expect(formatExpiry('garbage')).toBe('')
  })
})
