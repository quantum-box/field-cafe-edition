import { validBirthDate } from '../../../../../shared/reception-prefill'
import type { DogSex } from './contract'

export interface CertificateDetails {
  rabiesOnly?: true
  ownerName?: string
  ownerBirthDate?: string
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
  ownerName: field('(?:' + owner + ')\\s*(?:の\\s*)?(?:' + name + ')|owner(?:\\s*’s|\\s*\'s)?\\s+name'),
  ownerBirthDate: field('(?:' + owner + ')\\s*(?:の\\s*)?(?:' + birthday + ')|owner(?:\\s*’s|\\s*\'s)?\\s+(?:date of birth|birth date|DOB)'),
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
const dogSection = field(dogLabel + '(?:' + japanese('情報', '詳細') + ')|' + englishDogLabel + '(?:details|information)\\b')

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

  const details: CertificateDetails = readDogAttributes(lines)
  for (const key of Object.keys(labels) as (keyof typeof labels)[]) {
    const candidates = new Set<string>()
    for (const line of lines) {
      const prefix = labels[key].exec(line)
      if (!prefix) continue
      const value = line.slice(prefix[0].length).trim()
      const candidate = key.endsWith('Name') ? readName(value) : readBirthDate(value)
      if (candidate) candidates.add(candidate)
    }
    if (candidates.size === 1) details[key] = [...candidates][0]
  }
  return details
}
