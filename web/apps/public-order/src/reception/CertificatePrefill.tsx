import { useRef, useState, type ChangeEvent } from 'react'
import { receptionTranslator, type ReceptionLocale } from '../../../../../shared/reception-language'
import type { CertificateDetails } from './certificate-details'
import type { CertificatePrefillResult, DogForm } from './form'

type ScanStatus = 'idle' | 'reading' | 'invalidFile' | 'failed' | 'wrongCertificate' | 'completed'

const MAX_PHOTO_BYTES = 15 * 1024 * 1024

export function CertificatePrefill({ dogs, locale, result, readPhoto, onRead }: {
  dogs: DogForm[]
  locale: ReceptionLocale
  result?: CertificatePrefillResult
  readPhoto: (file: File) => Promise<CertificateDetails>
  onRead: (dogIndex: number, details: CertificateDetails) => void
}) {
  const [scan, setScan] = useState<ScanStatus>('idle')
  const [dogIndex, setDogIndex] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const t = receptionTranslator(locale)

  async function selectPhoto(event: ChangeEvent<HTMLInputElement>) {
    const fileInput = event.currentTarget
    const file = fileInput.files?.[0]
    fileInput.value = ''
    if (!file) return
    if (!file.size || file.size > MAX_PHOTO_BYTES || (file.type && !file.type.startsWith('image/'))) {
      setScan('invalidFile')
      return
    }
    setScan('reading')
    try {
      const details = await readPhoto(file)
      // Leaving the step or choosing a different number of dogs replaces this input.
      if (input.current !== fileInput) return
      if (details.rabiesOnly) {
        setScan('wrongCertificate')
        return
      }
      onRead(dogIndex, details)
      setScan('completed')
    } catch {
      if (input.current === fileInput) setScan('failed')
    }
  }

  const sex = result?.dog.sex
  const sexLabel = sex ? (sex === 'male' ? t('オス', 'Male') : t('メス', 'Female')) : undefined
  const owner = result?.owner
  const address = [owner?.postalCode && `〒${owner.postalCode}`, owner?.state, owner?.city, owner?.address1, owner?.address2].filter(Boolean).join(' ')
  const applied = [
    [t('お客さまのお名前', 'Your name'), owner?.name],
    [t('ふりがな', 'Name in kana'), owner?.nameKana],
    [t('お客さまの生年月日', 'Your date of birth'), owner?.birthDate],
    [t('電話番号', 'Phone number'), owner?.phone],
    [t('住所', 'Address'), address || undefined],
    [t('愛犬のお名前', 'Dog’s name'), result?.dog.name],
    [t('犬種', 'Breed'), result?.dog.breed],
    [t('愛犬の性別', 'Dog’s sex'), sexLabel],
    [t('愛犬の誕生日', 'Dog’s date of birth'), result?.dog.birthDate],
    [t('愛犬の年齢', 'Dog’s age'), result?.dog.ageYears],
  ].filter(([, value]) => value !== undefined)

  return (
    <section className="rc-certificate" aria-labelledby="rc-certificate-title">
      <div className="rc-certificate-intro">
        <h2 id="rc-certificate-title">{t('混合ワクチンの接種証明書から入力する', 'Fill in details from a combination vaccine certificate')}</h2>
        <p>{t(
          '写真を読み取り、名前や住所、電話番号、生年月日、犬種、性別を空欄に自動入力します。',
          'The photo can fill in blank fields for names, address, phone number, birth dates, breed and sex.',
        )}</p>
      </div>
      <div className="rc-certificate-controls">
        {dogs.length > 1 && <label className="rc-field">
          <span>{t('証明書の対象', 'Dog on the certificate')}</span>
          <select value={dogIndex} disabled={scan === 'reading'} onChange={event => {
            setDogIndex(Number(event.target.value))
            setScan('idle')
          }}>
            {dogs.map((entry, index) => (
              <option value={index} key={index}>{entry.name.trim() || t(`${index + 1}頭目`, `Dog ${index + 1}`)}</option>
            ))}
          </select>
        </label>}
        <input ref={input} hidden type="file" accept="image/*" disabled={scan === 'reading'} onChange={event => void selectPhoto(event)} />
        <button type="button" className="button button-secondary" disabled={scan === 'reading'} onClick={() => input.current?.click()}>
          {scan === 'idle' || scan === 'reading'
            ? t('証明書の写真を選ぶ', 'Choose a certificate photo')
            : t('別の写真を選ぶ', 'Choose another photo')}
        </button>
      </div>
      {scan === 'reading' && <p role="status">{t('写真を読み取り中…', 'Reading the photo…')}</p>}
      {scan === 'invalidFile' && <p role="alert">{t('15 MB以下の画像を選んでください。', 'Choose an image up to 15 MB.')}</p>}
      {scan === 'failed' && <p role="alert">{t('写真を読み取れませんでした。別の画像を選ぶか、手入力してください。', 'Could not read the photo. Choose another image or enter the details by hand.')}</p>}
      {scan === 'wrongCertificate' && <p role="alert">{t('混合ワクチンの接種証明書の写真を選んでください。', 'Choose a photo of the combination vaccine certificate.')}</p>}
      {scan === 'completed' && result && <>
        {result.nameMismatch && <p role="status">{t('証明書と入力欄で名前が異なる項目をご確認ください。', 'Check the fields whose names differ from the certificate.')}</p>}
        {applied.length > 0 ? <>
          <p role="status">{t('読み取った項目を自動入力しました。入力欄で確認・修正できます。', 'Details filled in automatically. You can review and edit them in the form.')}</p>
          <dl>
            {applied.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
        </> : <p role="status">{t('自動入力できる項目がありませんでした。入力内容をご確認ください。', 'No details could be filled in. Review the form and enter any missing details.')}</p>}
      </>}
    </section>
  )
}
