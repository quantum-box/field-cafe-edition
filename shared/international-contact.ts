import { receptionTranslator, type ReceptionLocale } from './reception-language'

/** ISO 3166-1 alpha-2. An address saved before the country was asked has none and is Japanese. */
export type CountryCode = string

export const HOME_COUNTRY: CountryCode = 'JP'

export interface PostalAddressLines {
  country?: CountryCode
  postalCode: string
  state: string
  city: string
  address1: string
  address2?: string
}

type Need = 'required' | 'optional' | 'none'

interface AddressRule {
  postal: Need
  postalPattern: RegExp
  postalExample?: string
  state: Need
  stateLabel: readonly [ja: string, en: string]
}

const ANY_POSTAL = /^[A-Z0-9][A-Z0-9 -]{1,11}$/
const OTHER_COUNTRY: AddressRule = { postal: 'optional', postalPattern: ANY_POSTAL, state: 'optional', stateLabel: ['州・県・地域', 'State, province or region'] }

const ADDRESS_RULES: Record<CountryCode, AddressRule> = {
  JP: { postal: 'required', postalPattern: /^\d{3}-?\d{4}$/, postalExample: '100-0001', state: 'required', stateLabel: ['都道府県', 'Prefecture'] },
  US: { postal: 'required', postalPattern: /^\d{5}(-\d{4})?$/, postalExample: '94105', state: 'required', stateLabel: ['州', 'State'] },
  CA: { postal: 'required', postalPattern: /^[A-Z]\d[A-Z] ?\d[A-Z]\d$/, postalExample: 'K1A 0B1', state: 'required', stateLabel: ['州・準州', 'Province or territory'] },
  AU: { postal: 'required', postalPattern: /^\d{4}$/, postalExample: '2000', state: 'required', stateLabel: ['州・準州', 'State or territory'] },
  GB: { postal: 'required', postalPattern: /^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/, postalExample: 'SW1A 1AA', state: 'optional', stateLabel: ['州・郡', 'County'] },
  CN: { postal: 'optional', postalPattern: /^\d{6}$/, postalExample: '100000', state: 'required', stateLabel: ['省・直轄市', 'Province or municipality'] },
  KR: { postal: 'optional', postalPattern: /^\d{5}$/, postalExample: '03187', state: 'optional', stateLabel: ['道・広域市', 'Province or metropolitan city'] },
  TW: { postal: 'optional', postalPattern: /^\d{3}(\d{2,3})?$/, postalExample: '100', state: 'optional', stateLabel: ['県・市', 'County or city'] },
  HK: { postal: 'none', postalPattern: ANY_POSTAL, state: 'optional', stateLabel: ['地区', 'District'] },
  MO: { postal: 'none', postalPattern: ANY_POSTAL, state: 'optional', stateLabel: ['地区', 'District'] },
  SG: { postal: 'required', postalPattern: /^\d{6}$/, postalExample: '018956', state: 'none', stateLabel: ['', ''] },
  TH: { postal: 'required', postalPattern: /^\d{5}$/, postalExample: '10200', state: 'required', stateLabel: ['県', 'Province'] },
  FR: { postal: 'required', postalPattern: /^\d{5}$/, postalExample: '75001', state: 'none', stateLabel: ['', ''] },
  DE: { postal: 'required', postalPattern: /^\d{5}$/, postalExample: '10115', state: 'none', stateLabel: ['', ''] },
}

export function addressRule(country: CountryCode | undefined): AddressRule {
  return ADDRESS_RULES[country || HOME_COUNTRY] ?? OTHER_COUNTRY
}

/** Countries that need nothing but the city and the street to find the house. */
export const needsPostalCode = (country: CountryCode | undefined) => addressRule(country).postal !== 'none'
export const needsState = (country: CountryCode | undefined) => addressRule(country).state !== 'none'

const FREQUENT_VISITORS = ['JP', 'US', 'CN', 'KR', 'TW', 'HK', 'SG', 'TH', 'AU', 'GB', 'CA', 'FR', 'DE']

const ALL_COUNTRIES = (
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
  'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT ' +
  'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
  'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG ' +
  'UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW'
).split(' ')

export function countryName(country: CountryCode, locale: ReceptionLocale): string {
  try {
    return new Intl.DisplayNames([locale === 'en' ? 'en' : 'ja'], { type: 'region' }).of(country) ?? country
  } catch {
    return country
  }
}

/** Japan and the countries guests most often come from first, then every other country by name. */
export function countryOptions(locale: ReceptionLocale): { value: CountryCode; label: string }[] {
  const named = (code: CountryCode) => ({ value: code, label: countryName(code, locale) })
  const rest = ALL_COUNTRIES.filter((code) => !FREQUENT_VISITORS.includes(code)).map(named)
    .sort((a, b) => a.label.localeCompare(b.label, locale === 'en' ? 'en' : 'ja'))
  return [...FREQUENT_VISITORS.map(named), ...rest]
}

export const normalizePostalCode = (value: string) => value.normalize('NFKC').trim().toUpperCase().replace(/\s+/gu, ' ')

/** The labels of the address boxes, in the order that country writes an address. */
export function addressLines(country: CountryCode | undefined, locale: ReceptionLocale) {
  const t = receptionTranslator(locale)
  const rule = addressRule(country)
  const home = (country || HOME_COUNTRY) === HOME_COUNTRY
  const postal = { key: 'postalCode', label: home ? t('郵便番号', 'Postal code') : t('郵便番号', 'Postal / ZIP code'), autoComplete: 'postal-code', maxLength: 12, need: rule.postal } as const
  const state = { key: 'state', label: t(rule.stateLabel[0], rule.stateLabel[1]), autoComplete: 'address-level1', maxLength: 100, need: rule.state } as const
  const city = { key: 'city', label: home ? t('市区町村', 'City or ward') : t('市・町', 'City or town'), autoComplete: 'address-level2', maxLength: 100, need: 'required' } as const
  const street = { key: 'address1', label: home ? t('番地', 'Street address') : t('番地・通り', 'Street address'), autoComplete: 'address-line1', maxLength: 255, need: 'required' } as const
  const building = { key: 'address2', label: home ? t('建物名・部屋番号', 'Building and room number') : t('建物名・部屋番号', 'Apartment, suite or building'), autoComplete: 'address-line2', maxLength: 255, need: 'optional' } as const
  const lines = home ? [postal, state, city, street, building] : [street, building, city, state, postal]
  return lines.filter((line) => line.need !== 'none')
}

/** A sample for each box: a Tokyo address at home, the country's own postal code format abroad. */
export function addressPlaceholder(country: CountryCode | undefined, key: keyof PostalAddressLines, locale: ReceptionLocale): string | undefined {
  const t = receptionTranslator(locale)
  if ((country || HOME_COUNTRY) !== HOME_COUNTRY) return key === 'postalCode' ? addressRule(country).postalExample : undefined
  return { postalCode: '100-0001', state: t('東京都', 'Tokyo'), city: t('千代田区', 'Chiyoda'), address1: t('千代田1-1', '1-1 Chiyoda') }[key as string]
}

export function hasAddressInput(address: Partial<PostalAddressLines> | undefined): boolean {
  return !!address && (['postalCode', 'state', 'city', 'address1', 'address2'] as const).some((key) => address[key]?.trim())
}

/** The first thing wrong with an address, or `null`. An address is checked only as a whole. */
export function validateAddress(address: Partial<PostalAddressLines>, locale: ReceptionLocale): string | null {
  const t = receptionTranslator(locale)
  const country = address.country || HOME_COUNTRY
  const rule = addressRule(country)
  const postal = normalizePostalCode(address.postalCode ?? '')
  if (country === HOME_COUNTRY) {
    if (!postal) return t('郵便番号を入力してください。', 'Enter your postal code.')
    if (!rule.postalPattern.test(postal)) return t('郵便番号は7桁の数字で入力してください。', 'Enter a seven-digit postal code.')
  } else if (rule.postal !== 'none') {
    if (!postal && rule.postal === 'required') return t('郵便番号を入力してください。', 'Enter your postal or ZIP code.')
    if (postal && !rule.postalPattern.test(postal)) {
      const example = rule.postalExample ? t(`（例: ${rule.postalExample}）`, ` (for example ${rule.postalExample})`) : ''
      return t(`郵便番号の形式をご確認ください${example}。`, `Check your postal or ZIP code${example}.`)
    }
  }
  if (rule.state === 'required' && !address.state?.trim()) return t(`${rule.stateLabel[0]}を入力してください。`, `Enter your ${rule.stateLabel[1].toLowerCase()}.`)
  if (!address.city?.trim()) return country === HOME_COUNTRY ? t('市区町村を入力してください。', 'Enter your city or ward.') : t('市・町を入力してください。', 'Enter your city or town.')
  if (!address.address1?.trim()) return t('番地を入力してください。', 'Enter your street address.')
  return null
}

/** What is sent: the country always named, a Japanese postal code as seven digits, empty boxes dropped. */
export function toAddressInput(address: Partial<PostalAddressLines>): PostalAddressLines & { country: CountryCode } {
  const country = address.country || HOME_COUNTRY
  const postal = normalizePostalCode(address.postalCode ?? '')
  return {
    country,
    postalCode: !needsPostalCode(country) ? '' : country === HOME_COUNTRY ? postal.replace('-', '') : postal,
    state: needsState(country) ? (address.state ?? '').trim() : '',
    city: (address.city ?? '').trim(),
    address1: (address.address1 ?? '').trim(),
    ...(address.address2?.trim() ? { address2: address.address2.trim() } : {}),
  }
}

/** One line, written the way the address's own country writes it. */
export function formatAddress(address: PostalAddressLines, locale: ReceptionLocale): string {
  const country = address.country || HOME_COUNTRY
  if (country === HOME_COUNTRY) {
    const postal = /^\d{7}$/.test(address.postalCode) ? `〒${address.postalCode.slice(0, 3)}-${address.postalCode.slice(3)}` : address.postalCode
    return [postal, `${address.state}${address.city}${address.address1}`, address.address2].filter(Boolean).join(' ')
  }
  const region = [address.state, address.postalCode].filter(Boolean).join(' ')
  return [address.address1, address.address2, address.city, region, countryName(country, locale)].filter(Boolean).join(', ')
}

/** Keep invalid input visible for validation and leave international dialing intact. */
export function compactDomesticPhone(input: string): string {
  const value = input.normalize('NFKC').trim()
  const digits = value.replace(/[\s()-]/gu, '')
  return /^0\d*$/u.test(digits) ? digits : input
}

interface DigitRange { min: number; max: number }

/** `GET /v1/reception-form` limits. A server too old to send the international range gets E.164's. */
export interface PhoneLimits { phoneDigits: DigitRange; internationalPhoneDigits?: DigitRange }

export type PhoneCheck = { ok: true; phone: string } | { ok: false; error: string }

/**
 * A number that starts with `+` is international: a country code and the
 * number, 8 to 15 digits as E.164 allows. Anything else is a Japanese number
 * dialed from Japan, which always starts with 0. A Japanese number written with +81 is kept the way it is
 * dialed in Japan, so the same guest is found by either spelling.
 */
export function checkPhone(input: string, limits: PhoneLimits, locale: ReceptionLocale): PhoneCheck {
  const t = receptionTranslator(locale)
  const domestic = limits.phoneDigits
  const international = limits.internationalPhoneDigits ?? { min: 8, max: 15 }
  const value = input.normalize('NFKC').trim()
  const digits = value.replace(/\D/gu, '')
  if (value.startsWith('+')) {
    if (!/^\+[\d\s().-]+$/u.test(value) || digits.startsWith('0') || digits.length < international.min || digits.length > international.max) {
      return { ok: false, error: t('海外の電話番号は「+」と国番号から入力してください（例: +1 415 555 0100）。', 'Enter an international number as + and the country code, for example +1 415 555 0100.') }
    }
    if (digits.startsWith('81')) return checkPhone(`0${digits.slice(2).replace(/^0/u, '')}`, limits, locale)
    return { ok: true, phone: value.replace(/[().-]/gu, ' ').replace(/\s+/gu, ' ') }
  }
  if (!/^[\d\s()-]+$/u.test(value) || !digits.startsWith('0') || digits.length < domestic.min || digits.length > domestic.max) {
    return { ok: false, error: t(
      `電話番号は市外局番からの${domestic.min}桁または${domestic.max}桁の数字で入力してください（ハイフン可）。海外の番号は「+」と国番号から入力してください。`,
      `Enter a Japanese number with the area code (${domestic.min} or ${domestic.max} digits), or an international number starting with + and the country code.`,
    ) }
  }
  return { ok: true, phone: digits }
}

export const phonePlaceholder = (locale: ReceptionLocale) => locale === 'en' ? '09012345678 or +1 415 555 0100' : '09012345678（海外は +1 415 555 0100）'
