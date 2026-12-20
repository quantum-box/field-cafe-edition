import { receptionTranslator, type ReceptionLocale } from '../../shared/reception-language'
import { useId, useRef, useState } from 'react'
import { birthDateInput, validBirthDate } from '../../shared/reception-prefill'

export function BirthDateField({ label, value, onChange, locale, required }: {
  label: string; value: string; onChange: (value: string) => void; locale: ReceptionLocale; required: boolean
}) {
  const t = receptionTranslator(locale)
  const id = useId()
  const invalid = Boolean(value && !validBirthDate(value))
  return <div className="field">
    <label htmlFor={id}>{label} {required && <b>{t('必須', 'Required')}</b>}</label>
    <div className="birth-date-row">
      <input id={id} type="text" inputMode="numeric" autoComplete="off" placeholder={t('例 20210403', 'YYYYMMDD')}
        aria-invalid={invalid} aria-describedby={id + '-hint'} value={value.replaceAll('-', '/')}
        onChange={e => onChange(birthDateInput(e.target.value))} />
      <DatePicker label={label} locale={locale} value={value} onChange={onChange} />
    </div>
    <small id={id + '-hint'} className={invalid && value.length >= 8 ? 'birth-date-invalid' : undefined}>
      {invalid && value.length >= 8 ? t('今日までの正しい日付を入力してください。', 'Enter a valid date no later than today.')
        : t('西暦8桁またはカレンダーで入力', 'Enter YYYYMMDD or use the calendar')}
    </small>
  </div>
}

const weekdays = ['日', '月', '火', '水', '木', '金', '土']
const formatDate = (year: number, month: number, day: number) => `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`

export function DatePicker({ value, onChange, label, locale = 'ja' }: {
  value: string
  onChange: (value: string) => void
  label: string
  locale?: ReceptionLocale
}) {
  const t = receptionTranslator(locale)
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [month, setMonth] = useState(() => new Date())
  // 年の欄は打っている途中の文字をそのまま持つ。暦の年で上書きすると、消して打ち直せない。
  const [yearDraft, setYearDraft] = useState<string | null>(null)
  const year = month.getFullYear()
  const monthIndex = month.getMonth()
  const firstDay = new Date(month)
  firstDay.setDate(1)
  const firstWeekday = firstDay.getDay()
  const lastDay = new Date(firstDay)
  lastDay.setMonth(monthIndex + 1, 0)
  const days = lastDay.getDate()

  function shiftMonth(offset: number) {
    const nextMonth = new Date(firstDay)
    nextMonth.setMonth(monthIndex + offset)
    if (nextMonth.getFullYear() >= 1 && nextMonth.getFullYear() <= 9999) { setMonth(nextMonth); setYearDraft(null) }
  }

  function toggleCalendar() {
    if (!open) {
      const selected = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00`) : new Date()
      setMonth(Number.isNaN(selected.getTime()) ? new Date() : selected)
    }
    setYearDraft(null)
    setOpen(!open)
  }

  return <div className="date-picker" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
  }} onKeyDown={(event) => {
    if (event.key === 'Escape') {
      setOpen(false)
      event.currentTarget.querySelector<HTMLButtonElement>('.date-picker-trigger')?.focus()
    }
  }}>
    <button type="button" className="date-picker-trigger" ref={trigger} aria-label={label} aria-expanded={open} aria-controls={id} onClick={toggleCalendar}>
      <span>{value ? value.replaceAll('-', '/') : t('日付を選択', 'Choose date')}</span><span aria-hidden="true">▦</span>
    </button>
    {open && <div className="date-picker-panel" id={id} role="dialog" aria-label={t(`${label}のカレンダー`, `Calendar for ${label}`)}>
      <div className="date-picker-heading">
        <button type="button" aria-label={t('前の月', 'Previous month')} onClick={() => shiftMonth(-1)}>‹</button>
        <label><input aria-label={t('年', 'Year')} type="text" inputMode="numeric" maxLength={4} value={yearDraft ?? String(year)} onFocus={(event) => event.target.select()} onBlur={() => setYearDraft(null)} onChange={(event) => {
          const text = event.target.value.normalize('NFKC').replace(/\D/g, '').slice(0, 4)
          setYearDraft(text)
          const nextYear = Number(text)
          if (nextYear >= 1 && nextYear <= 9999) {
            const nextMonth = new Date(month)
            nextMonth.setDate(1)
            nextMonth.setFullYear(nextYear)
            setMonth(nextMonth)
          }
        }} />{t('年', 'Year')}</label>
        <span aria-live="polite">{t(`${monthIndex + 1}月`, new Intl.DateTimeFormat('en-US', { month: 'long' }).format(firstDay))}</span>
        <button type="button" aria-label={t('次の月', 'Next month')} onClick={() => shiftMonth(1)}>›</button>
      </div>
      <div className="date-picker-days">
        {(locale === 'en' ? ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'] : weekdays).map((day) => <span key={day} aria-hidden="true">{day}</span>)}
        {Array.from({ length: firstWeekday }, (_, index) => <span key={`empty-${index}`} />)}
        {Array.from({ length: days }, (_, index) => {
          const date = formatDate(year, monthIndex, index + 1)
          return <button key={date} type="button" aria-label={t(`${year}年${monthIndex + 1}月${index + 1}日`, date)} aria-pressed={value === date} onClick={() => {
            onChange(date)
            setOpen(false)
            trigger.current?.focus()
          }}>{index + 1}</button>
        })}
      </div>
      <button type="button" className="date-picker-clear" onClick={() => { onChange(''); setOpen(false); trigger.current?.focus() }}>{t('日付をクリア', 'Clear date')}</button>
    </div>}
  </div>
}
