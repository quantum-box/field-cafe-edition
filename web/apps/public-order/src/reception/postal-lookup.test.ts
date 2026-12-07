import { describe, expect, it } from 'vitest'
import { mergePostalAddress } from '../../../../../shared/postal-address'
import { japanesePostalCode, readZipcloud } from './postal-lookup'

describe('postal lookup', () => {
  it('reads seven digits in the shapes guests type', () => {
    expect(japanesePostalCode('100-0001')).toBe('1000001')
    expect(japanesePostalCode('１０００００１')).toBe('1000001')
    expect(japanesePostalCode('〒100-0001')).toBe('1000001')
    expect(japanesePostalCode('100')).toBeNull()
    expect(japanesePostalCode(undefined)).toBeNull()
  })

  it('reads the zipcloud answer as prefecture, city and town', () => {
    expect(readZipcloud({ status: 200, results: [{ address1: '東京都', address2: '千代田区', address3: '千代田', zipcode: '1000001' }] }))
      .toEqual([{ state: '東京都', city: '千代田区', address1: '千代田' }])
    expect(readZipcloud({ status: 200, results: null })).toEqual([])
    expect(readZipcloud('nonsense')).toEqual([])
  })

  it('does not cut a typed street number down to the town name', () => {
    const found = { state: '東京都', city: '千代田区', address1: '千代田' }
    expect(mergePostalAddress({ address1: '千代田1-1' }, found).address1).toBe('千代田1-1')
    expect(mergePostalAddress({ address1: '' }, found).address1).toBe('千代田')
    expect(mergePostalAddress({ address1: '神南1-2-3' }, found).address1).toBe('千代田')
  })
})
