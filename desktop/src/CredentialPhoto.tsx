import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { extractCredentialDates } from './api'
import { DatePicker } from './DatePicker'
import { downscalePhoto } from './photo'

interface Dates {
  issuedOn?: string | null
  expiresOn?: string | null
  expiryAbsent?: boolean
  manual?: boolean
}

export function anniversary(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return ''
  const next = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(next.getTime()) || next.toISOString().slice(0, 10) !== value || next.getUTCFullYear() >= 9999) return ''
  const month = next.getUTCMonth()
  next.setUTCFullYear(next.getUTCFullYear() + 1)
  if (next.getUTCMonth() !== month) next.setUTCDate(0)
  return next.toISOString().slice(0, 10)
}

export default function CredentialPhoto({ label, dates, disabled, onChange, onBusyChange }: {
  label: string
  dates: Dates
  disabled: boolean
  onChange: (dates: Dates) => void
  onBusyChange: (busy: boolean) => void
}) {
  const [photo, setPhoto] = useState<File | null>(null)
  const [preview, setPreview] = useState('')
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const expiryAbsent = dates.expiryAbsent ?? false
  const manual = dates.manual ?? false
  const request = useRef<AbortController | null>(null)
  const callbacks = useRef({ onChange, onBusyChange })
  callbacks.current = { onChange, onBusyChange }

  useEffect(() => () => {
    request.current?.abort()
    callbacks.current.onBusyChange(false)
  }, [])

  useEffect(() => {
    if (!photo || typeof URL.createObjectURL !== 'function') return
    const url = URL.createObjectURL(photo)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [photo])

  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setPhoto(file)
    setError('')
    setReading(true)
    onBusyChange(true)
    onChange({ issuedOn: null, expiresOn: null, expiryAbsent: false })
    try {
      const upload = await downscalePhoto(file)
      if (controller.signal.aborted) return
      // Leave room for Lambda's base64-encoded request envelope.
      if (upload.size > 4 * 1024 * 1024) throw new Error('写真を小さくできませんでした。4MB以下の写真を選ぶか、解像度を下げて撮り直してください。')
      const result = await extractCredentialDates(upload, controller.signal)
      if (controller.signal.aborted) return
      callbacks.current.onChange(result)
      if (!result.expiresOn) setError('有効期限を確定できませんでした。写真を撮り直すか、日付を確認して入力してください。')
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '写真を読み取れませんでした。')
    } finally {
      if (!controller.signal.aborted) {
        setReading(false)
        callbacks.current.onBusyChange(false)
      }
    }
  }

  return <div className="credential-photo">
    <div className="credential-input-method" role="group" aria-label={`${label}の入力方法`}>
      <button type="button" aria-pressed={!manual} disabled={reading || disabled}
        onClick={() => {
          if (!manual) return
          setPhoto(null)
          setPreview('')
          setError('')
          onChange({ manual: false, issuedOn: null, expiresOn: null, expiryAbsent: false })
        }}>写真で読み取る</button>
      <button type="button" aria-pressed={manual} disabled={disabled}
        onClick={() => {
          if (manual) return
          request.current?.abort()
          setReading(false)
          onBusyChange(false)
          setError('')
          onChange({ manual: true })
        }}>手入力する</button>
    </div>
    {!manual && <label className={`credential-photo-pick${reading || disabled ? ' is-disabled' : ''}`}>
      <span aria-hidden="true">＋</span>
      <strong>{reading ? 'AIで日付を読み取り中…' : photo ? '写真を撮り直す' : '証明書を撮影する'}</strong>
      <small>写真を選択することもできます</small>
      <input aria-label={`${label}の写真`} type="file" accept="image/jpeg,image/png,image/webp,image/heic" capture="environment" disabled={reading || disabled} onChange={choose} />
    </label>}
    {!manual && preview && <img className="credential-photo-preview" src={preview} alt={`${label}の写真`} />}
    {reading && <p role="status">接種日と有効期限を確認しています。</p>}
    {error && <p className="step-error" role="alert">{error}</p>}
    {(manual || photo || dates.issuedOn || dates.expiresOn) && !reading && <div className="credential-photo-review">
      <p>{manual ? '証明書を見ながら日付を入力してください。入力後はそのまま受付を進められます。スタッフが後から確認・修正します。' : '読み取った日付を確認してください。'}</p>
      <div className="credential-date-fields">
        <label>接種日{manual
          ? <input className="credential-manual-date" type="date" aria-label={`${label}の接種日`} disabled={disabled} value={dates.issuedOn ?? ''} onChange={event => onChange({ issuedOn: event.target.value || null, ...(expiryAbsent ? { expiresOn: anniversary(event.target.value) || null } : {}) })} />
          : <DatePicker label={`${label}の接種日`} value={dates.issuedOn ?? ''} onChange={value => onChange({ issuedOn: value || null, ...(expiryAbsent ? { expiresOn: anniversary(value) || null } : {}) })} />}</label>
        <label>有効期限{manual
          ? <input className="credential-manual-date" type="date" aria-label={`${label}の有効期限`} disabled={disabled} value={dates.expiresOn ?? ''} onChange={event => onChange({ expiresOn: event.target.value || null, expiryAbsent: false })} />
          : <DatePicker label={`${label}の有効期限`} value={dates.expiresOn ?? ''} onChange={value => onChange({ expiresOn: value || null, expiryAbsent: false })} />}</label>
      </div>
      <label className="credential-no-expiry"><input type="checkbox" checked={expiryAbsent} disabled={disabled} onChange={event => {
        onChange({ expiryAbsent: event.target.checked, expiresOn: event.target.checked ? anniversary(dates.issuedOn ?? '') || null : null })
      }} />証明書に有効期限の記載がない</label>
      {expiryAbsent && <p className="credential-photo-note">接種日から1年間を有効期間として設定します。</p>}
    </div>}
  </div>
}
