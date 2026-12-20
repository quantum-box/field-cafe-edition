export function validDate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}

export function todayInJapan(now = new Date()): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(now)
}

export function validBirthDate(value: string): boolean {
  return validDate(value) && !value.startsWith('0000') && value <= todayInJapan()
}

// 途中の桁も保持し、任意の欄でも入力途中のまま送信しない。
export function birthDateInput(raw: string): string {
  const text = raw.normalize('NFKC').trim()
  const digits = text.replace(/[-/]/g, '')
  if (!/^\d{1,8}$/.test(digits)) return text
  return digits.length === 8 ? digits.replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') : digits
}

export function ageFromBirthDate(birthDate: string, limits: { min: number; max: number }): string {
  if (!validDate(birthDate) || birthDate.startsWith('0000')) return ''
  const today = todayInJapan()
  const years = Number(today.slice(0, 4)) - Number(birthDate.slice(0, 4))
  const age = years - Number(today.slice(5) < birthDate.slice(5))
  return age >= limits.min && age <= limits.max ? String(age) : ''
}

export function matchesCertificateName(entered: string, printed?: string): boolean {
  const normalize = (value: string) => value.normalize('NFKC').replace(/\s/gu, '').toLowerCase()
  return !entered.trim() || !printed || normalize(entered) === normalize(printed)
}
