import { useId, useRef, useState } from 'react'

const weekdays = ['日', '月', '火', '水', '木', '金', '土']
const formatDate = (year: number, month: number, day: number) => `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`

export function DatePicker({ value, onChange, label }: {
  value: string
  onChange: (value: string) => void
  label: string
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [month, setMonth] = useState(() => new Date())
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
    if (nextMonth.getFullYear() >= 1 && nextMonth.getFullYear() <= 9999) setMonth(nextMonth)
  }

  function toggleCalendar() {
    if (!open) {
      const selected = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00`) : new Date()
      setMonth(Number.isNaN(selected.getTime()) ? new Date() : selected)
    }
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
      <span>{value ? value.replaceAll('-', '/') : '日付を選択'}</span><span aria-hidden="true">▦</span>
    </button>
    {open && <div className="date-picker-panel" id={id} role="dialog" aria-label={`${label}のカレンダー`}>
      <div className="date-picker-heading">
        <button type="button" aria-label="前の月" onClick={() => shiftMonth(-1)}>‹</button>
        <label><input aria-label="年" type="number" min="1" max="9999" value={year} onChange={(event) => {
          const nextYear = Number(event.target.value)
          if (nextYear >= 1 && nextYear <= 9999) {
            const nextMonth = new Date(month)
            nextMonth.setDate(1)
            nextMonth.setFullYear(nextYear)
            setMonth(nextMonth)
          }
        }} />年</label>
        <span aria-live="polite">{monthIndex + 1}月</span>
        <button type="button" aria-label="次の月" onClick={() => shiftMonth(1)}>›</button>
      </div>
      <div className="date-picker-days">
        {weekdays.map((day) => <span key={day} aria-hidden="true">{day}</span>)}
        {Array.from({ length: firstWeekday }, (_, index) => <span key={`empty-${index}`} />)}
        {Array.from({ length: days }, (_, index) => {
          const date = formatDate(year, monthIndex, index + 1)
          return <button key={date} type="button" aria-label={`${year}年${monthIndex + 1}月${index + 1}日`} aria-pressed={value === date} onClick={() => {
            onChange(date)
            setOpen(false)
            trigger.current?.focus()
          }}>{index + 1}</button>
        })}
      </div>
      <button type="button" className="date-picker-clear" onClick={() => { onChange(''); setOpen(false); trigger.current?.focus() }}>日付をクリア</button>
    </div>}
  </div>
}
