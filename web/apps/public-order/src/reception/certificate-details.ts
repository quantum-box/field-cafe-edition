import { validBirthDate } from '../../../../../shared/reception-prefill'
import type { DogSex } from './contract'

export interface CertificateAddress {
  postalCode?: string
  state?: string
  city?: string
  address1?: string
  address2?: string
}

export interface CertificateDetails {
  rabiesOnly?: true
  ownerName?: string
  ownerNameKana?: string
  ownerBirthDate?: string
  ownerPhone?: string
  ownerAddress?: CertificateAddress
  dogName?: string
  dogBirthDate?: string
  dogBreed?: string
  dogSex?: DogSex
}

// Japanese OCR can insert spaces within labels. Require a label that explicitly
// identifies the owner or dog so a vaccination or expiry date is never reused.
const japanese = (...labels: string[]) => labels.map(label => [...label].join('\\s*')).join('|')
const owner = japanese('飼い主', '飼主', '犬の所有者', '所有者')
const dog = japanese('犬', '愛犬', '動物', 'ペット')
const name = japanese('氏名', 'お名前', '名前', '名')
const birthday = japanese('生年月日', '誕生日')
const field = (label: string) => new RegExp('^(?:' + label + ')\\s*[:|]?\\s*', 'iu')
const labels = {
  dogName: field('(?:' + dog + ')\\s*(?:の\\s*)?(?:' + name + ')|(?:dog|pet)(?:\\s*’s|\\s*\'s)?\\s+name'),
  dogBirthDate: field('(?:' + dog + ')\\s*(?:の\\s*)?(?:' + birthday + ')|(?:dog|pet)(?:\\s*’s|\\s*\'s)?\\s+(?:date of birth|birth date|DOB)'),
}

const dogLabel = '(?:' + dog + ')\\s*(?:の\\s*)?'
const englishDogLabel = "(?:dog|pet)(?:\\s*['’]s)?\\s+"
const breedField = field(japanese('犬種') + '|' + dogLabel + '(?:' + japanese('犬種', '品種') + ')|(?:' + englishDogLabel + ')?breed\\b')
const sexLabel = japanese('性別') + '|(?:sex|gender)\\b'
const dogSexLabel = dogLabel + '(?:' + japanese('性別') + ')|' + englishDogLabel + '(?:sex|gender)\\b'
const sexField = field(sexLabel)
const dogSexField = field(dogSexLabel)
// Keep the final 犬 in a spaced breed such as "柴 犬 性別 メス".
const inlineSexLabel = sexLabel + '|(?:' + dog + ')\\s*の\\s*(?:' + japanese('性別') + ")|(?:dog|pet)\\s*['’]s\\s+(?:sex|gender)\\b"
const inlineSexField = new RegExp('(?:^|[\\s|]+)(?=(?:' + inlineSexLabel + ')(?:[:|\\s]|$))', 'iu')
const ownerSection = field(owner + '|owner\\b')
const dogSection = field(dogLabel + '(?:' + japanese('情報', '詳細') + ')|' + englishDogLabel + '(?:details|information)\\b|(?:' + dog + '|dog|pet)(?=\\s*$)')

const eras = {
  昭和: ['1926-12-25', '1989-01-08'],
  平成: ['1989-01-08', '2019-05-01'],
  令和: ['2019-05-01', null],
} as const

function readBirthDate(value: string): string | undefined {
  const compact = value.replace(/\s/gu, '')
  const era = /^(昭和|平成|令和)(元|\d{1,2})年(\d{1,2})月(\d{1,2})日$/u.exec(compact)
  const western = /^(\d{4})(?:年(\d{1,2})月(\d{1,2})日|([./-])(\d{1,2})\4(\d{1,2}))$/u.exec(compact)
  if (!era && !western) return undefined
  const [since, until] = era ? eras[era[1] as keyof typeof eras] : [null, null]
  const year = era && since ? Number(since.slice(0, 4)) + (era[2] === '元' ? 1 : Number(era[2])) - 1 : Number(western?.[1])
  const month = era?.[3] ?? western?.[2] ?? western?.[5] ?? ''
  const day = era?.[4] ?? western?.[3] ?? western?.[6] ?? ''
  const iso = [String(year).padStart(4, '0'), month.padStart(2, '0'), day.padStart(2, '0')].join('-')
  if (!validBirthDate(iso) || (since && iso < since) || (until && iso >= until)) return
  return iso
}

function readName(value: string): string | undefined {
  return /^[\p{L}\p{M}][\p{L}\p{M} ・'’.-]{0,99}$/u.test(value) ? value : undefined
}

function readBreed(value: string): string | undefined {
  const breed = value.replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー])\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー])/gu, '')
  if (/^(?:不明|不詳|未記入|unknown|unspecified|n\/a)$/iu.test(breed)) return
  return /^[\p{L}\p{M}][\p{L}\p{M} ・'’.()×-]{0,59}$/u.test(breed) ? breed : undefined
}

function readSex(value: string, dogContext: boolean): DogSex | undefined {
  const sex = value.replace(/\s/gu, '').toLowerCase().replace(/\((?:去勢済み?|避妊済み?|neutered|spayed|intact)\)$/u, '')
  if (/^(?:オス|雄|牡|♂)$/u.test(sex) || (dogContext && /^(?:male|m|男の子)$/u.test(sex))) return 'male'
  if (/^(?:メス|雌|牝|♀)$/u.test(sex) || (dogContext && /^(?:female|f|女の子)$/u.test(sex))) return 'female'
}

function readDogAttributes(lines: string[]): Pick<CertificateDetails, 'dogBreed' | 'dogSex'> {
  const breeds = new Set<string>()
  const sexes = new Set<DogSex>()
  let dogContext = false
  for (const line of lines) {
    if (ownerSection.test(line)) dogContext = false
    if (labels.dogName.test(line) || labels.dogBirthDate.test(line) || dogSection.test(line)) dogContext = true
    const breedPrefix = breedField.exec(line)
    let sexLine = line
    if (breedPrefix) {
      dogContext = true
      const value = line.slice(breedPrefix[0].length)
      const adjacentSex = inlineSexField.exec(value)
      const breed = readBreed(adjacentSex ? value.slice(0, adjacentSex.index).trim() : value)
      if (breed) breeds.add(breed)
      sexLine = adjacentSex ? value.slice(adjacentSex.index + adjacentSex[0].length) : ''
    } else if (dogContext && !dogSexField.test(line)) {
      const adjacentSex = inlineSexField.exec(line)
      if (adjacentSex) sexLine = line.slice(adjacentSex.index + adjacentSex[0].length)
    }

    // A bare sex label can also appear in the owner's details. Animal terms
    // are unambiguous, while Male/Female need a dog label or section.
    const dogPrefix = dogSexField.exec(sexLine)
    const sexPrefix = dogPrefix ?? sexField.exec(sexLine)
    if (sexPrefix) {
      const sex = readSex(sexLine.slice(sexPrefix[0].length), dogContext || dogPrefix !== null)
      if (sex) sexes.add(sex)
    }
  }
  return {
    ...(breeds.size === 1 ? { dogBreed: [...breeds][0] } : {}),
    ...(sexes.size === 1 ? { dogSex: [...sexes][0] } : {}),
  }
}

export function readCertificateDetails(text: string): CertificateDetails {
  const lines = text.normalize('NFKC').split(/\r?\n/u).map(line => line.replace(/[ \t]+/gu, ' ').trim())
  // A vaccination record may include both vaccines. Match explicit rabies
  // certificate headings without requiring a particular mixed-vaccine layout.
  const mixedVaccine = lines.some(line => /混合(?:ワクチン|予防接種)/u.test(line.replace(/\s/gu, ''))
    || /\b(?:combination|combined|multivalent)\s+(?:vaccine|vaccination)\b/iu.test(line))
  const rabiesCertificate = lines.some(line => /^(?:(?:犬|愛犬|ペット)の)?狂犬病(?:予防)?(?:ワクチン)?(?:接種|注射)(?:済[証票]|(?:済)?証明書)/u.test(line.replace(/\s/gu, ''))
    || /^(?:canine\s+)?(?:rabies(?:\s+(?:vaccine|vaccination))?\s+certificate|certificate\s+of\s+rabies(?:\s+vaccination)?)\b/iu.test(line))
  if (rabiesCertificate && !mixedVaccine) return { rabiesOnly: true }

  return { ...readDogAttributes(lines), ...readLabeledFields(lines) }
}

/** Which part of the certificate a line belongs to. A clinic prints its own name, address and phone. */
type Section = 'unknown' | 'owner' | 'dog' | 'clinic'

type LabeledKey = 'ownerName' | 'ownerNameKana' | 'ownerBirthDate' | 'ownerPhone' | 'ownerPostalCode' | 'ownerAddress' | 'dogName' | 'dogBirthDate'

interface LabeledField {
  key: LabeledKey
  /** A label naming the owner or the dog, read in any section. */
  qualified: string
  /**
   * The same label without the owner or dog word, read only in these sections.
   * A bare date label is never read: it may be a vaccination or expiry date.
   */
  bare: string
  bareIn: readonly Section[]
}

const ownerLabel = '(?:' + owner + ')\\s*(?:の\\s*)?'
const englishOwnerLabel = "owner(?:\\s*['’]s)?\\s+"
const kana = japanese('フリガナ', 'ふりがな', 'よみがな', 'カナ氏名')
const phoneLabel = japanese('電話番号', '携帯電話', '携帯番号', '電話', '携帯', '連絡先') + '|tel\\b|telephone\\b|phone\\b|mobile\\b'
const postalLabel = japanese('郵便番号') + '|postal\\s+code\\b|zip(?:\\s+code)?\\b'
const addressLabel = japanese('現住所', '住所', '所在地', '居所') + '|address\\b'
const contactSections = ['unknown', 'owner', 'dog'] as const
const either = (japaneseLabel: string, englishLabel: string) => ownerLabel + '(?:' + japaneseLabel + ')|' + englishOwnerLabel + '(?:' + englishLabel + ')'

const labeledFields: LabeledField[] = [
  { key: 'ownerName', qualified: either(name, 'name'), bare: japanese('氏名', 'お名前', '名前') + '|name\\b', bareIn: ['owner'] },
  { key: 'ownerNameKana', qualified: ownerLabel + '(?:' + kana + ')', bare: kana, bareIn: contactSections },
  { key: 'ownerBirthDate', qualified: either(birthday, 'date of birth|birth date|DOB'), bare: birthday + '|date of birth\\b|birth date\\b', bareIn: [] },
  { key: 'ownerPhone', qualified: either(phoneLabel, phoneLabel), bare: phoneLabel, bareIn: contactSections },
  { key: 'ownerPostalCode', qualified: either(postalLabel, postalLabel), bare: postalLabel, bareIn: contactSections },
  { key: 'ownerAddress', qualified: either(addressLabel, addressLabel), bare: addressLabel, bareIn: contactSections },
  { key: 'dogName', qualified: dogLabel + '(?:' + name + ')|' + englishDogLabel + 'name', bare: japanese('名前', 'お名前', '呼び名', '愛称') + '|name\\b', bareIn: ['dog'] },
  { key: 'dogBirthDate', qualified: dogLabel + '(?:' + birthday + ')|' + englishDogLabel + '(?:date of birth|birth date|DOB)', bare: birthday + '|date of birth\\b|birth date\\b', bareIn: [] },
]

// A label starts the line or follows a space or a table border. A bare label
// must also end there, so a kana or address value is not cut at a label word.
const labelMatchers = labeledFields.flatMap(field => [
  { field, qualified: true, pattern: new RegExp('(?<=^|[\\s|])(?:' + field.qualified + ')', 'giu') },
  { field, qualified: false, pattern: new RegExp('(?<=^|[\\s|])(?:' + field.bare + ')(?=[\\s:|]|$)', 'giu') },
])
const clinicSection = field(japanese('動物病院', '病院', '獣医師', '獣医', '診療所', 'クリニック', '担当医', '接種者') + '|(?:veterinar\\w*|clinic|hospital)\\b')

interface LabelHit { field: LabeledField; read: boolean; start: number; end: number }

/**
 * The labels on a line. A label not read in this section still ends the value
 * before it, so 生年月日 after a name is not part of the name.
 */
function labelHits(line: string, section: Section): LabelHit[] {
  const hits: LabelHit[] = []
  for (const { field, qualified, pattern } of labelMatchers) {
    const read = qualified || field.bareIn.includes(section)
    for (const match of line.matchAll(pattern)) hits.push({ field, read, start: match.index, end: match.index + match[0].length })
  }
  // At each place prefer a label read here, then the longest, and drop labels
  // inside another, such as 氏名 in 飼い主氏名.
  hits.sort((a, b) => a.start - b.start || Number(b.read) - Number(a.read) || b.end - a.end)
  return hits.filter((hit, index) => !hits.slice(0, index).some(kept => hit.start < kept.end))
}

function sectionOf(line: string, current: Section): Section {
  if (clinicSection.test(line)) return 'clinic'
  if (ownerSection.test(line)) return 'owner'
  if (labels.dogName.test(line) || labels.dogBirthDate.test(line) || dogSection.test(line) || breedField.test(line)) return 'dog'
  return current
}

const POSTAL = /〒?\s*(\d{3})\s*-?\s*(\d{4})(?!\d)/u

function readPostalCode(value: string): string | undefined {
  const postal = POSTAL.exec(value)
  return postal ? `${postal[1]}-${postal[2]}` : undefined
}

function readPhone(value: string): string | undefined {
  const phone = /\+?\d[\d\s()-]{7,18}\d/u.exec(value.replace(/[ー−‐–—―]/gu, '-'))?.[0].replace(/\s+/gu, '')
  if (!phone) return
  const digits = phone.replace(/\D/gu, '').length
  return (phone.startsWith('+') ? digits >= 8 && digits <= 15 : phone.startsWith('0') && digits >= 10 && digits <= 11) ? phone : undefined
}

function readKana(value: string): string | undefined {
  return /^[\p{Script=Hiragana}\p{Script=Katakana}ー・][\p{Script=Hiragana}\p{Script=Katakana}ー・ ]{0,99}$/u.test(value) ? value : undefined
}

const PREFECTURE = '北海道|東京都|京都府|大阪府|' + [
  '青森', '岩手', '宮城', '秋田', '山形', '福島', '茨城', '栃木', '群馬', '埼玉', '千葉', '神奈川', '新潟', '富山', '石川', '福井',
  '山梨', '長野', '岐阜', '静岡', '愛知', '三重', '滋賀', '兵庫', '奈良', '和歌山', '鳥取', '島根', '岡山', '広島', '山口', '徳島',
  '香川', '愛媛', '高知', '福岡', '佐賀', '長崎', '熊本', '大分', '宮崎', '鹿児島', '沖縄',
].map(prefecture => prefecture + '県').join('|')
// A designated city has wards (横浜市中区); a town or village may follow its county (北葛飾郡杉戸町).
const MUNICIPALITY = '(?:\\S{1,6}?郡)?(?:四日市市|廿日市市|野々市市|\\S{1,6}?市\\S{1,4}?区|\\S{1,7}?[市区町村])'
const japaneseAddress = new RegExp('^(?:(' + PREFECTURE + ')\\s*)?(' + MUNICIPALITY + ')\\s*(\\S.*)$', 'u')
// The street ends at its last number; a name after it is the building (神南1-2-3 サンプルマンション101).
const streetAndBuilding = /^(.+?\d+(?:-\d+)*(?:番地|番|号)?)\s*((?!丁目|番|号|地|-)\D.*)?$/u

function readAddress(value: string): Omit<CertificateAddress, 'postalCode'> | undefined {
  const text = value.replace(POSTAL, ' ').replace(/^〒/u, '').replace(/\s*-\s*/gu, '-')
    .replace(/(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\d])\s+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー\d])/gu, '')
    .trim()
  const parts = japaneseAddress.exec(text)
  if (!parts || !/\d/u.test(parts[3])) return
  const street = streetAndBuilding.exec(parts[3])
  return {
    ...(parts[1] ? { state: parts[1] } : {}),
    city: parts[2],
    address1: street ? street[1] : parts[3],
    ...(street?.[2] ? { address2: street[2].trim() } : {}),
  }
}

type LabeledValues = Pick<CertificateDetails, 'ownerName' | 'ownerNameKana' | 'ownerBirthDate' | 'ownerPhone' | 'dogName' | 'dogBirthDate'>

const readers: Record<Exclude<LabeledKey, 'ownerPostalCode' | 'ownerAddress'>, (value: string) => string | undefined> = {
  ownerName: readName,
  ownerNameKana: readKana,
  ownerBirthDate: readBirthDate,
  ownerPhone: readPhone,
  dogName: readName,
  dogBirthDate: readBirthDate,
}

/**
 * Every labeled value on the certificate. A value printed twice with different
 * contents is left blank rather than guessed.
 */
function readLabeledFields(lines: string[]): Pick<CertificateDetails, keyof LabeledValues | 'ownerAddress'> {
  const values = new Map<LabeledKey, Set<string>>()
  const postalCodes = new Set<string>()
  const addresses = new Map<string, Omit<CertificateAddress, 'postalCode'>>()
  const add = (key: LabeledKey, value: string | undefined) => {
    if (value) values.set(key, (values.get(key) ?? new Set()).add(value))
  }
  let section: Section = 'unknown'
  lines.forEach((line, lineIndex) => {
    section = sectionOf(line, section)
    if (section !== 'clinic' && /^〒\s*\d/u.test(line)) {
      const postal = readPostalCode(line)
      if (postal) postalCodes.add(postal)
    }
    const hits = labelHits(line, section)
    hits.forEach((hit, index) => {
      if (!hit.read) return
      const value = line.slice(hit.end, hits[index + 1]?.start ?? line.length).replace(/^[\s:|]+/u, '').trim()
      const key = hit.field.key
      if (key === 'ownerPostalCode' || key === 'ownerAddress') {
        const postal = readPostalCode(value)
        if (postal) postalCodes.add(postal)
        if (key === 'ownerPostalCode') return
        // An address box may hold only the postal code, with the address on the next line.
        const next = lines[lineIndex + 1]
        const text = value.replace(POSTAL, '').trim() || (next && !labelHits(next, section).length ? next : '')
        const address = readAddress(text)
        if (address) addresses.set(JSON.stringify(address), address)
        return
      }
      add(key, readers[key](value))
    })
  })

  const details: Pick<CertificateDetails, keyof LabeledValues | 'ownerAddress'> = {}
  for (const [key, candidates] of values) {
    if (candidates.size === 1) (details as Record<string, string>)[key] = [...candidates][0]
  }
  const ownerAddress: CertificateAddress = {
    ...(postalCodes.size === 1 ? { postalCode: [...postalCodes][0] } : {}),
    ...(addresses.size === 1 ? [...addresses.values()][0] : {}),
  }
  if (Object.keys(ownerAddress).length) details.ownerAddress = ownerAddress
  return details
}
