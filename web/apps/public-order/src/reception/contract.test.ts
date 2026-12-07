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

  it('keeps the old phone form when the API sends no box settings', () => {
    const form = normalizeReceptionForm({ storeName: 'Bernard Square' })
    expect(form.boxes.nameKana).toEqual({ shown: true, required: false, label: 'ふりがな' })
    expect(form.boxes.address.shown).toBe(false)
  })

  it('reads which boxes the store asks of guests', () => {
    const form = normalizeReceptionForm({
      receptionFields: [
        { fieldKey: 'customer_name_kana', enabled: false, label: 'ふりがな', required: true },
        { fieldKey: 'customer_address', enabled: true, label: 'ご住所', required: true },
      ],
    })
    expect(form.boxes.nameKana).toEqual({ shown: false, required: false, label: 'ふりがな' })
    expect(form.boxes.address).toEqual({ shown: true, required: true, label: 'ご住所' })
    expect(form.boxes.email.shown).toBe(false)
  })

  it('shows no store name rather than the app name when the API left it blank', () => {
    expect(normalizeReceptionForm({ storeName: '  ' }).storeName).toBe('')
    expect(normalizeReceptionForm({ storeName: 'わんテラス本店' }).storeName).toBe('わんテラス本店')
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
