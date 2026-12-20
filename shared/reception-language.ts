export type ReceptionLocale = 'ja' | 'en'

export function receptionTranslator(locale: ReceptionLocale) {
  return (japanese: string, english: string) => locale === 'en' ? english : japanese
}

// Keep a single field key for the API, but name every dog with a missing answer.
export function dogGapLabels(perDog: Map<string, string>[], locale: ReceptionLocale) {
  const labels = new Map<string, string>()
  const t = receptionTranslator(locale)
  perDog.forEach((fields, index) => {
    const prefix = perDog.length > 1 ? t(`${index + 1}頭目の`, `Dog ${index + 1} `) : ''
    for (const [key, label] of fields) {
      const previous = labels.get(key)
      labels.set(key, (previous ? previous + t('、', ', ') : '') + prefix + label)
    }
  })
  return labels
}

export function receptionAmount(amount: number, locale: ReceptionLocale) {
  return locale === 'en' ? `¥${amount.toLocaleString('en')}` : `${amount.toLocaleString('ja-JP')}円`
}

export function receptionDogCount(count: number, locale: ReceptionLocale) {
  return locale === 'en' ? `${count} ${count === 1 ? 'dog' : 'dogs'}` : `${count}頭`
}

export function keepDogLabel(names: string[], index: number, locale: ReceptionLocale) {
  const t = receptionTranslator(locale)
  const name = names[index]?.trim()
  const position = t(`${index + 1}頭目`, `dog ${index + 1}`)
  const label = !name ? position : names.some((other, i) => i !== index && other.trim() === name) ? `${name} (${position})` : name
  return t(`${label}を残す`, `Keep ${label}`)
}

export function receptionCourse(course: { dogCount: number; title: string; note: string; period: 'day' | 'evening'; mealVoucherAmount: number }, locale: ReceptionLocale) {
  if (locale === 'ja') return course
  const evening = course.period === 'evening'
  const admission = evening ? 'Evening admission (after 3 p.m.)' : 'All-day admission'
  return {
    title: receptionDogCount(course.dogCount, locale) + (evening ? ' (evening)' : ''),
    note: course.mealVoucherAmount ? `${admission} + ${receptionAmount(course.mealVoucherAmount, locale)} food and drink voucher` : admission,
  }
}

const englishRules: Record<string, { title: string; detail: string }> = {
  vaccination: { title: 'My dog has a valid combination vaccination certificate', detail: 'Please show the certificate to staff.' },
  health: { title: 'My dog is healthy today', detail: 'My dog has no signs of skin disease or a contagious illness.' },
  supervision: { title: 'I will supervise my dog at all times', detail: 'If an incident occurs, the people involved are responsible for resolving it.' },
  manners: { title: 'I agree to follow the dog park rules', detail: 'Please manage barking and follow the rules on what you may bring into the park.' },
}

export function receptionRule(rule: { id: string; title: string; detail: string }, locale: ReceptionLocale) {
  return locale === 'en' && Object.hasOwn(englishRules, rule.id) ? englishRules[rule.id] : rule
}

const englishFields: Record<string, string> = {
  ふりがな: 'Name in kana',
  フリガナ: 'Name in kana',
  電話番号: 'Phone number',
  ご連絡先: 'Phone number',
  メール: 'Email',
  メールアドレス: 'Email',
  住所: 'Address',
  ご住所: 'Address',
  生年月日: 'Date of birth',
  誕生日: 'Date of birth',
  愛犬のお名前: 'Dog’s name',
  愛犬名: 'Dog’s name',
  性別: 'Sex',
  男性: 'Male',
  女性: 'Female',
  その他: 'Other',
  備考: 'Notes',
  証明書: 'Certificate',
  接種証明書: 'Vaccination certificate',
  ワクチン接種証明書: 'Vaccination certificate',
}

export function receptionFieldLabel(label: string, locale: ReceptionLocale) {
  return locale === 'en' && Object.hasOwn(englishFields, label) ? englishFields[label] : label
}
