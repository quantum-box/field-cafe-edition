import { describe, expect, it } from 'vitest'

import { LEGACY_BOXES, type GuestBoxes, type Limits } from './contract'
import { EMPTY_OWNER, emptyDog, isTenantId, prefillFromCertificate, toDogInput, toOwnerInput, validateDog, validateOwner } from './form'

const LIMITS: Limits = { dogAgeYears: { min: 0, max: 30 }, phoneDigits: { min: 10, max: 11 }, internationalPhoneDigits: { min: 8, max: 15 } }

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

describe('the boxes a store asks of guests', () => {
  const owner = { ...EMPTY_OWNER, name: '山田 花子', phone: '090-1234-5678' }
  const boxes: GuestBoxes = {
    ...LEGACY_BOXES,
    nameKana: { shown: true, required: false, label: 'ふりがな' },
    email: { shown: false, required: false, label: 'メール' },
    address: { shown: true, required: true, label: 'ご住所' },
  }

  it('asks for an address only when the store requires it of guests', () => {
    expect(validateOwner(owner, LIMITS)).toBeNull()
    expect(validateOwner(owner, LIMITS, boxes)).toBe('郵便番号を入力してください。')
    const filled = {
      ...owner,
      postalCode: '100-0001',
      state: '東京都',
      city: '千代田区',
      address1: '千代田1-1',
    }
    expect(validateOwner(filled, LIMITS, boxes)).toBeNull()
    expect(toOwnerInput(filled, boxes).address).toEqual({
      country: 'JP',
      postalCode: '1000001',
      state: '東京都',
      city: '千代田区',
      address1: '千代田1-1',
    })
  })

  it('takes an address and a phone number from abroad', () => {
    const abroad = {
      ...owner,
      phone: '+1 (415) 555-0100',
      country: 'US',
      postalCode: '94105',
      state: '',
      city: 'San Francisco',
      address1: '1 Market St',
    }
    expect(validateOwner(abroad, LIMITS, boxes, 'en')).toBe('Enter your state.')
    const filled = { ...abroad, state: 'CA' }
    expect(validateOwner(filled, LIMITS, boxes, 'en')).toBeNull()
    expect(toOwnerInput(filled, boxes).address).toEqual({
      country: 'US', postalCode: '94105', state: 'CA', city: 'San Francisco', address1: '1 Market St',
    })
    expect(validateOwner({ ...filled, postalCode: '〒100' }, LIMITS, boxes, 'en')).toBe('Check your postal or ZIP code (for example 94105).')
    expect(validateOwner({ ...filled, phone: '415-555-0100' }, LIMITS, boxes, 'en'))
      .toBe('Enter a Japanese number with the area code (10 or 11 digits), or an international number starting with + and the country code.')
    const hongKong = { ...owner, country: 'HK', postalCode: '', state: '', city: 'Central', address1: "1 Queen's Road Central" }
    expect(validateOwner(hongKong, LIMITS, boxes)).toBeNull()
    expect(toOwnerInput(hongKong, boxes).address?.postalCode).toBe('')
  })

  it('names the store wording for a required furigana', () => {
    const kana = { ...boxes, nameKana: { shown: true, required: true, label: 'フリガナ' }, address: { ...boxes.address, required: false } }
    expect(validateOwner(owner, LIMITS, kana)).toBe('フリガナを入力してください。')
  })

  it('never sends a box the store does not show', () => {
    const input = toOwnerInput({ ...owner, email: 'hanako@example.com' }, boxes)
    expect(input.email).toBeUndefined()
    expect(input.address).toBeUndefined()
  })

  it('validates and sends birth dates for enabled fields', () => {
    const dates = { ...LEGACY_BOXES, ownerBirthDate: { ...LEGACY_BOXES.ownerBirthDate, shown: true, required: true } }
    const dogDate = { ...LEGACY_BOXES.dogBirthDate, shown: true, required: true }
    const dog = { name: 'モカ', breed: '柴犬', ageYears: '5', sex: 'female' as const, birthDate: '2020-02-29' }
    expect(validateOwner(owner, LIMITS, dates)).toContain('生年月日')
    expect(validateOwner({ ...owner, birthDate: '1986-07-14' }, LIMITS, dates)).toBeNull()
    expect(toOwnerInput({ ...owner, birthDate: '1986-07-14' }, dates).birthDate).toBe('1986-07-14')
    expect(toOwnerInput({ ...owner, birthDate: '1986-07-14' }).birthDate).toBeUndefined()
    expect(validateDog(0, { ...dog, birthDate: '2021-02-29' }, LIMITS, 'ja', dogDate)).toContain('誕生日')
    expect(validateDog(0, dog, LIMITS, 'ja', dogDate)).toBeNull()
    expect(toDogInput(dog, dogDate).birthDate).toBe('2020-02-29')
    expect(toDogInput(dog).birthDate).toBeUndefined()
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

it('adds breed and sex only to empty fields for the matching dog', () => {
  const certificate = { dogName: 'モカ', dogBreed: '柴犬', dogSex: 'female' as const }
  const dog = { ...emptyDog(), name: 'モカ' }
  const prefill = (entry: typeof dog) => prefillFromCertificate(EMPTY_OWNER, entry, certificate, LEGACY_BOXES, LIMITS)
  expect(prefill(dog).dog).toEqual({ breed: '柴犬', sex: 'female' })
  expect(prefill({ ...dog, breed: 'ミックス', sex: 'male' }).dog).toEqual({})
  expect(prefill({ ...dog, name: 'ココ' })).toMatchObject({ dog: {}, nameMismatch: true })
})

it('adds the owner’s kana, phone and whole address only to blank fields', () => {
  const ownerAddress = { postalCode: '150-0041', state: '東京都', city: '渋谷区', address1: '神南1-2-3' }
  const certificate = { ownerName: '架空 花子', ownerNameKana: 'カソウ ハナコ', ownerPhone: '090-1234-5678', ownerAddress }
  const boxes = { ...LEGACY_BOXES, address: { ...LEGACY_BOXES.address, shown: true } }
  const prefill = (owner: typeof EMPTY_OWNER) => prefillFromCertificate(owner, emptyDog(), certificate, boxes, LIMITS).owner
  expect(prefill(EMPTY_OWNER)).toEqual({ name: '架空 花子', nameKana: 'カソウ ハナコ', phone: '090-1234-5678', ...ownerAddress })
  expect(prefill({ ...EMPTY_OWNER, name: '架空花子', phone: '080-0000-0000', city: '港区' })).toEqual({ nameKana: 'カソウ ハナコ' })
  expect(prefill({ ...EMPTY_OWNER, name: '別人 太郎' })).toEqual({})
  expect(prefillFromCertificate(EMPTY_OWNER, emptyDog(), certificate, LEGACY_BOXES, LIMITS).owner).not.toHaveProperty('city')
})
