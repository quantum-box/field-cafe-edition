import { describe, expect, it } from 'vitest'
import { addressLines, checkPhone, countryOptions, formatAddress, toAddressInput } from '../../../../../shared/international-contact'

const LIMITS = { phoneDigits: { min: 10, max: 11 }, internationalPhoneDigits: { min: 8, max: 15 } }

describe('phone numbers from Japan and abroad', () => {
  it('keeps a Japanese number the way it is dialed in Japan, whichever way it was written', () => {
    expect(checkPhone('090-1234-5678', LIMITS, 'ja')).toEqual({ ok: true, phone: '090-1234-5678' })
    expect(checkPhone('+81 90-1234-5678', LIMITS, 'ja')).toEqual({ ok: true, phone: '09012345678' })
    expect(checkPhone('+81 (0)3 1234 5678', LIMITS, 'ja')).toEqual({ ok: true, phone: '0312345678' })
  })

  it('keeps a number abroad with its country code', () => {
    expect(checkPhone('+1 (415) 555-0100', LIMITS, 'en')).toEqual({ ok: true, phone: '+1 415 555 0100' })
    expect(checkPhone('＋４４ ２０ ７９４６ ０９５８', LIMITS, 'en')).toEqual({ ok: true, phone: '+44 20 7946 0958' })
  })

  it('tells a guest abroad to add the country code', () => {
    for (const input of ['415-555-0100', '+1 23', '+0 415 555 0100', '+1 415-CALL-NOW']) {
      expect(checkPhone(input, LIMITS, 'en').ok, input).toBe(false)
    }
  })
})

describe('addresses abroad', () => {
  it('lists the boxes in the order each country writes an address', () => {
    expect(addressLines('JP', 'ja').map(line => line.key)).toEqual(['postalCode', 'state', 'city', 'address1', 'address2'])
    expect(addressLines('US', 'en').map(line => line.key)).toEqual(['address1', 'address2', 'city', 'state', 'postalCode'])
    expect(addressLines('HK', 'en').map(line => line.key)).toEqual(['address1', 'address2', 'city', 'state'])
    expect(addressLines('SG', 'en').map(line => line.key)).toEqual(['address1', 'address2', 'city', 'postalCode'])
  })

  it('writes an address on one line the way its country does', () => {
    expect(formatAddress(toAddressInput({ postalCode: '100-0001', state: '東京都', city: '千代田区', address1: '千代田1-1' }), 'ja'))
      .toBe('〒100-0001 東京都千代田区千代田1-1')
    expect(formatAddress(toAddressInput({ country: 'US', postalCode: '94105', state: 'CA', city: 'San Francisco', address1: '1 Market St' }), 'en'))
      .toBe('1 Market St, San Francisco, CA 94105, United States')
  })

  it('offers Japan first and every country by name', () => {
    const options = countryOptions('en')
    expect(options[0]).toEqual({ value: 'JP', label: 'Japan' })
    expect(options.length).toBeGreaterThan(240)
    expect(options.some(option => option.value === 'BR' && option.label === 'Brazil')).toBe(true)
  })
})
