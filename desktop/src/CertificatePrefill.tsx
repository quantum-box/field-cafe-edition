import { useRef, useState } from 'react'
import { receptionTranslator, type ReceptionLocale } from '../../shared/reception-language'
import type { CertificateDetails, CredentialDates, VaccineCertificateType } from './api'
import { ChoiceSelect } from './ChoiceSelect'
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

export default function CertificatePrefill({ dogNames, ownerName, locale, ownerBirthDateEnabled, onApply, onBusyChange }: {
  dogNames: string[]
  ownerName: string
  locale: ReceptionLocale
  ownerBirthDateEnabled: boolean
  onApply: (dogIndex: number, dates: CredentialEdits, scan: CredentialDates) => void
  onBusyChange: (busy: boolean) => void
}) {
  const t = receptionTranslator(locale)
  const [open, setOpen] = useState(false)
  const [applied, setApplied] = useState(false)
  const [dogIndex, setDogIndex] = useState(0)
  const [busy, setBusy] = useState(false)
  const [dates, setDates] = useState<CredentialEdits>({})
  const [scan, setScan] = useState<CredentialDates | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const details: CertificateDetails = scan?.details ?? {}
  const ownerMatches = matchesCertificateName(ownerName, details.ownerName)
  const dogMatches = matchesCertificateName(dogNames[dogIndex] ?? '', details.dogName)
  const suggestions = [
    { label: t('飼い主のお名前', 'Owner name'), value: ownerMatches && details.ownerName },
    { label: t('飼い主の生年月日', 'Owner date of birth'), value: ownerMatches && ownerBirthDateEnabled && details.ownerBirthDate },
    { label: t('愛犬のお名前', 'Dog name'), value: dogMatches && details.dogName },
    { label: t('愛犬の誕生日', 'Dog date of birth'), value: dogMatches && details.dogBirthDate },
  ].filter(item => item.value)
  const dogLabel = t('対象の愛犬', 'Dog covered by this certificate')

  const reset = () => {
    setScan(null)
    setDates({})
  }
  const close = () => {
    setOpen(false)
    reset()
    window.requestAnimationFrame(() => trigger.current?.focus())
  }

  return <section className="credential-prefill" aria-label={t('接種証明書から入力', 'Fill in details from a certificate')}>
    {!open ? <button type="button" className="back-button" ref={trigger} onClick={() => { setApplied(false); setOpen(true) }}>
      {t(applied ? '別の証明書を読み取る' : '接種証明書を先に読み取る', applied ? 'Scan another certificate' : 'Scan a vaccination certificate first')}
    </button> : <fieldset className="credential-section">
      <legend>{t('接種証明書を先に読み取る', 'Scan a vaccination certificate first')}</legend>
      <p>{t('狂犬病・混合ワクチンの接種証明書から、記載されている氏名や生年月日を読み取れます。手入力で進むこともできます。', 'Scan a rabies or combination vaccine certificate to read any names and birth dates shown. You can also enter them yourself.')}</p>
      {dogNames.length > 1 && <div>{dogLabel}<ChoiceSelect label={dogLabel} options={dogNames.map((name, index) => ({ value: String(index), label: name || t(`${index + 1}頭目`, `Dog ${index + 1}`), disabled: busy }))} value={String(dogIndex)} onChange={value => { if (Number(value) !== dogIndex) { setDogIndex(Number(value)); reset() } }} /></div>}
      <CredentialPhoto key={dogIndex} label={t('接種証明書', 'Vaccination certificate')} locale={locale} dates={dates} disabled={false}
        includeDetails allowManual={false} onRead={setScan} onChange={changes => setDates(current => ({ ...current, ...changes }))}
        onBusyChange={value => { setBusy(value); onBusyChange(value) }} />
      {scan?.vaccineType && <strong>{certificateTitle(scan.vaccineType, locale)}</strong>}
      {!ownerMatches && <p role="status">{t('証明書の飼い主名が入力欄と異なります。原本を確認してください。', 'The owner name on the certificate differs from the entered name. Check the original.')}</p>}
      {!dogMatches && <p role="status">{t('証明書の犬の名前が選んだ愛犬と異なります。対象の愛犬を確認してください。', 'The dog name on the certificate differs from the selected dog. Check which dog it covers.')}</p>}
      {suggestions.length > 0 && <dl className="certificate-prefill-values">{suggestions.map(({ label, value }) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>}
      {suggestions.length > 0 && <p className="credential-photo-note">{t('空欄に反映する前に、読み取った内容を原本と照らし合わせてください。', 'Check the scan against the original before filling in the blank fields.')}</p>}
      <div className="certificate-prefill-actions">
        <button type="button" className="back-button" onClick={close}>{t('閉じる', 'Close')}</button>
        {scan && (suggestions.length > 0 || (dogMatches && dates.expiresOn)) && <button type="button" className="primary-button" disabled={busy} onClick={() => { onApply(dogIndex, dates, scan); setApplied(true); close() }}>
          {t('読み取った内容を使う', 'Use scanned details')}
        </button>}
      </div>
    </fieldset>}
    {applied && <p role="status">{t('読み取った内容を反映しました。入力欄をご確認ください。', 'Scanned details applied. Review the fields before continuing.')}</p>}
  </section>
}
