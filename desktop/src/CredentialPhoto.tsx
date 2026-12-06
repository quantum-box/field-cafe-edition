import { receptionTranslator, type ReceptionLocale } from '../../shared/reception-language'
import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { Sparkles } from 'lucide-react'
import { extractCredentialDates, type CredentialDates, type CredentialReadingIssue, type VaccineCertificateType } from './api'
import { DatePicker } from './DatePicker'
import { downscalePhoto } from './photo'

export interface CredentialEdits {
  issuedOn?: string | null
  expiresOn?: string | null
  expiryAbsent?: boolean
  manual?: boolean
}

const receptionDate = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' })

export function anniversary(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return ''
  const next = new Date(`${value}T00:00:00Z`)
  if (Number.isNaN(next.getTime()) || next.toISOString().slice(0, 10) !== value || next.getUTCFullYear() >= 9999) return ''
  const month = next.getUTCMonth()
  next.setUTCFullYear(next.getUTCFullYear() + 1)
  if (next.getUTCMonth() !== month) next.setUTCDate(0)
  return next.toISOString().slice(0, 10)
}

export default function CredentialPhoto({ label, dates, disabled, onChange, onBusyChange, onRead, onPhoto, initialPhoto, includeDetails = false, allowManual = true, expectedType, locale = 'ja' }: {
  label: string
  locale?: ReceptionLocale
  dates: CredentialEdits
  disabled: boolean
  onChange: (dates: CredentialEdits) => void
  onBusyChange: (busy: boolean) => void
  onRead?: (result: CredentialDates | null) => void
  onPhoto?: (photo: File) => void
  /** 先に読み取った証明書の写真。同じ証明書をもう一度撮らずに見比べられるようにする。 */
  initialPhoto?: File
  includeDetails?: boolean
  allowManual?: boolean
  expectedType?: VaccineCertificateType
}) {
  const t = receptionTranslator(locale)
  const [photo, setPhoto] = useState<File | null>(initialPhoto ?? null)
  const [preview, setPreview] = useState('')
  const [reading, setReading] = useState(false)
  const [error, setError] = useState('')
  const [typeMismatch, setTypeMismatch] = useState(false)
  const [issue, setIssue] = useState<CredentialReadingIssue | null>(null)
  const expiryAbsent = dates.expiryAbsent ?? false
  const manual = dates.manual ?? false
  const expiresOn = dates.expiresOn
  const expired = expiresOn && expiresOn < receptionDate.format(new Date())
  const request = useRef<AbortController | null>(null)
  const callbacks = useRef({ onChange, onBusyChange, onRead })
  callbacks.current = { onChange, onBusyChange, onRead }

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
    onPhoto?.(file)
    setError('')
    setTypeMismatch(false)
    setIssue(null)
    setReading(true)
    onBusyChange(true)
    onRead?.(null)
    onChange({ issuedOn: null, expiresOn: null, expiryAbsent: false })
    try {
      const upload = await downscalePhoto(file)
      if (controller.signal.aborted) return
      // Leave room for Lambda's base64-encoded request envelope.
      if (upload.size > 4 * 1024 * 1024) throw new Error('写真を小さくできませんでした。4MB以下の写真を選ぶか、解像度を下げて撮り直してください。')
      const result = await extractCredentialDates(upload, controller.signal, includeDetails)
      if (controller.signal.aborted) return
      const { issue, issuedOn, expiresOn, expiryAbsent, vaccineType } = result
      if (expectedType && vaccineType && vaccineType !== expectedType) {
        setTypeMismatch(true)
        return
      }
      callbacks.current.onChange({ issuedOn, expiresOn, expiryAbsent })
      callbacks.current.onRead?.(result)
      setIssue(issue ?? (expiresOn ? null : { code: 'expiryUnreadable' }))
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '写真を読み取れませんでした。')
    } finally {
      if (!controller.signal.aborted) {
        setReading(false)
        callbacks.current.onBusyChange(false)
      }
    }
  }

  const issueMessage = issue?.code === 'notCertificate'
    ? t('写真をワクチン接種証明書として確認できませんでした。', 'The photo could not be verified as a vaccination certificate.')
    : issue?.code === 'vaccinationDateUnreadable'
      ? t('接種日を読み取れず、有効期限を算出できませんでした。', 'The vaccination date was unreadable, so the expiry date could not be calculated.')
      : t('有効期限を確定できませんでした。', 'The expiry date could not be confirmed.')
  const localizedReason = locale === 'en' ? issue?.reasonEn : issue?.reasonJa
  const reasonLocale = localizedReason ? locale : locale === 'en' ? 'ja' : 'en'
  const reason = localizedReason || (reasonLocale === 'en' ? issue?.reasonEn : issue?.reasonJa)

  return <div className="credential-photo">
    {allowManual && <div className="credential-input-method" role="group" aria-label={t(`${label}の入力方法`, `${label} input method`)}>
      <button type="button" aria-pressed={!manual} disabled={reading || disabled}
        onClick={() => {
          if (!manual) return
          setPhoto(null)
          setPreview('')
          setError('')
          setTypeMismatch(false)
          setIssue(null)
          onChange({ manual: false, issuedOn: null, expiresOn: null, expiryAbsent: false })
        }}>{t('写真で読み取る', 'Scan a photo')}</button>
      <button type="button" aria-pressed={manual} disabled={disabled}
        onClick={() => {
          if (manual) return
          request.current?.abort()
          setReading(false)
          onBusyChange(false)
          setError('')
          setTypeMismatch(false)
          setIssue(null)
          onRead?.(null)
          onChange({ manual: true })
        }}>{t('手入力する', 'Enter dates manually')}</button>
    </div>}
    {!manual && <label className={`credential-photo-pick${reading || disabled ? ' is-disabled' : ''}`}>
      <span aria-hidden="true">＋</span>
      <strong>{reading ? t('AIで日付を読み取り中…', 'Reading dates…') : photo ? t('写真を撮り直す', 'Retake photo') : t('証明書を撮影する', 'Take a photo of the certificate')}</strong>
      <small>{t('写真を選択することもできます', 'You can also choose an existing photo')}</small>
      <input aria-label={t(`${label}の写真`, `${label} photo`)} type="file" accept="image/jpeg,image/png,image/webp,image/heic" capture="environment" disabled={reading || disabled} onChange={choose} />
    </label>}
    {!manual && preview && <img className="credential-photo-preview" src={preview} alt={t(`${label}の写真`, `${label} photo`)} />}
    {reading && <p role="status">{t('接種日と有効期限を確認しています。', 'Reading the vaccination and expiry dates.')}</p>}
    {error && <p className="step-error" role="alert">{locale === 'ja' ? error : 'Could not read the dates from the photo. Try another photo or enter the dates manually.'}</p>}
    {typeMismatch && <p className="step-error" role="alert">{t('読み取った接種証明書の種類が登録内容と異なります。同じ種類の証明書を選んでください。', 'The scan shows a different type of vaccination. Choose a certificate of the same type.')}</p>}
    {issue && <div className="credential-reading-issue step-error" role="alert">
      <strong><Sparkles size={16} aria-hidden="true" />{t('AI の読み取り結果', 'AI scan result')}</strong>
      <p>{issueMessage}</p>
      {reason && <p lang={reasonLocale}>{reason}</p>}
      <p>{allowManual
        ? t('証明書全体が写るように撮り直すか、原本を見て日付を手入力してください。', 'Retake the photo with the whole certificate visible, or enter the dates from the original certificate.')
        : t('証明書全体が写るように撮り直してください。確認事項の画面で日付を手入力することもできます。', 'Retake the photo with the entire certificate visible. You can also enter the dates at the certificate review.')}</p>
    </div>}
    {!reading && expired && <div className="credential-reading-issue step-error" role="alert">
      <strong>{t('証明書の有効期限が切れています', 'The certificate has expired')}</strong>
      <p>{t(`有効期限は ${expiresOn.replaceAll('-', '/')} です。有効期限内の証明書をご用意ください。`, `The expiry date was ${expiresOn}. Please provide a current certificate.`)}</p>
    </div>}
    {(manual || photo || dates.issuedOn || dates.expiresOn) && !reading && <div className="credential-photo-review">
      <p>{manual ? t('証明書を見ながら日付を入力してください。入力後はそのまま受付を進められます。スタッフが後から確認・修正します。', 'Enter the dates on the certificate. You can continue once the dates are entered. Staff will verify them.') : t('読み取った日付を確認してください。', 'Review the dates read from the photo.')}</p>
      <div className="credential-date-fields">
        <label>{t('接種日', 'Vaccination date')}{manual
          ? <input className="credential-manual-date" type="date" aria-label={t(`${label}の接種日`, `${label} vaccination date`)} disabled={disabled} value={dates.issuedOn ?? ''} onChange={event => onChange({ issuedOn: event.target.value || null, ...(expiryAbsent ? { expiresOn: anniversary(event.target.value) || null } : {}) })} />
          : <DatePicker locale={locale} label={t(`${label}の接種日`, `${label} vaccination date`)} value={dates.issuedOn ?? ''} onChange={value => onChange({ issuedOn: value || null, ...(expiryAbsent ? { expiresOn: anniversary(value) || null } : {}) })} />}</label>
        <label>{t('有効期限', 'Expiry date')}{manual
          ? <input className="credential-manual-date" type="date" aria-label={t(`${label}の有効期限`, `${label} expiry date`)} disabled={disabled} value={dates.expiresOn ?? ''} onChange={event => onChange({ expiresOn: event.target.value || null, expiryAbsent: false })} />
          : <DatePicker locale={locale} label={t(`${label}の有効期限`, `${label} expiry date`)} value={dates.expiresOn ?? ''} onChange={value => onChange({ expiresOn: value || null, expiryAbsent: false })} />}</label>
      </div>
      <label className="credential-no-expiry"><input type="checkbox" checked={expiryAbsent} disabled={disabled} onChange={event => {
        onChange({ expiryAbsent: event.target.checked, expiresOn: event.target.checked ? anniversary(dates.issuedOn ?? '') || null : null })
      }} />{t('証明書に有効期限の記載がない', 'The certificate has no expiry date')}</label>
      {expiryAbsent && <p className="credential-photo-note">{t('接種日から1年間を有効期間として設定します。', 'The expiry date is set to one year from the vaccination date.')}</p>}
    </div>}
  </div>
}
