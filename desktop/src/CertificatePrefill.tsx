import { useRef, useState } from 'react'
import { receptionTranslator, type ReceptionLocale } from '../../shared/reception-language'
import type { CertificateDetails, CredentialDates, VaccineCertificateType } from './api'
import CredentialPhoto, { type CredentialEdits } from './CredentialPhoto'
import { matchesCertificateName } from './receptionForm'

export function vaccinationType(kind: string): VaccineCertificateType | undefined {
  return kind === 'rabies' || kind === 'combination_vaccination' ? kind : undefined
}

export function certificateTitle(kind: string, locale: ReceptionLocale) {
  const t = receptionTranslator(locale)
  switch (kind) {
    case 'rabies': return t('狂犬病予防接種証明書', 'Rabies vaccination certificate')
    case 'combination_vaccination': return t('混合ワクチン接種証明書', 'Combination vaccination certificate')
    default: return t('ワクチン接種証明書', 'Vaccination certificate')
  }
}

export interface CertificatePrefillFields {
  ownerNameKana: boolean
  ownerBirthDate: boolean
  ownerPhone: boolean
  ownerAddress: boolean
  dogSex: boolean
}

export type ApplyCertificate = (dogIndex: number, dates: CredentialEdits, scan: CredentialDates, photo: File | null) => void

/**
 * 受付の最初に接種証明書を読み取る。2頭で来たお客さまは証明書も2枚あるので、
 * 1頭ずつ別の欄で読み取り、どちらの結果も他方を消さずに残す。
 */
export default function CertificatePrefill({ dogNames, ownerName, locale, fields, onApply, onBusyChange }: {
  dogNames: string[]
  ownerName: string
  locale: ReceptionLocale
  fields: CertificatePrefillFields
  onApply: ApplyCertificate
  onBusyChange: (dogIndex: number, busy: boolean) => void
}) {
  const t = receptionTranslator(locale)
  const [open, setOpen] = useState(false)
  const [applied, setApplied] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const close = () => {
    setOpen(false)
    window.requestAnimationFrame(() => trigger.current?.focus())
  }

  return <section className="credential-prefill" aria-label={t('接種証明書から入力', 'Fill in details from a certificate')}>
    {!open ? <button type="button" className="back-button" ref={trigger} onClick={() => { setApplied(false); setOpen(true) }}>
      {t(applied ? '別の証明書を読み取る' : '接種証明書を先に読み取る', applied ? 'Scan another certificate' : 'Scan a vaccination certificate first')}
    </button> : <fieldset className="credential-section">
      <legend>{t('接種証明書を先に読み取る', 'Scan a vaccination certificate first')}</legend>
      <p>{t('狂犬病・混合ワクチンの接種証明書から、氏名・住所・電話番号・犬種・性別・生年月日を空欄に自動入力します。読み取り後に証明書の日付と入力内容を確認してください。', 'A rabies or combination vaccine certificate can fill in blank names, address, phone number, breed, sex and birth dates. Check the dates and details after scanning.')}</p>
      {dogNames.map((name, index) => <DogCertificateScan key={index} index={index} dogName={name} dogCount={dogNames.length} ownerName={ownerName}
        locale={locale} fields={fields} onBusyChange={busy => onBusyChange(index, busy)}
        onApply={(dates, scan, photo) => { onApply(index, dates, scan, photo); setApplied(true) }} />)}
      <div className="certificate-prefill-actions">
        <button type="button" className="back-button" onClick={close}>{t('閉じる', 'Close')}</button>
      </div>
    </fieldset>}
    {!open && applied && <p role="status">{t('読み取った内容を反映しました。入力欄をご確認ください。', 'Scanned details applied. Review the fields before continuing.')}</p>}
  </section>
}

function DogCertificateScan({ index, dogName, dogCount, ownerName, locale, fields, onApply, onBusyChange }: {
  index: number
  dogName: string
  dogCount: number
  ownerName: string
  locale: ReceptionLocale
  fields: CertificatePrefillFields
  onApply: (dates: CredentialEdits, scan: CredentialDates, photo: File | null) => void
  onBusyChange: (busy: boolean) => void
}) {
  const t = receptionTranslator(locale)
  const [busy, setBusy] = useState(false)
  const [added, setAdded] = useState(false)
  const [dates, setDates] = useState<CredentialEdits>({})
  const [scan, setScan] = useState<CredentialDates | null>(null)
  const [photo, setPhoto] = useState<File | null>(null)
  const details: CertificateDetails = scan?.details ?? {}
  const ownerMatches = matchesCertificateName(ownerName, details.ownerName)
  const dogMatches = matchesCertificateName(dogName, details.dogName)
  const address = details.ownerAddress
  const suggestions = [
    { label: t('飼い主のお名前', 'Owner name'), value: ownerMatches && details.ownerName },
    { label: t('ふりがな', 'Name in kana'), value: ownerMatches && fields.ownerNameKana && details.ownerNameKana },
    { label: t('飼い主の生年月日', 'Owner date of birth'), value: ownerMatches && fields.ownerBirthDate && details.ownerBirthDate },
    { label: t('電話番号', 'Phone number'), value: ownerMatches && fields.ownerPhone && details.ownerPhone },
    { label: t('住所', 'Address'), value: ownerMatches && fields.ownerAddress && address && [address.postalCode, address.state, address.city, address.address1, address.address2].filter(Boolean).join(' ') },
    { label: t('愛犬のお名前', 'Dog name'), value: dogMatches && details.dogName },
    { label: t('犬種', 'Breed'), value: dogMatches && details.dogBreed },
    { label: t('愛犬の性別', 'Dog sex'), value: dogMatches && fields.dogSex && details.dogSex && (details.dogSex === 'male' ? t('オス', 'Male') : t('メス', 'Female')) },
    { label: t('愛犬の誕生日', 'Dog date of birth'), value: dogMatches && details.dogBirthDate },
  ].filter(item => item.value)
  const position = t(`${index + 1}頭目`, `Dog ${index + 1}`)
  const title = dogCount > 1 ? t(`${dogName || position}の接種証明書`, `Certificate for ${dogName || position}`) : t('接種証明書', 'Vaccination certificate')

  const read = (result: CredentialDates | null, file: File | null) => {
    setScan(result)
    setPhoto(file)
    setAdded(false)
    if (!result || (!result.expiresOn && !result.details) || result.issue?.code === 'notCertificate'
      || !matchesCertificateName(ownerName, result.details?.ownerName)
      || !matchesCertificateName(dogName, result.details?.dogName)) return
    onApply({ issuedOn: result.issuedOn, expiresOn: result.expiresOn }, result, file)
    if (result.expiresOn) setAdded(true)
  }

  return <div className="credential-card">
    {dogCount > 1 && <strong>{title}</strong>}
    {added ? <button type="button" className="back-button" onClick={() => {
      setAdded(false); setDates({}); setPhoto(null); setScan(null)
    }}>{t('別の証明書を読み取る', 'Scan another certificate')}</button> : <CredentialPhoto label={title} locale={locale} dates={dates} disabled={false}
      includeDetails allowManual={false} onRead={read} onChange={changes => setDates(current => ({ ...current, ...changes }))}
      onBusyChange={value => { setBusy(value); onBusyChange(value) }} />}
    {!added && scan?.vaccineType && <strong>{certificateTitle(scan.vaccineType, locale)}</strong>}
    {!ownerMatches && <p role="status">{t('証明書の飼い主名が入力欄と異なります。原本を確認してください。', 'The owner name on the certificate differs from the entered name. Check the original.')}</p>}
    {!dogMatches && <p role="status">{dogCount > 1
      ? t(`証明書の犬の名前が${position}と異なります。別の愛犬の欄で読み取ってください。`, `The dog name on the certificate differs from dog ${index + 1}. Scan it under the other dog.`)
      : t('証明書の犬の名前が愛犬のお名前と異なります。原本を確認してください。', 'The dog name on the certificate differs from the dog’s name. Check the original.')}</p>}
    {ownerMatches && dogMatches && suggestions.length > 0 && <dl className="certificate-prefill-values">{suggestions.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
    {added && ownerMatches && dogMatches && <p role="status">{t('証明書を追加しました。下の確認欄で日付と原本を照らし合わせてください。', 'Certificate added. Compare the dates below with the original.')}</p>}
    {!added && scan && scan.issue?.code !== 'notCertificate' && ownerMatches && dogMatches && dates.expiresOn && <button type="button" className="primary-button" disabled={busy} onClick={() => {
      onApply(dates, scan, photo)
      setAdded(true)
    }}>{t('修正した日付で証明書を追加する', 'Add certificate with corrected dates')}</button>}
  </div>
}
