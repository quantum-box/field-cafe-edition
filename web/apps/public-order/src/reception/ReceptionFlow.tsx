import { ChoiceSelect } from './ChoiceSelect'
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { ageFromBirthDate, birthDateInput, todayInJapan, validBirthDate } from '../../../../../shared/reception-prefill'
import {
  keepDogLabel, receptionAmount, receptionCourse, receptionDogCount, receptionFieldLabel, receptionRule, receptionTranslator,
  type ReceptionLocale,
} from '../../../../../shared/reception-language'
import { addressLines, addressPlaceholder, compactDomesticPhone, countryOptions, HOME_COUNTRY, phonePlaceholder } from '../../../../../shared/international-contact'
import { CertificatePrefill } from './CertificatePrefill'
import type { CertificateDetails } from './certificate-details'
import { mergePostalAddress, type PostalAddressMatch } from '../../../../../shared/postal-address'
import { japanesePostalCode } from './postal-lookup'

import {
  formatExpiry,
  type GuestBox,
  type PreReception,
  type PreReceptionInput,
  type ReceptionForm,
} from './contract'
import {
  EMPTY_OWNER,
  emptyDog,
  prefillFromCertificate,
  toDogInput,
  toOwnerInput,
  toReturningOwnerInput,
  guestGaps,
  validateDog,
  validateDogs,
  validateOwner,
  validateReturningLookup,
  type CertificatePrefillResult,
  type DogForm,
  type OwnerForm,
  type ReturningLookupBy,
} from './form'
import { forgetPreReception, recallPreReception, rememberPreReception } from './storage'

/**
 * 入力欄で Enter を押しても受付を送信させない（日本語変換の確定の Enter を含む）。
 * 送信はボタンを押したときだけ。ボタンにフォーカスがあるときの Enter は止めない。
 */
function blockEnterSubmit(event: KeyboardEvent<HTMLFormElement>) {
  if (event.key === 'Enter' && event.target instanceof HTMLInputElement) event.preventDefault()
}

const STEPS = [
  { short: 'コース', title: '利用コースを選ぶ', help: '一緒に利用する愛犬の頭数を選んでください。' },
  { short: 'お客さま', title: 'お客さま情報', help: '受付に必要な連絡先を入力してください。' },
  { short: '愛犬', title: '愛犬について', help: '本日利用する愛犬の情報を入力してください。' },
  { short: '確認', title: 'ご利用前の確認', help: '安全にご利用いただくため、確認事項にご同意ください。' },
] as const

const ENGLISH_STEPS = [
  { short: 'Pass', title: 'Choose an admission pass', help: 'Choose how many dogs are visiting today.' },
  { short: 'Guest', title: 'Your details', help: 'Enter your contact details for check-in.' },
  { short: 'Dogs', title: 'Your dogs', help: 'Enter the details of the dogs visiting today.' },
  { short: 'Confirm', title: 'Before you visit', help: 'Read and confirm each item before continuing.' },
] as const

interface ReceptionFlowProps {
  tenantId: string
  form: ReceptionForm
  onScanCertificate?: (file: File) => Promise<CertificateDetails>
  onSubmitReception: (input: PreReceptionInput) => Promise<PreReception>
  /** 郵便番号から住所の候補を引く。渡されないときは自動入力をしない。 */
  onLookupPostalCode?: (postalCode: string) => Promise<PostalAddressMatch[]>
}

type PostalStatus = '' | 'searching' | 'filled' | 'choose' | 'missing' | 'error'

interface ReceptionDraft {
  owner: OwnerForm
  dogs: DogForm[]
  certificate?: CertificatePrefillResult
}

/**
 * Dog run pre-reception on the guest's own phone: the same four steps as the
 * terminal, ending in a six-digit code instead of a reception number. The
 * number is issued when the guest types the code into the store's terminal
 * (ADR-0004). Until then nothing about them is in the customer ledger.
 */
export function ReceptionFlow({ tenantId, form, onScanCertificate, onSubmitReception, onLookupPostalCode }: ReceptionFlowProps) {
  const [currentStep, setCurrentStep] = useState(0)
  const [locale, setLocale] = useState<ReceptionLocale>('ja')
  const [returningVisit, setReturningVisit] = useState(false)
  const [returnLookupBy, setReturnLookupBy] = useState<ReturningLookupBy>('phone')
  const [dogCount, setDogCount] = useState<number | null>(null)
  const [reducingDogs, setReducingDogs] = useState(false)
  const [draft, setDraft] = useState<ReceptionDraft>(() => ({ owner: EMPTY_OWNER, dogs: [emptyDog()] }))
  const { owner, dogs } = draft
  const [confirmedRules, setConfirmedRules] = useState<string[]>([])
  const [acceptedConsents, setAcceptedConsents] = useState<string[]>([])
  const [warningKey, setWarningKey] = useState('')
  const [stepError, setStepError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [result, setResult] = useState<PreReception | null>(null)
  const stepHeadingRef = useRef<HTMLHeadingElement>(null)
  const [postalStatus, setPostalStatus] = useState<PostalStatus>('')
  const [postalCandidates, setPostalCandidates] = useState<PostalAddressMatch[]>([])
  const lookedUpPostalCode = useRef<string | null>(null)

  // A code issued earlier today is worth more than a blank form.
  useEffect(() => {
    const remembered = recallPreReception(tenantId)
    if (remembered) setResult(remembered)
    try { if (localStorage.getItem('field-cafe.public-reception-language') === 'en') setLocale('en') } catch { /* Optional preference. */ }
  }, [tenantId])

  const t = receptionTranslator(locale)
  const steps = locale === 'en' ? ENGLISH_STEPS : STEPS
  const setLanguage = (language: ReceptionLocale) => {
    setLocale(language)
    setStepError(null)
    setSubmitError(null)
    try { localStorage.setItem('field-cafe.public-reception-language', language) } catch { /* Optional preference. */ }
  }
  const { limits } = form
  const boxes = form.boxes
  const returnLookupValue = owner[returnLookupBy] ?? ''
  const postalLookupCode = onLookupPostalCode && boxes.address.shown && !returningVisit && (owner.country || HOME_COUNTRY) === HOME_COUNTRY
    ? japanesePostalCode(owner.postalCode)
    : null

  // 郵便番号が7桁そろったら住所を引く。同じ番号は二度引かない（入れ直した住所を上書きしない）。
  useEffect(() => {
    if (!postalLookupCode) {
      lookedUpPostalCode.current = null
      setPostalStatus('')
      setPostalCandidates([])
      return
    }
    if (!onLookupPostalCode || lookedUpPostalCode.current === postalLookupCode) return
    let active = true
    const timer = window.setTimeout(async () => {
      lookedUpPostalCode.current = postalLookupCode
      setPostalStatus('searching')
      setPostalCandidates([])
      try {
        const matches = await onLookupPostalCode(postalLookupCode)
        if (!active) return
        if (matches.length === 1) {
          setDraft(current => ({ ...current, owner: mergePostalAddress(current.owner, matches[0]) }))
          setPostalStatus('filled')
        } else if (matches.length > 1) {
          setPostalCandidates(matches)
          setPostalStatus('choose')
        } else {
          setPostalStatus('missing')
        }
      } catch {
        if (active) setPostalStatus('error')
      }
    }, 400)
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [postalLookupCode, onLookupPostalCode])

  const choosePostalCandidate = (index: number) => {
    const match = postalCandidates[index]
    if (!match) return
    setDraft(current => ({ ...current, owner: mergePostalAddress(current.owner, match) }))
    setPostalCandidates([])
    setPostalStatus('filled')
  }
  const lookupOptions = [
    { value: 'phone', label: t('電話番号', 'Phone number') },
    { value: 'email', label: t('メールアドレス', 'Email address') },
    { value: 'nameKana', label: t('お名前のフリガナ', 'Name in kana') },
  ] as const
  const validateGuest = () => returningVisit
    ? validateReturningLookup(returnLookupBy, returnLookupValue, limits, locale)
    : validateOwner(owner, limits, boxes, locale, true)
  const course = form.courses.find((entry) => entry.dogCount === dogCount) ?? null
  // 店が Field に確認事項を登録していれば、固定の確認事項の代わりにそちらへ同意してもらう。
  // 店頭のスタッフ画面は、ここで同意した項目を同意済みとして扱う。
  const storeChecklist = form.consentItems.length > 0
  const allRulesConfirmed = storeChecklist
    ? form.consentItems.every((item) => !item.required || acceptedConsents.includes(item.consentKey))
    : form.rules.length > 0 && form.rules.every((rule) => confirmedRules.includes(rule.id))
  const checklistSize = storeChecklist ? form.consentItems.length : form.rules.length
  const checkedCount = storeChecklist
    ? form.consentItems.filter((item) => acceptedConsents.includes(item.consentKey)).length
    : confirmedRules.length

  const focusStep = () => window.requestAnimationFrame(() => stepHeadingRef.current?.focus())
  const moveToStep = (step: number) => {
    setWarningKey('')
    setCurrentStep(step)
    setReducingDogs(false)
    setStepError(null)
    setSubmitError(null)
    focusStep()
    window.scrollTo({ top: 0 })
  }

  const selectCourse = (size: number) => {
    if (size === 1 && dogs.length === 2 && dogs.some(dog => dog.name || dog.breed || dog.birthDate || dog.ageYears || dog.sex)) {
      setReducingDogs(true)
      return
    }
    setReducingDogs(false)
    setDogCount(size)
    setDraft(current => ({
      owner: current.owner,
      dogs: Array.from({ length: size }, (_, index) => current.dogs[index] ?? emptyDog()),
    }))
    setStepError(null)
  }

  const keepDog = (index: number) => {
    if (!dogs[index] || submitting) return
    setDogCount(1)
    setDraft(current => ({ owner: current.owner, dogs: [current.dogs[index]] }))
    setReducingDogs(false)
    setStepError(null)
    setSubmitError(null)
    focusStep()
  }

  const renderDogReduction = () => {
    if (dogs.length !== 2 || !form.courses.some(option => option.dogCount === 1)) return null
    if (!reducingDogs) return currentStep >= 1 && <button type="button" className="button button-secondary" onClick={() => setReducingDogs(true)} disabled={submitting}>{t('1頭に変更する', 'Change to one dog')}</button>
    return <fieldset className="rc-dog-reduction" disabled={submitting}>
      <legend>{t('受付する1頭を選んでください', 'Choose the dog you are checking in')}</legend>
      <div>
        {dogs.map((_, index) => <button type="button" className="button button-secondary" key={index} onClick={() => keepDog(index)}>
          {keepDogLabel(dogs.map(dog => dog.name), index, locale)}
        </button>)}
        <button type="button" className="button button-secondary" onClick={() => setReducingDogs(false)}>{t('2頭のままにする', 'Keep both dogs')}</button>
      </div>
    </fieldset>
  }

  const updateOwner = (field: keyof OwnerForm, value: string) => {
    setDraft(current => ({ ...current, owner: { ...current.owner, [field]: field === 'phone' ? compactDomesticPhone(value) : value } }))
  }

  const updateDog = <Field extends keyof DogForm>(index: number, field: Field, value: DogForm[Field]) => {
    setDraft(current => ({
      ...current,
      dogs: current.dogs.map((dog, dogIndex) => dogIndex === index ? { ...dog, [field]: value } : dog),
    }))
  }

  const updateDogBirthDate = (index: number, birthDate: string) => {
    setDraft(current => ({
      ...current,
      dogs: current.dogs.map((dog, dogIndex) => {
        if (dogIndex !== index) return dog
        const derivedAge = ageFromBirthDate(dog.birthDate ?? '', limits.dogAgeYears)
        const ageYears = !dog.ageYears || dog.ageYears === derivedAge
          ? ageFromBirthDate(birthDate, limits.dogAgeYears)
          : dog.ageYears
        return { ...dog, birthDate, ageYears }
      }),
    }))
  }

  const applyCertificate = (index: number, details: CertificateDetails) => {
    setDraft(current => {
      const dog = current.dogs[index]
      if (!dog) return current
      const certificate = prefillFromCertificate(current.owner, dog, details, boxes, limits)
      if (returningVisit) certificate.owner = {}
      return {
        owner: { ...current.owner, ...certificate.owner },
        dogs: current.dogs.map((entry, dogIndex) => dogIndex === index ? { ...entry, ...certificate.dog } : entry),
        certificate,
      }
    })
    setStepError(null)
  }

  const certificatePrefill = onScanCertificate && <CertificatePrefill
    key={dogs.length} dogs={dogs} locale={locale} result={draft.certificate}
    readPhoto={onScanCertificate} onRead={applyCertificate}
  />

  const toggleConsent = (consentKey: string) => {
    setAcceptedConsents((current) =>
      current.includes(consentKey) ? current.filter((key) => key !== consentKey) : [...current, consentKey],
    )
  }

  const toggleRule = (ruleId: string) => {
    setConfirmedRules((current) =>
      current.includes(ruleId) ? current.filter((id) => id !== ruleId) : [...current, ruleId],
    )
  }

  const gaps = guestGaps(boxes, owner, dogs, returningVisit, locale)
  const missing = new Map([...gaps.customer, ...gaps.subjects])
  const currentGaps = currentStep === 1 ? gaps.customer : currentStep === 2 ? gaps.subjects : null
  const warningId = JSON.stringify([currentStep, owner, dogs, returningVisit, [...missing]])
  const warned = currentGaps && currentGaps.size > 0 && warningId === warningKey
  const continueToNextStep = () => {
    if (currentStep === 0 && dogCount === null) {
      setStepError(t('利用する愛犬の頭数を選んでください。', 'Choose how many dogs are visiting.'))
      return
    }
    if (currentStep === 1) {
      const error = validateGuest()
      if (error) {
        setStepError(error)
        return
      }
    }
    if (currentStep === 2) {
      const error = validateDogs(dogs, limits, locale, boxes.dogBirthDate, true)
      if (error) {
        setStepError(error)
        return
      }
    }
    if (currentGaps?.size && !warned) {
      setStepError(null)
      setWarningKey(warningId)
      return
    }
    moveToStep(Math.min(currentStep + 1, STEPS.length - 1))
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (dogCount === null || reducingDogs || submitting || currentStep !== STEPS.length - 1) return
    const error = validateGuest() ?? validateDogs(dogs, limits, locale, boxes.dogBirthDate, true)
    if (error || !allRulesConfirmed) {
      setStepError(error ?? t('未入力の項目があります。入力内容をご確認ください。', 'Complete the required fields and confirm each item.'))
      return
    }

    setSubmitting(true)
    setSubmitError(null)
    try {
      const created = await onSubmitReception({
        ...(missing.size ? {acknowledgedMissingFields: [...missing.keys()]} : {}),
        owner: returningVisit ? toReturningOwnerInput(returnLookupBy, returnLookupValue) : toOwnerInput(owner, boxes),
        dogs: dogs.map(dog => toDogInput(dog, boxes.dogBirthDate)),
        confirmedRules: storeChecklist ? [] : confirmedRules,
        ...(storeChecklist ? {
          fieldConsents: form.consentItems.map((item) => ({
            consentKey: item.consentKey, termsVersion: item.termsVersion, label: item.label, body: item.body,
            accepted: acceptedConsents.includes(item.consentKey),
          })),
        } : {}),
        ...(returningVisit ? { returningVisit: true } : {}),
      })
      rememberPreReception(tenantId, created)
      setResult(created)
      window.scrollTo({ top: 0 })
    } catch (cause) {
      setSubmitError(locale === 'ja' && cause instanceof Error ? cause.message : t('事前受付を登録できませんでした。', 'We could not complete pre-check-in. Please try again or ask staff.'))
    } finally {
      setSubmitting(false)
    }
  }

  const startOver = () => {
    forgetPreReception(tenantId)
    setResult(null)
    setWarningKey('')
    setCurrentStep(0)
    setReturningVisit(false)
    setReturnLookupBy('phone')
    setDogCount(null)
    setReducingDogs(false)
    setDraft({ owner: EMPTY_OWNER, dogs: [emptyDog()] })
    setConfirmedRules([])
    setAcceptedConsents([])
    setStepError(null)
    setSubmitError(null)
  }

  if (result) {
    return (
      <main className="public-page reception-page" lang={locale} aria-labelledby="reception-complete-title">
        <ReceptionHeader storeName={result.storeName} locale={locale} onLanguageChange={setLanguage} />
        <section className="complete-card reception-complete" aria-live="polite">
          <span className="complete-mark" aria-hidden="true">✓</span>
          <p className="eyebrow">Pre check-in</p>
          <h1 id="reception-complete-title">{t('事前受付ができました', 'Pre-check-in complete')}</h1>
          <p className="order-number-label">{t('受付コード', 'Check-in code')}</p>
          <strong className="order-number reception-code">{result.code}</strong>
          <p className="complete-copy">
            {result.returningVisit
              ? t('店頭でこの6桁をスタッフにお伝えください。登録情報を確認して受付します。', 'Show this six-digit code to staff. They will verify your details and check you in.')
              : t('店頭の受付端末で「事前受付コードを入力する」を選び、この6桁を入力してください。そのときに受付番号が発行されます。', 'At the check-in tablet, choose “Enter a pre-check-in code” and enter these six digits to get your check-in number.')}
          </p>
          <dl className="order-total-details">
            {result.ownerName && <div><dt>{t('お名前', 'Name')}</dt><dd>{result.ownerName}</dd></div>}
            <div><dt>{t('愛犬', 'Dogs')}</dt><dd>{receptionDogCount(result.dogCount, locale)}</dd></div>
            <div><dt>{t('お会計（目安）', 'Estimated total')}</dt><dd>{receptionAmount(result.totalAmount, locale)}</dd></div>
          </dl>
          {result.expiresAt && (
            <p className="reception-expiry">{t(`有効期限: ${formatExpiry(result.expiresAt)} まで`, `Expires ${formatExpiry(result.expiresAt, 'en')} (Japan time)`)}</p>
          )}
          <p className="reception-note">
            {t('この画面を閉じても、同じURLを開くとコードを表示できます。混合ワクチンの接種証明書は店頭でご提示ください。', 'Reopen this page to see your code again. Please show staff the combination vaccine certificate.')}
          </p>
          <div className="form-actions complete-actions">
            <button type="button" className="button button-secondary" onClick={startOver}>
              {t('別の内容で事前受付する', 'Start a new pre-check-in')}
            </button>
          </div>
        </section>
      </main>
    )
  }

  return (
    <main className="public-page reception-page" lang={locale} aria-labelledby="reception-title">
      <ReceptionHeader storeName={form.storeName} locale={locale} onLanguageChange={setLanguage} />

      <nav className="reception-steps" aria-label={t('受付の進み具合', 'Check-in progress')}>
        <ol>
          {steps.map((step, index) => (
            <li
              key={step.short}
              className={index < currentStep ? 'is-done' : index === currentStep ? 'is-current' : ''}
              aria-current={index === currentStep ? 'step' : undefined}
            >
              <span aria-hidden="true">{index < currentStep ? '✓' : index + 1}</span>
              <strong>{step.short}</strong>
            </li>
          ))}
        </ol>
      </nav>

      <form className="reception-card" onSubmit={submit} noValidate onKeyDown={blockEnterSubmit}>
        <header className="reception-step-heading">
          <h1 id="reception-title" ref={stepHeadingRef} tabIndex={-1}>{steps[currentStep].title}</h1>
          <p className="reception-help">{currentStep === 1 && returningVisit ? t('前回登録した情報を1つ入力してください。店頭で登録情報を検索します。', 'Enter one of your registered details. Staff will look up your record at check-in.') : steps[currentStep].help}</p>
        </header>

        <div className="reception-step-body" onChangeCapture={() => { setWarningKey(''); setStepError(null) }}>
          {currentStep === 0 && (
            <div className="rc-course-options">
              {form.courses.map((option) => (
                <label
                  key={option.dogCount}
                  className={`rc-course-option ${dogCount === option.dogCount ? 'is-selected' : ''}`}
                >
                  <input
                    type="radio"
                    name="courseSize"
                    value={option.dogCount}
                    checked={dogCount === option.dogCount}
                    onChange={() => selectCourse(option.dogCount)}
                  />
                  <span className="rc-course-title">{receptionCourse(option, locale).title}</span>
                  <strong>{receptionAmount(option.amount, locale)}</strong>
                  <small>{receptionCourse(option, locale).note}</small>
                </label>
              ))}
              <p className="rc-course-timing">{t('料金は店頭で受付した時刻で決まります。15時以降は夕方利用コースの料金になります。', 'Your total depends on when you check in at the park. Evening rates apply from 3 p.m.')}</p>
            </div>
          )}

          {currentStep === 1 && returningVisit && (
            <div className="rc-fields">
              <ChoiceSelect label={t('検索に使う情報', 'Search field')} value={returnLookupBy} options={lookupOptions.map(option => ({ ...option }))}
                onChange={value => {
                  const option = lookupOptions.find(choice => choice.value === value)
                  if (option) setReturnLookupBy(option.value)
                  setStepError(null)
                }} />
              <label className="rc-field">
                <span>{lookupOptions.find(option => option.value === returnLookupBy)?.label}</span>
                <input key={returnLookupBy} type={returnLookupBy === 'phone' ? 'tel' : returnLookupBy === 'email' ? 'email' : 'text'}
                  autoComplete={returnLookupBy === 'phone' ? 'tel' : returnLookupBy === 'email' ? 'email' : 'off'}
                  maxLength={returnLookupBy === 'email' ? 254 : returnLookupBy === 'nameKana' ? 100 : 20}
                  value={returnLookupValue} onChange={event => updateOwner(returnLookupBy, event.target.value)} />
              </label>
              {certificatePrefill}
            </div>
          )}

          {currentStep === 1 && !returningVisit && (
            <div className="rc-fields">
              <label className="rc-field">
                <span>{t('電話番号', 'Phone number')} <b>{t('必須', 'Required')}</b></span>
                <input type="tel" inputMode="tel" autoComplete="tel" value={owner.phone} onChange={(event) => updateOwner('phone', event.target.value)} placeholder={phonePlaceholder(locale)} />
              </label>
              {certificatePrefill}
              <label className="rc-field">
                <span>{t('お名前', 'Name')} <b>{t('必須', 'Required')}</b></span>
                <input autoComplete="name" value={owner.name} onChange={(event) => updateOwner('name', event.target.value)} placeholder={t('山田 花子', 'Jane Smith')} />
              </label>
              {boxes.ownerBirthDate.shown && (
                <Birthday box={boxes.ownerBirthDate} locale={locale} value={owner.birthDate ?? ''} onChange={value => updateOwner('birthDate', value)} />
              )}
              {boxes.nameKana.shown && (
                <label className="rc-field">
                  <span>{receptionFieldLabel(boxes.nameKana.label, locale)} <RequiredMark box={boxes.nameKana} locale={locale} /></span>
                  <input value={owner.nameKana} onChange={(event) => updateOwner('nameKana', event.target.value)} placeholder={t('やまだ はなこ', 'じぇーん すみす')} />
                  {!boxes.nameKana.required && <small>{t('店舗でお伺いする場合があります。', 'Staff may ask for this at check-in.')}</small>}
                </label>
              )}
              {boxes.email.shown && (
                <label className="rc-field">
                  <span>{receptionFieldLabel(boxes.email.label, locale)} <RequiredMark box={boxes.email} locale={locale} /></span>
                  <input type="email" inputMode="email" autoComplete="email" value={owner.email ?? ''} onChange={(event) => updateOwner('email', event.target.value)} placeholder="guest@example.com" />
                </label>
              )}
              {boxes.address.shown && (
                <fieldset className="rc-fields">
                  <legend>{receptionFieldLabel(boxes.address.label, locale)} <RequiredMark box={boxes.address} locale={locale} /></legend>
                  <label className="rc-field">
                    <span>{t('国・地域', 'Country or region')}</span>
                    <select autoComplete="country" value={owner.country || HOME_COUNTRY} onChange={(event) => updateOwner('country', event.target.value)}>
                      {countryOptions(locale).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                    </select>
                  </label>
                  {addressLines(owner.country, locale).map(({ key, label, autoComplete, maxLength, need }) => (
                    <div className="rc-field-group" key={key}>
                      <label className="rc-field">
                        <span>{label}{need === 'optional' && key !== 'address2' && <small> {t('（ない場合は空欄）', '(leave blank if none)')}</small>}</span>
                        <input autoComplete={autoComplete} maxLength={maxLength} inputMode={key === 'postalCode' && (owner.country || HOME_COUNTRY) === HOME_COUNTRY ? 'numeric' : undefined}
                          value={owner[key] ?? ''} onChange={(event) => updateOwner(key, event.target.value)} placeholder={addressPlaceholder(owner.country, key, locale)} />
                      </label>
                      {key === 'postalCode' && onLookupPostalCode && (owner.country || HOME_COUNTRY) === HOME_COUNTRY && (
                        <small className="rc-field-note" aria-live="polite">{{
                          '': t('7桁入れると住所を自動で入力します。', 'Enter seven digits to fill in your address.'),
                          searching: t('住所を調べています…', 'Looking up your address…'),
                          filled: t('住所を入力しました。番地を続けて入力してください。', 'Address filled in. Add your street number.'),
                          choose: t('住所の候補から選んでください。', 'Choose your address from the list.'),
                          missing: t('住所が見つかりません。郵便番号を確かめるか、手入力してください。', 'No address found. Check the code or type your address.'),
                          error: t('住所を調べられませんでした。手入力してください。', 'We could not look up the address. Please type it in.'),
                        }[postalStatus]}</small>
                      )}
                      {key === 'postalCode' && postalCandidates.length > 1 && (
                        <ChoiceSelect label={t('住所の候補', 'Address matches')} value="" onChange={value => choosePostalCandidate(Number(value))}
                          options={postalCandidates.map((match, index) => ({ value: String(index), label: `${match.state}${match.city}${match.address1}` }))} />
                      )}
                    </div>
                  ))}
                </fieldset>
              )}
            </div>
          )}

          {currentStep === 1 && <button type="button" className="button button-secondary"
            onClick={() => {
              setReturningVisit(!returningVisit)
              setReturnLookupBy('phone')
              setStepError(null)
            }}>
            {returningVisit ? t('お客さま情報の入力に戻る', 'Enter my details') : t('登録情報を店頭で確認してもらう', 'Ask staff to look up my details at check-in')}
          </button>}

          {currentStep === 2 && (
            <div className="rc-dogs">
              {dogs.map((dog, index) => (
                <fieldset className="rc-dog" key={index}>
                  <legend><span>Dog</span>{String(index + 1).padStart(2, '0')}</legend>
                  <div className="rc-fields">
                    <label className="rc-field">
                      <span>{t('愛犬のお名前', 'Dog’s name')} <b>{t('必須', 'Required')}</b></span>
                      <input value={dog.name} onChange={(event) => updateDog(index, 'name', event.target.value)} placeholder={t('モカ', 'Mocha')} />
                    </label>
                    {boxes.dogBirthDate.shown && (
                      <Birthday box={boxes.dogBirthDate} locale={locale} value={dog.birthDate ?? ''} onChange={value => updateDogBirthDate(index, value)} />
                    )}
                    <label className="rc-field">
                      <span>{t('犬種', 'Breed')} <b>{t('必須', 'Required')}</b></span>
                      <input value={dog.breed} onChange={(event) => updateDog(index, 'breed', event.target.value)} placeholder={t('トイプードル', 'Toy poodle')} />
                    </label>
                    <div className="rc-field-row">
                      <label className="rc-field">
                        <span>{t('年齢', 'Age')} <b>{t('必須', 'Required')}</b></span>
                        <span className="rc-input-suffix">
                          <input
                            type="number"
                            inputMode="numeric"
                            min={limits.dogAgeYears.min}
                            max={limits.dogAgeYears.max}
                            value={dog.ageYears}
                            onChange={(event) => updateDog(index, 'ageYears', event.target.value)}
                            placeholder="3"
                          />{t('歳', 'years')}
                        </span>
                      </label>
                      <label className="rc-field">
                        <span>{t('性別', 'Sex')} <b>{t('必須', 'Required')}</b></span>
                        <ChoiceSelect label={t('性別', 'Sex')} value={dog.sex} onChange={(value) => updateDog(index, 'sex', value as DogForm['sex'])} options={[{ value: '', label: t('未選択', 'Select') }, { value: 'male', label: t('オス', 'Male') }, { value: 'female', label: t('メス', 'Female') }]} />
                      </label>
                    </div>
                  </div>
                  {validateDog(index, dog, limits, locale, boxes.dogBirthDate) === null && (
                    <p className="rc-dog-status" aria-hidden="true">{t('入力できました', 'Details complete')}</p>
                  )}
                </fieldset>
              ))}
            </div>
          )}

          {currentStep === 3 && (
            <fieldset className="rc-rules">
              <legend className="sr-only">{t('ご利用前の確認事項', 'Pre-visit checklist')}</legend>
              {storeChecklist && form.consentItems.map((item) => (
                <label key={item.consentKey} className={acceptedConsents.includes(item.consentKey) ? 'is-checked' : ''}>
                  <input type="checkbox" checked={acceptedConsents.includes(item.consentKey)} onChange={() => toggleConsent(item.consentKey)} />
                  <span className="rc-check" aria-hidden="true">✓</span>
                  <span><strong>{item.label}</strong>{item.body && <small>{item.body}</small>}</span>
                </label>
              ))}
              {!storeChecklist && form.rules.map((rule) => (
                <label key={rule.id} className={confirmedRules.includes(rule.id) ? 'is-checked' : ''}>
                  <input type="checkbox" checked={confirmedRules.includes(rule.id)} onChange={() => toggleRule(rule.id)} />
                  <span className="rc-check" aria-hidden="true">✓</span>
                  <span><strong>{receptionRule(rule, locale).title}</strong><small>{receptionRule(rule, locale).detail}</small></span>
                </label>
              ))}
            </fieldset>
          )}
          {renderDogReduction()}
        </div>

        {warned && <p className="form-error rc-warning" role="alert">{t('未入力の項目', 'Missing details')}　{[...currentGaps.values()].join(locale === 'ja' ? '、' : ', ')}<br />
          {t('店頭で入力する場合は、もう一度ボタンを押してください。', 'Press again to complete these details at the counter.')}</p>}
        {stepError && <p className="form-error" role="alert">{stepError}</p>}
        {submitError && <p className="form-error" role="alert">{submitError}</p>}

        <footer className="form-actions reception-actions">
          {currentStep > 0 ? (
            <button type="button" className="button button-secondary" onClick={() => moveToStep(currentStep - 1)}>
              {t('戻る', 'Back')}
            </button>
          ) : (
            <span />
          )}
          {/* key を分けないと React が同じ要素を送信ボタンに作り替え、「次へ進む」のクリックがそのまま送信になる。 */}
          {currentStep < STEPS.length - 1 ? (
            <button key="next" type="button" className="button button-primary button-large" onClick={continueToNextStep} disabled={reducingDogs}>
              {warned ? t('このまま進む', 'Continue anyway') : t('次へ進む', 'Continue')}
            </button>
          ) : (
            <button key="submit" type="submit" className="button button-primary button-large" disabled={submitting || reducingDogs || !allRulesConfirmed}>
              {submitting ? t('受付コードを発行中…', 'Issuing your code…') : t('この内容で事前受付する', 'Complete pre-check-in')}
            </button>
          )}
        </footer>
        <p className="reception-privacy">{t('入力内容は店頭で受付が完了するまで、お客さま情報として登録されません。', 'Your details are added to the guest register when staff completes check-in.')}</p>
      </form>

      <section className="reception-summary" aria-label={t('入力内容', 'Your entries')}>
        <h2>{t('入力内容', 'Your entries')}</h2>
        <dl>
          <div className={course ? 'is-filled' : ''}>
            <dt>{t('ご利用コース', 'Admission pass')}</dt>
            <dd>{course ? `${receptionCourse(course, locale).title} · ${receptionAmount(course.amount, locale)}` : t('未選択', 'No pass selected')}</dd>
            {course && currentStep > 0 && <button type="button" onClick={() => moveToStep(0)}>{t('変更', 'Edit')}</button>}
          </div>
          <div className={validateGuest() === null ? 'is-filled' : ''}>
            <dt>{t('お客さま', 'Guest')}</dt>
            <dd>{(returningVisit ? returnLookupValue.trim() && t('検索情報を入力済み', 'Search details entered') : owner.name.trim()) || t('入力待ち', 'Awaiting details')}</dd>
            {currentStep > 1 && <button type="button" onClick={() => moveToStep(1)}>{t('変更', 'Edit')}</button>}
          </div>
          <div className={dogCount !== null && validateDogs(dogs, limits, locale, boxes.dogBirthDate, true) === null ? 'is-filled' : ''}>
            <dt>{t('愛犬', 'Dogs')}</dt>
            <dd>{dogs.some((dog) => dog.name.trim()) ? dogs.map((dog) => dog.name.trim() || t('未入力', 'Unnamed')).join('・') : t('入力待ち', 'Awaiting details')}</dd>
            {currentStep > 2 && <button type="button" onClick={() => moveToStep(2)}>{t('変更', 'Edit')}</button>}
          </div>
          <div className={allRulesConfirmed ? 'is-filled' : ''}>
            <dt>{t('ご利用前の確認', 'Before you visit')}</dt>
            <dd>{checkedCount} / {checklistSize} {t('項目', 'confirmed')}</dd>
          </div>
        </dl>
      </section>
    </main>
  )
}

/** 必須の欄だけに「必須」と書く。店がお客さま入力で必須にした欄だけが必須になる。 */
function RequiredMark({ box, locale }: { box: GuestBox; locale: ReceptionLocale }) {
  return box.required ? <b>{locale === 'en' ? 'Required' : '必須'}</b> : null
}

function Birthday({ box, locale, value, onChange }: {
  box: GuestBox; locale: ReceptionLocale; value: string; onChange: (date: string) => void
}) {
  const label = receptionFieldLabel(box.label, locale)
  const t = receptionTranslator(locale)
  const invalid = Boolean(value && !validBirthDate(value))
  return <div className="rc-field">
    <span>{label} <RequiredMark box={box} locale={locale} /></span>
    <div className="rc-birthday">
      <input aria-label={label} type="text" inputMode="numeric" placeholder={t('例 20210403', 'YYYYMMDD')}
        value={value} onChange={event => onChange(birthDateInput(event.target.value))} aria-invalid={invalid} />
      <label className="rc-birthday-calendar">
        <span aria-hidden="true">▦</span>
        <input type="date" max={todayInJapan()} aria-label={t(`${label}のカレンダー`, `Calendar for ${label}`)}
          value={validBirthDate(value) ? value : ''} onChange={event => onChange(event.target.value)} />
      </label>
    </div>
    <small>{invalid && value.length >= 8 ? t('今日までの正しい日付を入力してください。', 'Enter a valid date no later than today.')
      : t('西暦8桁またはカレンダーで入力', 'Enter YYYYMMDD or use the calendar')}</small>
  </div>
}

function ReceptionHeader({ storeName, locale, onLanguageChange }: {
  storeName: string
  locale: ReceptionLocale
  onLanguageChange: (locale: ReceptionLocale) => void
}) {
  const t = receptionTranslator(locale)
  return (
    <header className="reception-header">
      <div className="reception-identity">
        <p className="reception-context">{t('ドッグラン受付', 'Dog park check-in')}</p>
        {storeName && <p className="reception-store">{storeName}</p>}
      </div>
      <button type="button" className="button button-secondary" lang={locale === 'ja' ? 'en' : 'ja'}
        onClick={() => onLanguageChange(locale === 'ja' ? 'en' : 'ja')}>
        {locale === 'ja' ? 'English' : '日本語'}
      </button>
    </header>
  )
}
