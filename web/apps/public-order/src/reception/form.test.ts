import { describe, expect, it } from 'vitest'

import type { Limits } from './contract'
import { EMPTY_OWNER, emptyDog, isTenantId, toOwnerInput, validateDog, validateOwner } from './form'

const LIMITS: Limits = { dogAgeYears: { min: 0, max: 30 }, phoneDigits: { min: 10, max: 11 } }

describe('the reception form checks the same things the API does', () => {
  it('names the owner field that is still missing', () => {
    expect(validateOwner(EMPTY_OWNER, LIMITS)).toBe('お名前を入力してください。')
    expect(validateOwner({ ...EMPTY_OWNER, name: '山田 花子' }, LIMITS)).toBe(
      '電話番号を入力してください。',
    )
    expect(validateOwner({ ...EMPTY_OWNER, name: '山田 花子', phone: '090-1234-5678' }, LIMITS)).toBeNull()
  })

  it('reads the phone digit range from the limits the API sent', () => {
    const owner = { name: '山田 花子', nameKana: 'やまだ はなこ', phone: '0120' }
    expect(validateOwner(owner, LIMITS)).toContain('10桁または11桁')
    expect(validateOwner({ ...owner, phone: '090-1234-5678' }, LIMITS)).toBeNull()
  })

  it('only judges an email when one was typed', () => {
    const owner = { name: '山田 花子', nameKana: 'やまだ はなこ', phone: '090-1234-5678' }
    expect(validateOwner({ ...owner, email: 'not-an-email' }, LIMITS)).toBe(
      'メールアドレスの形式をご確認ください。',
    )
    expect(validateOwner({ ...owner, email: '' }, LIMITS)).toBeNull()
    expect(toOwnerInput({ ...owner, email: '  ' }).email).toBeUndefined()
  })

  it('keeps the age and sex required rather than accepting defaults', () => {
    const dog = { ...emptyDog(), name: 'モカ', breed: 'トイプードル' }
    expect(validateDog(0, dog, LIMITS)).toBe('1頭目の年齢は0〜30歳の範囲で入力してください。')
    expect(validateDog(0, { ...dog, ageYears: '300' }, LIMITS)).toContain('0〜30歳')
    expect(validateDog(1, { ...dog, ageYears: '5' }, LIMITS)).toBe('2頭目の性別を選択してください。')
    expect(validateDog(0, { ...dog, ageYears: '0', sex: 'female' }, LIMITS)).toBeNull()
  })
})

describe('the tenant in a reception URL', () => {
  it('has to look like a TACHYON tenant id before the server is asked', () => {
    expect(isTenantId('tn_01ks18jhh1xvggktfzjx5jqsen')).toBe(true)
    expect(isTenantId('tn_')).toBe(false)
    expect(isTenantId('bernard')).toBe(false)
    expect(isTenantId("tn_01ks' OR '1'='1")).toBe(false)
  })
})
