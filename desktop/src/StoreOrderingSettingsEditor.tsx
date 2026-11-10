import { useEffect, useState, type FormEvent } from 'react'
import { getStoreOrderingSettings, putStoreOrderingSettings, type OrderingInterval } from './api'

const days = ['月', '火', '水', '木', '金', '土', '日']
const format = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
function parseTime(value: string, end: boolean): number | null {
  if (!/^\d{2}:\d{2}$/u.test(value)) return null
  const [hour, minute] = value.split(':').map(Number)
  if (minute > 59 || hour > 24 || (hour === 24 && (!end || minute !== 0))) return null
  return hour * 60 + minute
}
type Row = { weekday: number; start: string; end: string }

export default function StoreOrderingSettingsEditor({ storeId }: { storeId: string }) {
  const [rows, setRows] = useState<Row[]>([])
  const [timezone, setTimezone] = useState('Asia/Tokyo')
  const [paused, setPaused] = useState(true)
  const [revision, setRevision] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    let live = true
    getStoreOrderingSettings(storeId).then(settings => {
      if (!live) return
      if (settings) {
        setRows(settings.intervals.map(item => ({ weekday: item.weekday, start: format(item.start_minute), end: format(item.end_minute) })))
        setTimezone(settings.timezone); setPaused(settings.paused); setRevision(settings.revision)
      }
      setLoaded(true)
    }).catch(cause => { if (live) setError(cause instanceof Error ? cause.message : '受付設定を取得できませんでした。') })
    return () => { live = false }
  }, [storeId])

  const save = async (event: FormEvent) => {
    event.preventDefault(); setError(null); setMessage(null)
    const intervals: OrderingInterval[] = []
    for (const row of rows) {
      const start = parseTime(row.start, false), end = parseTime(row.end, true)
      if (start === null || end === null || start >= end) { setError('時間を 00:00〜24:00 で入力し、終了を開始より後にしてください。日付をまたぐ場合は曜日ごとに分けてください。'); return }
      intervals.push({ weekday: row.weekday, start_minute: start, end_minute: end })
    }
    setBusy(true)
    try {
      const saved = await putStoreOrderingSettings(storeId, { paused, timezone, intervals, expected_revision: revision })
      setRevision(saved.revision); setMessage('受付設定を保存しました。')
    } catch (cause) { setError(cause instanceof Error ? `${cause.message} 設定が更新されている場合は画面を開き直してください。` : '受付設定を保存できませんでした。') }
    finally { setBusy(false) }
  }

  return <section className="ordering-settings-editor" aria-label="店舗の注文受付設定">
    <h2>店舗の注文受付</h2>
    {!loaded && !error && <p>設定を読み込んでいます。</p>}
    {loaded && <form onSubmit={event => void save(event)}>
      {revision === 0 && <p>受付設定は未登録です。新しい QR からの注文は設定を保存するまで受け付けません。</p>}
      <label><input type="checkbox" checked={paused} onChange={event => setPaused(event.target.checked)} />注文受付を一時停止する</label>
      <label>タイムゾーン<input value={timezone} onChange={event => setTimezone(event.target.value)} required /></label>
      <p>受付時間を曜日ごとに設定してください。設定のない曜日は受付しません。日付をまたぐ時間は翌日に分けてください。</p>
      {rows.map((row, index) => <div className="ordering-hours-row" key={index}>
        <label>曜日<select value={row.weekday} onChange={event => setRows(items => items.map((item, i) => i === index ? { ...item, weekday: Number(event.target.value) } : item))}>{days.map((day, i) => <option key={day} value={i}>{day}</option>)}</select></label>
        <label>開始<input aria-label={`開始 ${index + 1}`} value={row.start} placeholder="09:00" onChange={event => setRows(items => items.map((item, i) => i === index ? { ...item, start: event.target.value } : item))} required /></label>
        <label>終了<input aria-label={`終了 ${index + 1}`} value={row.end} placeholder="18:00" onChange={event => setRows(items => items.map((item, i) => i === index ? { ...item, end: event.target.value } : item))} required /></label>
        <button type="button" onClick={() => setRows(items => items.filter((_, i) => i !== index))}>この時間を削除</button>
      </div>)}
      <button type="button" onClick={() => setRows(items => [...items, { weekday: 0, start: '', end: '' }])}>受付時間を追加</button>
      <button type="submit" disabled={busy}>受付設定を保存</button>
    </form>}
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
  </section>
}
