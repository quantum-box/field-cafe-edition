import CredentialPhoto from './CredentialPhoto'
import CertificatePrefill, { certificateTitle, vaccinationType, type ApplyCertificate } from './CertificatePrefill'
import { BirthDateField } from './DatePicker'
import { ChoiceSelect } from './ChoiceSelect'
import { OwnerFields, OwnerPhone, CustomFields } from './ReceptionFields'
import { useReceptionNames } from './useReceptionNames'
import ReturningCustomerLookup from './ReturningCustomerLookup'
import {
  keepDogLabel, receptionAmount, receptionCourse, receptionDogCount, receptionFieldLabel, receptionRule, receptionTranslator,
  type ReceptionLocale,
} from '../../shared/reception-language'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  confirmPreReception,
  stageStaffReception,
  validateReception,
  fetchHealth,
  fetchReceptionMembership,
  fetchMatchingDogs,
  type ReceptionMembershipView,
  type NewReceptionCredential,
  type CertificateDetails,
  type ReceptionCredentialUpdate,
  fetchPreReception,
  fetchPreReceptionResult,
  fetchReceptionForm,
  type CreateReceptionResponse,
  type PreReceptionSummary,
  type ReceptionForm,
  type ReceptionOwnerInput,
  type ReturningCustomer,
} from './api'
import { formatSex, today } from './format'
import {
  phoneForLookup,
  fieldSetting,
  EMPTY_OWNER,
  emptyDog,
  ageFromBirthDate,
  matchesCertificateName,
  mergeCertificateAddress,
  toDogInput,
  toOwnerInput,
  validateDog,
  registrationGaps,
  validateDogs,
  validateOwner,
  receptionFormFor,
  type DogForm,
} from './receptionForm'
import { HEALTH_POLL_INTERVAL_MS, type ConnectionState } from './connection'
import { lookupPostalAddress, normalizePostalCode, type PostalAddress } from './postalAddress'
import { mergePostalAddress } from '../../shared/postal-address'
import { compactDomesticPhone, formatAddress, hasAddressInput, HOME_COUNTRY, toAddressInput } from '../../shared/international-contact'
import { useCurrentStore } from './auth/useCurrentStore'

const STEPS = [
  { short: 'コース', title: '利用コースを選ぶ', help: '一緒に利用する愛犬の頭数を選んでください。' },
  { short: 'お客さま', title: 'お客さま情報', help: '受付に必要な連絡先を入力してください。' },
  { short: '愛犬', title: '愛犬について', help: '本日利用する愛犬の情報を入力してください。' },
  { short: '確認事項', title: 'ご利用前の確認', help: '安全にご利用いただくため、確認事項にご同意ください。' },
  { short: '最終確認', title: '入力内容の確認', help: '内容にお間違いがなければ、受付してください。' },
] as const

const ENGLISH_STEPS = [
  { short: 'Pass', title: 'Choose an admission pass', help: 'Choose how many dogs are visiting today.' },
  { short: 'Guest', title: 'Your details', help: 'Enter your contact details for check-in.' },
  { short: 'Dogs', title: 'Your dogs', help: 'Enter the details of the dogs visiting today.' },
  { short: 'Checklist', title: 'Before you visit', help: 'Read and confirm each item before continuing.' },
  { short: 'Review', title: 'Review your check-in', help: 'Check your details before submitting.' },
] as const

const DOG_STEP = 2
/** 確認事項・登録済みの愛犬・証明書を扱う段階。 */
const RULES_STEP = 3
/** 入力した内容を見直して送信する最後の段階。 */
const REVIEW_STEP = STEPS.length - 1

/** 受付コードの桁数。API 側の定義（src/pre_receptions.rs）と対。 */
const PRE_RECEPTION_CODE_LEN = 6

/**
 * Dog run self check-in: four input steps, one review step that shows
 * everything entered before it is sent, and no storage until the API answers.
 *
 * コースの金額も確認事項の文言も入力の上下限も、この画面は持たない。
 * `GET /v1/reception-form` が唯一の定義元で、ここはそれを描くだけである。
 *
 * スマートフォンで事前受付を済ませたお客さまは、4段階を歩かずに受付コードを
 * 入力する（ADR-0004）。内容を確かめて「受付する」を押した瞬間に、この端末の
 * サインイン済み資格情報で Field への登録と受付番号の採番が起きる。
 */
const JST_OFFSET_MS = 9 * 60 * 60 * 1000
const PRICING_BOUNDARY_HOURS = [0, 15]

/** 次に料金の時間帯が切り替わる（JST の 0:00 か 15:00）までのミリ秒。 */
export function msUntilNextPricingBoundary(now: Date): number {
  const jst = new Date(now.getTime() + JST_OFFSET_MS)
  const dayStart = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate())
  const elapsed = jst.getTime() - dayStart
  const next = PRICING_BOUNDARY_HOURS.map((hour) => hour * 3_600_000).find((at) => at > elapsed) ?? 24 * 3_600_000
  return next - elapsed
}

export default function Reception({ initialCode = '', onCancel, returningCustomer, staff = false }: { initialCode?: string; onCancel?: () => void; returningCustomer?: ReturningCustomer; staff?: boolean } = {}) {
  // 店頭スタッフの入力（再来店の呼び出し・事前受付の確認）。お客さま向けの必須は当てない。
  const staffEntry = staff || Boolean(returningCustomer)
  const [locale, setLocale] = useState<ReceptionLocale>('ja')
  const t = receptionTranslator(locale)
  const steps = locale === 'en' ? ENGLISH_STEPS : STEPS
  const amount = (value: number) => receptionAmount(value, locale)
  const sexName = (value: string) => t(formatSex(value), value === 'male' ? 'Male' : value === 'female' ? 'Female' : value)
  const fieldLabel = (value: string) => receptionFieldLabel(value, locale)
  const [connection, setConnection] = useState<ConnectionState>('loading')
  const [form, setForm] = useState<ReceptionForm | null>(null)
  const formRef = useRef(form)
  formRef.current = form
  const [planId, setPlanId] = useState('')
  const [chosenCustomerId, setChosenCustomerId] = useState('')
  const [suggestedName, setSuggestedName] = useState('')
  const [memberDetails, setMemberDetails] = useState<{ id: string; data: ReceptionMembershipView } | null>(null)
  const [subjectChoices, setSubjectChoices] = useState<(string | null | undefined)[]>([])
  const [subjectRetry, setSubjectRetry] = useState(0)
  const [subjectError, setSubjectError] = useState<string | null>(null)
  const [confirmedCredentialIds, setConfirmedCredentialIds] = useState<string[]>([])
  const [readingPhotos, setReadingPhotos] = useState<Set<string>>(new Set())
  const photoBusy = (key: string, busy: boolean) => setReadingPhotos(current => {
    if (current.has(key) === busy) return current
    const next = new Set(current)
    if (busy) next.add(key)
    else next.delete(key)
    return next
  })
  const [newCredentials, setNewCredentials] = useState<(NewReceptionCredential & { draftId: string; manual?: boolean; photo?: File })[]>([])
  const [credentialUpdates, setCredentialUpdates] = useState<(ReceptionCredentialUpdate & { manual?: boolean })[]>([])
  const [pendingStaffCode, setPendingStaffCode] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [currentStep, setCurrentStep] = useState(0)
  const [dogCount, setDogCount] = useState<number | null>(null)
  const [reducingDogs, setReducingDogs] = useState(false)
  const preservedDogNames = useRef<string | null>(null)
  const [owner, setOwner] = useState<ReceptionOwnerInput>(returningCustomer?.owner ?? EMPTY_OWNER)
  const [postalMessage, setPostalMessage] = useState<'' | 'searching' | 'filled' | 'choose' | 'missing' | 'error'>('')
  const [postalCandidates, setPostalCandidates] = useState<PostalAddress[]>([])
  const [postalRetry, setPostalRetry] = useState(0)
  const addressRevision = useRef(0)
  // 証明書から番地まで入れた郵便番号。検索し直すと町名だけの住所で番地が消えるので、引かない。
  const certificatePostalCode = useRef('')
  const postalCode = owner.address?.postalCode ?? ''
  const addressAbroad = (owner.address?.country || HOME_COUNTRY) !== HOME_COUNTRY
  const [dogs, setDogs] = useState<DogForm[]>([emptyDog()])
  const [confirmedRules, setConfirmedRules] = useState<string[]>([])
  const [fieldConsents, setFieldConsents] = useState<Record<string, boolean>>({})
  const [warningKey, setWarningKey] = useState('')
  const [acceptedGaps, setAcceptedGaps] = useState<string[]>([])
  const [planNeededFor, setPlanNeededFor] = useState('')
  const [checking, setChecking] = useState(false)
  const [stepError, setStepError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [receipt, setReceipt] = useState<CreateReceptionResponse | null>(null)
  // 受付した時点の証明書の確認状況。受付票に出して、スタッフが後で確認すべきかを分かるようにする。
  const [receiptCredential, setReceiptCredential] = useState<'unchecked' | 'manual' | 'confirmed' | null>(null)
  // 事前受付コードの入力。開いている間は段階式のカードの代わりに描く。
  const [codeEntryOpen, setCodeEntryOpen] = useState(Boolean(initialCode))
  const [code, setCode] = useState(initialCode)
  const autoLookupCode = useRef<string | null>(null)
  const restoredDraftCode = useRef<string | null>(null)
  const restoredLinksCode = useRef<string | null>(null)
  const [preview, setPreview] = useState<PreReceptionSummary | null>(null)
  const [linkedPreviewCustomerId, setLinkedPreviewCustomerId] = useState('')
  const [codeError, setCodeError] = useState<string | null>(null)
  const [codeBusy, setCodeBusy] = useState(false)
  const stepHeadingRef = useRef<HTMLHeadingElement>(null)
  // 受付票はお客さまの手元に残る。1つの配備が複数の店舗を捌く以上、屋号は
  // いま名乗っている店舗から取る（ADR-0003）。
  const store = useCurrentStore()
  const currentStoreId = useRef<string | undefined>(store?.id)
  currentStoreId.current = store?.id
  const [pendingResultMessage, setPendingResultMessage] = useState<string | null>(null)
  const [pendingResultBusy, setPendingResultBusy] = useState(false)

  useEffect(() => {
    if (!store?.id) { setPendingStaffCode(null); return }
    try { setPendingStaffCode(window.localStorage.getItem(`field-cafe.pending-staff.${store.id}`)) }
    catch { setPendingStaffCode(null) }
  }, [store?.id])

  const checkConnection = useCallback(async (signal?: AbortSignal) => {
    try {
      await fetchHealth(signal)
      setConnection('connected')
    } catch {
      if (!signal?.aborted) setConnection('error')
    }
  }, [])

  // keepCurrent: 読み直すあいだも今のフォームを出したままにする。Field の応答が遅いと、
  // 受付のたびに「読み込んでいます」で次のお客さまを待たせてしまう。
  const loadForm = useCallback(async (signal?: AbortSignal, keepCurrent = false) => {
    setFormError(null)
    if (!keepCurrent) setForm(null)
    try {
      const fresh = await fetchReceptionForm(signal)
      const consentsChanged = JSON.stringify(formRef.current?.fieldConsentItems ?? null) !== JSON.stringify(fresh.fieldConsentItems ?? null)
      setForm(receptionFormFor(fresh, staffEntry))
      // 確認事項が変わっていなければ、読み直しのあいだに付けたチェックは消さない。
      if (!keepCurrent || consentsChanged) setFieldConsents({})
    } catch (error) {
      if (signal?.aborted || keepCurrent) return
      setFormError(error instanceof Error ? error.message : '受付フォームを読み込めませんでした')
    }
  }, [staffEntry])

  // 料金は 15:00 と 0:00（JST）で1日利用・夕方利用が切り替わる（API の pricing.rs）。
  // 画面を開いたまま境目をまたぐと古い料金を見せたまま新しい料金で受け付けて
  // しまうので、境目でコースだけ読み直す。入力中の同意や内容は消さない。
  useEffect(() => {
    let timer: number | undefined
    const controller = new AbortController()
    const schedule = () => {
      timer = window.setTimeout(async () => {
        try {
          const fresh = await fetchReceptionForm(controller.signal)
          setForm((current) => (current ? { ...current, courses: fresh.courses } : current))
        } catch {
          // 読み直せなくても、送信時に API が受付時刻の料金で計算する。
        }
        schedule()
      }, msUntilNextPricingBoundary(new Date()) + 1_000)
    }
    schedule()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [store?.id])

  // 起動時だけでなく一定間隔でも確認する。API やデータベースが途中で落ちたまま
  // 受付の送信時に接続状態を判断できるようにする。
  useEffect(() => {
    const controller = new AbortController()
    void checkConnection(controller.signal)
    void loadForm(controller.signal)

    const timer = window.setInterval(() => {
      void checkConnection(controller.signal)
    }, HEALTH_POLL_INTERVAL_MS)

    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [checkConnection, loadForm, store?.id])

  useEffect(() => {
    setWarningKey('')
    setAcceptedGaps([])
    setPlanNeededFor('')
    setCurrentStep(0)
    setDogCount(null)
    setReducingDogs(false)
    setOwner(returningCustomer?.owner ?? EMPTY_OWNER)
    setDogs([emptyDog()])
    setConfirmedRules([])
    setFieldConsents({})
    setPlanId('')
    setNewCredentials([])
    setReceipt(null)
    setPreview(null)
    setStepError(null)
    setSubmitError(null)
  }, [store?.id])

  const membershipConfirmationEnabled = Boolean(form?.receptionFields.some(field =>
    (field.fieldKey === 'plan' || field.fieldKey === 'credential') && field.enabled))
  const selectedCustomerId = preview ? linkedPreviewCustomerId || preview.reception?.confirmedCustomerId : returningCustomer?.customerId
  const staffHandoff = Boolean(preview?.returningVisit && !staff)
  const returningLookupPending = Boolean(preview?.returningVisit && !preview.owner.name && !linkedPreviewCustomerId)
  const lookupPhone = form && fieldSetting(form, 'customer_phone').enabled && owner.phone.trim()
    ? phoneForLookup(owner.phone, form.limits, !preview && currentStep < DOG_STEP) : ''
  const lookupName = owner.name.replace(/\s/gu, '')
  const lookupActive = preview ? membershipConfirmationEnabled && !staffHandoff && !returningLookupPending : dogCount !== null && !receipt
  const phoneQuery = lookupActive && !selectedCustomerId ? lookupPhone : ''
  const { names, pending: memberLookupPending, error: memberLookupError, retry: retryLookup } = useReceptionNames(phoneQuery, Boolean(preview))
  // 電話番号だけなら氏名のみを提示。入力済みの氏名と異なる家族は表示しない。
  const memberCandidates = lookupName && !suggestedName ? names.filter(item => item.name.replace(/\s/gu, '') === lookupName) : names
  const chosen = memberCandidates.find(item => item.customerId === chosenCustomerId)
  const receptionCustomerId = selectedCustomerId || chosen?.customerId
  const confirmedCustomerId = membershipConfirmationEnabled && lookupActive ? receptionCustomerId || '' : ''
  const memberSelectionPending = memberCandidates.length > 0 && !chosen
  const memberBlocked = membershipConfirmationEnabled && (memberLookupPending || memberLookupError || memberSelectionPending)

  useEffect(() => {
    setChosenCustomerId('')
    setSuggestedName('')
  }, [phoneQuery, store?.id])

  const dogNames = JSON.stringify(dogs.map(dog => dog.name))
  // 氏名候補を選んだだけでは会員情報を取得しない。愛犬の入力後に一致分だけを確認する。
  const onlyEnteredDogs = !staffEntry
  const dogQuery = onlyEnteredDogs && (preview || currentStep >= RULES_STEP) ? dogNames : ''
  useEffect(() => {
    const controller = new AbortController()
    restoredDraftCode.current = null
    restoredLinksCode.current = null
    setMemberDetails(null); setSubjectChoices([]); setSubjectError(null); setConfirmedCredentialIds([]); setCredentialUpdates([])
    if (confirmedCustomerId && (!onlyEnteredDogs || dogQuery)) {
      const request = onlyEnteredDogs
        ? fetchMatchingDogs(confirmedCustomerId, JSON.parse(dogQuery), controller.signal)
        : fetchReceptionMembership(confirmedCustomerId, controller.signal)
      void request.then(data => {
        if (!controller.signal.aborted) setMemberDetails({ id: confirmedCustomerId, data })
      }).catch(cause => { if (!controller.signal.aborted) setSubjectError(cause instanceof Error ? cause.message : '愛犬の登録情報を確認できません。') })
    }
    return () => controller.abort()
  }, [confirmedCustomerId, store?.id, subjectRetry, onlyEnteredDogs, dogQuery])

  useEffect(() => {
    const preserved = preservedDogNames.current === dogNames
    preservedDogNames.current = null
    if (preserved) return
    setSubjectChoices([]); setConfirmedCredentialIds([]); setCredentialUpdates([])
    // 撮影した証明書は何頭目かで結びつく。名前を後から入れても控えたまま残す。
  }, [dogNames])

  const subjectsConfirmed = !confirmedCustomerId || (memberDetails?.id === confirmedCustomerId && !subjectError && dogs.every((_, index) => subjectChoices[index] !== undefined))
  const confirmedSubjects = () => confirmedCustomerId ? { confirmedSubjectIds: dogs.map((_, index) => subjectChoices[index] ?? null), ...(confirmedCredentialIds.length ? { confirmedCredentialIds } : {}), ...(credentialUpdates.length ? { credentialUpdates: credentialUpdates.map(({ manual, ...update }) => ({ ...update, verified: manual ? false : update.verified })) } : {}) } : {}
  const certificateInput = () => newCredentials.length ? {
    newCredentials: newCredentials.map(({ draftId: _draftId, manual, photo: _photo, ...credential }) => ({
      ...credential, verified: manual ? false : credential.verified,
    })),
  } : {}
  const credentialSetting = form?.receptionFields.find(field => field.fieldKey === 'credential' && field.enabled)
  const credentialConfirmed = !credentialSetting?.required || confirmedCredentialIds.length > 0 || newCredentials.length > 0
  const credentialUpdatesValid = credentialUpdates.every(item => item.label.trim().length > 0 && item.expectedUpdatedAt && Boolean(item.expiresOn) && (item.manual || item.verified === true) && confirmedCredentialIds.includes(item.id))
  const newCredentialsValid = readingPhotos.size === 0 && newCredentials.every(item => item.dogIndex < dogs.length && Boolean(item.expiresOn) && (item.manual || item.verified))

  const credentialOutcome = () => !credentialSetting ? null
    : [...newCredentials, ...credentialUpdates].some(item => item.manual) ? 'manual' as const
    : confirmedCredentialIds.length > 0 || newCredentials.length > 0 ? 'confirmed' as const : 'unchecked' as const

  const retry = () => {
    void checkConnection()
    void loadForm()
  }

  const businessDate = useMemo(() => locale === 'ja' ? today() : new Intl.DateTimeFormat('en', {
    timeZone: 'Asia/Tokyo', month: 'long', day: 'numeric', weekday: 'short',
  }).format(new Date()), [locale])
  const limits = form?.limits
  const course = form?.courses.find((entry) => entry.dogCount === dogCount)
  const totalAmount = course?.amount ?? 0
  const fieldConsentItems = form?.fieldConsentItems?.filter((item) => item.active) ?? []
  // お客さまが事前受付で同意した項目。文言が今の確認事項と同じものだけを同意済みにし、
  // スタッフに同じ確認をさせない。スタッフが保存した下書き（reception）の回答は含めない。
  const guestAgreedConsents = new Set(preview && !preview.reception ? (preview.fieldConsents ?? [])
    .filter((answer) => answer.accepted && fieldConsentItems.some((item) => item.consentKey === answer.consentKey &&
      item.termsVersion === answer.termsVersion && item.label === answer.label && (item.body ?? null) === (answer.body ?? null)))
    .map((answer) => answer.consentKey) : [])
  const consentAccepted = (consentKey: string) => guestAgreedConsents.has(consentKey) || fieldConsents[consentKey] === true
  const fieldConsentsComplete = fieldConsentItems.every((item) => !item.required || consentAccepted(item.consentKey))
  const fieldConsentAnswers = () => fieldConsentItems.map((item) => ({
    consentKey: item.consentKey, termsVersion: item.termsVersion,
    label: item.label, body: item.body, accepted: consentAccepted(item.consentKey),
  }))
  // Field に確認事項がある店舗では固定の確認事項が届かないので、そちらの回答だけで揃う。
  const allRulesConfirmed = Boolean(
    form && (form.rules.length > 0 || fieldConsentItems.length > 0) && form.rules.every((rule) => confirmedRules.includes(rule.id)),
  )
  const checkCount = form ? form.rules.length + fieldConsentItems.length : 0
  const checkedCount = (form?.rules.filter((rule) => confirmedRules.includes(rule.id)).length ?? 0) +
    fieldConsentItems.filter((item) => consentAccepted(item.consentKey)).length

  const selectCourse = (size: number) => {
    if (size === 1 && dogs.length === 2 && (newCredentials.length > 0 || dogs.some(dog =>
      dog.name || dog.breed || dog.ageYears || dog.sex || dog.birthDate || dog.note || dog.customFields))) {
      setReducingDogs(true)
      return
    }
    setReducingDogs(false)
    if (size > dogs.length) preservedDogNames.current = JSON.stringify([...dogs.map(dog => dog.name), ...Array<string>(size - dogs.length).fill('')])
    setDogCount(size)
    setDogs((current) => Array.from({ length: size }, (_, index) => current[index] ?? emptyDog()))
    setStepError(null)
  }

  const keepDog = (index: number) => {
    const dog = dogs[index]
    if (!dog || readingPhotos.size > 0 || submitting || codeBusy) return
    const subject = subjectChoices[index]
    const retainedCredentials = new Set(memberDetails?.data.credentials
      .filter(item => !item.archived && (!item.subjectId || item.subjectId === subject))
      .map(item => item.id))
    preservedDogNames.current = JSON.stringify([dog.name])
    setDogs([dog])
    setDogCount(1)
    setSubjectChoices([subject])
    setConfirmedCredentialIds(current => current.filter(id => retainedCredentials.has(id)))
    setCredentialUpdates(current => current.filter(update => retainedCredentials.has(update.id)))
    setNewCredentials(current => current.filter(item => item.dogIndex === index).map(item => ({ ...item, dogIndex: 0 })))
    setReducingDogs(false)
    setStepError(null)
    setCodeError(null)
    setSubmitError(null)
    focusStep()
  }

  const renderDogReduction = (showButton: boolean) => {
    if (dogs.length !== 2 || !form?.courses.some(option => option.dogCount === 1)) return null
    const disabled = submitting || codeBusy || readingPhotos.size > 0
    if (!reducingDogs) return showButton && <button type="button" className="back-button" disabled={disabled} onClick={() => setReducingDogs(true)}>{t('1頭に変更する', 'Change to one dog')}</button>
    return <fieldset className="dog-reduction" disabled={disabled}>
      <legend>{t('受付する1頭を選んでください', 'Choose the dog you are checking in')}</legend>
      <div>
        {dogs.map((_, index) => <button type="button" className="back-button" key={index} onClick={() => keepDog(index)}>
          {keepDogLabel(dogs.map(dog => dog.name), index, locale)}
        </button>)}
        <button type="button" className="back-button" onClick={() => setReducingDogs(false)}>{t('2頭のままにする', 'Keep both dogs')}</button>
      </div>
    </fieldset>
  }

  useEffect(() => {
    const normalized = normalizePostalCode(postalCode)
    setPostalCandidates([])
    setPostalMessage('')
    if (!form || !fieldSetting(form, 'customer_address', '住所').enabled || addressAbroad || !/^\d{7}$/.test(normalized)) return
    if (returningCustomer?.owner.address?.postalCode === postalCode && addressRevision.current === 0 && postalRetry === 0) return
    if (certificatePostalCode.current === normalized) return
    let active = true
    const revision = addressRevision.current
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      if (addressRevision.current !== revision) return
      setPostalMessage('searching')
      const timeout = window.setTimeout(() => controller.abort(), 8000)
      try {
        const addresses = await lookupPostalAddress(normalized, controller.signal)
        if (!active || controller.signal.aborted || addressRevision.current !== revision) return
        if (addresses.length === 1) {
          setOwner((current) => current.address ? { ...current, address: mergePostalAddress(current.address, addresses[0]) } : current)
          setPostalMessage('filled')
        } else if (addresses.length > 1) {
          setPostalCandidates(addresses)
          setPostalMessage('choose')
        } else {
          setPostalMessage('missing')
        }
      } catch {
        if (active && addressRevision.current === revision) setPostalMessage('error')
      } finally {
        window.clearTimeout(timeout)
      }
    }, 400)
    return () => {
      active = false
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [postalCode, addressAbroad, postalRetry, form, store?.id, returningCustomer])

  const addressSummary = hasAddressInput(owner.address) ? formatAddress(toAddressInput(owner.address!), locale) : ''

  const updateDog = <Field extends keyof DogForm>(
    index: number,
    field: Field,
    value: DogForm[Field],
  ) => {
    setDogs((current) =>
      current.map((dog, dogIndex) => {
        if (dogIndex !== index) return dog
        if (field === 'birthDate' && typeof value === 'string' && limits && !preview &&
            (!dog.ageYears || dog.ageYears === ageFromBirthDate(dog.birthDate ?? '', limits.dogAgeYears))) {
          return { ...dog, birthDate: value, ageYears: ageFromBirthDate(value, limits.dogAgeYears) }
        }
        return { ...dog, [field]: value }
      }),
    )
  }

  const dogOptions = dogs.map((dog, index) => ({ value: String(index), label: dog.name || t(`${index + 1}頭目`, `Dog ${index + 1}`) }))

  const prefillFields = {
    ownerNameKana: fieldSetting(form ?? undefined, 'customer_name_kana').enabled,
    ownerBirthDate: fieldSetting(form ?? undefined, 'customer_birth_date').enabled,
    ownerPhone: fieldSetting(form ?? undefined, 'customer_phone').enabled,
    ownerAddress: fieldSetting(form ?? undefined, 'customer_address').enabled,
    dogSex: fieldSetting(form ?? undefined, 'subject_sex', '性別', true).enabled,
  }

  const fillCertificateDetails = (dogIndex: number, details: CertificateDetails) => {
    if (!form || !limits || !dogs[dogIndex] || !matchesCertificateName(owner.name, details.ownerName)
      || !matchesCertificateName(dogs[dogIndex].name, details.dogName)) return
    const address = prefillFields.ownerAddress && mergeCertificateAddress(owner.address, details.ownerAddress)
    if (address) {
      addressRevision.current += 1
      certificatePostalCode.current = normalizePostalCode(address.postalCode)
      setPostalCandidates([])
      setPostalMessage('')
    }
    setOwner(current => {
      if (!matchesCertificateName(current.name, details.ownerName)) return current
      const merged = prefillFields.ownerAddress && mergeCertificateAddress(current.address, details.ownerAddress)
      return {
        ...current,
        name: current.name.trim() ? current.name : details.ownerName ?? '',
        ...(prefillFields.ownerNameKana && !current.nameKana.trim() && details.ownerNameKana ? { nameKana: details.ownerNameKana } : {}),
        ...(prefillFields.ownerBirthDate && !current.birthDate && details.ownerBirthDate ? { birthDate: details.ownerBirthDate } : {}),
        ...(prefillFields.ownerPhone && !current.phone.trim() && details.ownerPhone ? { phone: compactDomesticPhone(details.ownerPhone) } : {}),
        ...(merged ? { address: merged } : {}),
      }
    })
    setDogs(current => current.map((dog, index) => {
      if (index !== dogIndex || !matchesCertificateName(dog.name, details.dogName)) return dog
      const birthDate = dog.birthDate || details.dogBirthDate
      return {
        ...dog,
        name: dog.name.trim() ? dog.name : details.dogName ?? '',
        breed: dog.breed.trim() ? dog.breed : details.dogBreed ?? '',
        ...(prefillFields.dogSex && !dog.sex && details.dogSex ? { sex: details.dogSex } : {}),
        ...(fieldSetting(form, 'subject_birth_date').enabled && birthDate ? { birthDate } : {}),
        ageYears: dog.ageYears || (details.dogBirthDate && birthDate === details.dogBirthDate ? ageFromBirthDate(birthDate, limits.dogAgeYears) : ''),
      }
    }))
  }

  const applyCertificatePrefill: ApplyCertificate = (dogIndex, dates, scan, photo) => {
    if (!form || !credentialSetting || !limits || !dogs[dogIndex]) return
    if (scan.details) fillCertificateDetails(dogIndex, scan.details)
    if (dates.expiresOn && matchesCertificateName(owner.name, scan.details?.ownerName)
      && matchesCertificateName(dogs[dogIndex].name, scan.details?.dogName)) {
      const kind = scan.vaccineType ?? 'vaccination'
      const draft = { draftId: crypto.randomUUID(), dogIndex, kind, label: certificateTitle(kind, 'ja'), issuedOn: dates.issuedOn ?? undefined, expiresOn: dates.expiresOn, verified: false, ...(photo ? { photo } : {}) }
      setNewCredentials(current => current.some(item => item.dogIndex === dogIndex && item.kind === kind && item.issuedOn === draft.issuedOn && item.expiresOn === draft.expiresOn) ? current : [...current, draft])
    }
    setStepError(null)
    setCodeError(null)
  }

  const renderCertificatePrefill = () => credentialSetting &&
    <CertificatePrefill key={dogs.length} locale={locale} dogNames={dogs.map(dog => dog.name)} ownerName={owner.name}
      fields={prefillFields} onApply={applyCertificatePrefill} onBusyChange={(index, busy) => photoBusy(`certificate-prefill-${index}`, busy)} />

  const toggleRule = (ruleId: string) => {
    setConfirmedRules((current) =>
      current.includes(ruleId) ? current.filter((id) => id !== ruleId) : [...current, ruleId],
    )
  }

  const focusStep = () => window.requestAnimationFrame(() => stepHeadingRef.current?.focus())
  const moveToStep = (step: number) => {
    setReducingDogs(false)
    setWarningKey('')
    if (step <= 1) setAcceptedGaps([])
    setCurrentStep(step)
    setStepError(null)
    setSubmitError(null)
    focusStep()
  }

  const validationForm = form && {
    ...form,
    receptionFields: form.receptionFields?.map(field => ({ ...field, required: field.required && field.fieldKey === 'customer_phone' })),
    customFieldDefinitions: form.customFieldDefinitions?.map(field => ({ ...field, required: false })),
  }
  const { customer, subjects } = form ? registrationGaps(form, owner, dogs, locale)
    : { customer: new Map<string, string>(), subjects: new Map<string, string>() }
  const enrollment = new Map<string, string>()
  if (!credentialConfirmed) {
    const target = staffEntry && confirmedCustomerId ? enrollment : customer
    target.set('credential', t('接種証明書（未確認）', 'Vaccination certificate (not checked)'))
  }
  const planRequired = form?.receptionFields?.some(field => field.fieldKey === 'plan' && field.enabled && field.required)
  if (planRequired && !planId && (!confirmedCustomerId || planNeededFor === confirmedCustomerId ||
      (staffEntry && memberDetails?.id === confirmedCustomerId && !memberDetails.data.activePlan))) {
    enrollment.set('plan', t('会員プラン', 'Membership plan'))
  }
  const gaps = new Map([...customer, ...subjects, ...enrollment])
  const stepGaps = preview ? gaps : currentStep === 1 ? customer : currentStep === DOG_STEP ? subjects
    : new Map([...gaps].filter(([key]) => !acceptedGaps.includes(key)))
  const warningFor = (entries: Map<string, string>) => JSON.stringify([store?.id, currentStep, preview?.code, [...entries], owner, dogs, confirmedCustomerId,
    subjectChoices, planId, newCredentials, confirmedCredentialIds, confirmedRules, fieldConsents])
  const currentWarningKey = warningFor(stepGaps)
  const warned = stepGaps.size > 0 && warningKey === currentWarningKey
  const warnBeforeSkipping = () => {
    if (!stepGaps.size) return false
    if (warned) {
      if (!preview) setAcceptedGaps([...new Set([...acceptedGaps, ...stepGaps.keys()])])
      setWarningKey('')
      return false
    }
    setWarningKey(currentWarningKey)
    return true
  }
  const warning = warned && <p role="alert" className="step-error registration-warning">
    {t('未入力の項目', 'Missing details')}　{[...stepGaps.values()].join(locale === 'ja' ? '、' : ', ')}<br />
    {t('あとで入力する場合は、もう一度ボタンを押してください。', 'Press the button again to continue without these details.')}
  </p>

  const ownerBlocker = () => {
    if (membershipConfirmationEnabled && memberLookupPending) return t('登録情報を確認しています…', 'Checking for an existing registration…')
    if (membershipConfirmationEnabled && memberLookupError) return t('電話番号の下で会員を再検索してください。', 'Retry the member search below the phone number.')
    if (membershipConfirmationEnabled && memberSelectionPending) return t('電話番号の下に表示されたお名前を選んでください。', 'Choose your name below the phone number.')
    const error = ownerError()
    if (error) return error
    return certificateError()
  }

  function certificateError() {
    if (newCredentialsValid) return null
    const index = newCredentials.findIndex(item => !item.expiresOn || (!item.manual && !item.verified))
    if (index >= 0 && newCredentials[index].expiresOn) return t(`証明書 ${index + 1} の日付を確認し、「証明書を確認した」にチェックしてください。`, `Check the dates and confirm certificate ${index + 1}.`)
    return t('証明書の有効期限を入力してください。', 'Enter the certificate expiry date.')
  }

  const dogBlocker = () => {
    if (!limits) return null
    const error = validateDogs(dogs, limits, validationForm ?? undefined, locale, true)
    if (error) return error
    if (newCredentials.length && new Set(dogs.map(dog => dog.name.replace(/\s/gu, ''))).size < dogs.length) {
      return t('愛犬の名前が重複しています。1頭目と2頭目のお名前を確認してください。', 'The dog names match. Check both names.')
    }
    return null
  }

  const continueToNextStep = async () => {
    if (!limits || checking || readingPhotos.size > 0) return
    if (currentStep === 0 && dogCount === null) {
      setStepError(t('利用する愛犬の頭数を選んでください。', 'Choose how many dogs are visiting.'))
      return
    }
    if (currentStep >= DOG_STEP && memberBlocked) return
    const error = currentStep === 1 ? ownerBlocker() : currentStep === DOG_STEP ? dogBlocker()
      : currentStep === RULES_STEP ? submitBlocker() : null
    if (error) {
      setWarningKey('')
      setStepError(error)
      return
    }
    setStepError(null)
    if (currentStep > 0 && warnBeforeSkipping()) return
    if (currentStep === RULES_STEP) {
      if (!store?.id) return
      setChecking(true)
      try {
        await validateReception(receptionInput())
        if (store.id !== currentStoreId.current) return
      } catch (cause) {
        if (store.id === currentStoreId.current && planRequired && !planId && confirmedCustomerId &&
            !gaps.has('plan') && cause instanceof Error && cause.message === '会員プランを選択してください。') {
          setPlanNeededFor(confirmedCustomerId)
          setWarningKey(warningFor(new Map([['plan', t('会員プラン', 'Membership plan')]])))
          return
        }
        if (store.id === currentStoreId.current) setStepError(locale === 'ja' && cause instanceof Error ? cause.message
          : t('入力内容を確認できませんでした。もう一度お試しください。', 'Could not verify the details. Please check your answers and retry.'))
        return
      } finally {
        setChecking(false)
      }
    }
    moveToStep(Math.min(currentStep + 1, REVIEW_STEP))
  }

  function ownerError() {
    if (!limits) return null
    const error = validateOwner(owner, limits, validationForm ?? undefined, locale)
    if (error || !returningCustomer) return error
    const submitted = toOwnerInput(owner, form ?? undefined)
    const saved = returningCustomer.owner
    const sameName = submitted.name.replace(/\s/gu, '') === saved.name.replace(/\s/gu, '')
    const samePhone = lookupPhone && lookupPhone.replace(/\D/gu, '') === saved.phone.replace(/\D/gu, '')
    const sameEmail = submitted.email && submitted.email.toLowerCase() === saved.email?.trim().toLowerCase()
    return sameName && (samePhone || sameEmail) ? null
      : 'お名前と登録済みの連絡先を確認してください。別のお客さまの場合は、受付確認の一覧から検索し直してください。'
  }

  const membershipError = (): string | null => {
    if (readingPhotos.size > 0) return t('写真の読み取りが終わるまでお待ちください。', 'Wait for the photo scan to finish.')
    if (!credentialUpdatesValid) return t('更新する証明書の情報を確認してください。', 'Review the information for the certificate you are updating.')
    const certificate = certificateError()
    if (certificate) return certificate
    if (confirmedCustomerId && !subjectsConfirmed) return t('愛犬の登録情報を確認し、それぞれ選択してください。', 'Choose a registered dog or add a new dog for each entry.')
    if (confirmedCustomerId && memberDetails?.id === confirmedCustomerId) {
      const used = new Set<string>()
      for (const [index, dog] of dogs.entries()) {
        const choice = subjectChoices[index]
        if (choice && used.has(choice)) return t('同じ愛犬を2回選択しています。登録確認で選び直してください。', 'Select each registered dog only once.')
        if (choice) used.add(choice)
        if (choice === null && memberDetails.data.subjects.some(subject => subject.subjectType === 'dog' && !subject.archived && subject.name.replace(/\s/gu, '') === dog.name.replace(/\s/gu, ''))) {
          return t(`${index + 1}頭目と同じ名前の愛犬が登録されています。登録済みの愛犬を選んでください。`, `Dog ${index + 1} is already registered. Select the registered dog.`)
        }
      }
    }
    return null
  }

  /** 受付を送れない理由。最終確認へ進む前と、送信の直前の両方で確かめる。 */
  const submitBlocker = (): string | null => {
    if (!limits) return null
    const error = ownerError() ?? dogBlocker() ?? membershipError()
    if (error) return error
    if (!allRulesConfirmed || !fieldConsentsComplete) return t('確認事項にチェックが入っていません。「確認事項」へ戻ってご確認ください。', 'Go back to the checklist and confirm every required item.')
    return null
  }

  const receptionInput = () => ({
    ...(gaps.size ? { acknowledgedMissingFields: [...gaps.keys()] } : {}),
    owner: toOwnerInput(owner, form ?? undefined),
    dogs: dogs.map((dog) => toDogInput(dog, form ?? undefined)),
    confirmedRules,
    ...(receptionCustomerId ? { confirmedCustomerId: receptionCustomerId } : {}),
    ...confirmedSubjects(),
    ...(planId ? { planId } : {}),
    ...certificateInput(),
    ...(fieldConsentItems.length ? { fieldConsents: fieldConsentAnswers() } : {}),
  })

  const submitReception = async () => {
    if (currentStep !== REVIEW_STEP || submitting || !limits || dogCount === null || reducingDogs) return
    if (memberBlocked) { moveToStep(1); return }
    if (stepGaps.size) { moveToStep(RULES_STEP); return }
    const blocker = submitBlocker()
    if (blocker) { setStepError(blocker); return }
    if (connection !== 'connected') {
      setSubmitError(t('受付サービスへ接続できません。再接続してからお試しください。', 'Check-in is unavailable. Reconnect and try again.'))
      return
    }

    setSubmitting(true)
    setSubmitError(null)
    try {
      const input = receptionInput()
      if (!store?.id) throw new Error('店舗を選択してから受付してください。')
      const storageKey = `field-cafe.pending-staff.${store.id}`
      if (window.localStorage.getItem(storageKey)) throw new Error('前回の受付結果を確認してください。')
      const staged = await stageStaffReception(input)
      // Keep the code before confirming so a lost response can be recovered.
      window.localStorage.setItem(storageKey, staged.code)
      if (currentStoreId.current !== store.id) return
      setPendingStaffCode(staged.code)
      const result = await confirmPreReception(staged.code, fieldConsentAnswers(), input)
      window.localStorage.removeItem(storageKey)
      if (currentStoreId.current !== store.id) return
      setPendingStaffCode(null)
      setReceipt(result)
      setReceiptCredential(credentialOutcome())
    } catch (error) {
      setSubmitError(locale === 'ja' && error instanceof Error ? error.message : t('受付を登録できませんでした', 'Could not complete check-in. Ask staff to check the result.'))
    } finally {
      setSubmitting(false)
    }
  }

  const resetReception = () => {
    if (returningCustomer && onCancel) { onCancel(); return }
    setLocale('ja')
    setReducingDogs(false)
    setWarningKey('')
    setAcceptedGaps([])
    setPlanNeededFor('')
    setCurrentStep(0)
    setDogCount(null)
    setOwner(EMPTY_OWNER)
    setDogs([emptyDog()])
    setConfirmedRules([])
    setFieldConsents({})
    setNewCredentials([])
    setCredentialUpdates([])
    setStepError(null)
    setSubmitError(null)
    setReceipt(null)
    setReceiptCredential(null)
    void loadForm(undefined, true)
    setCodeEntryOpen(false)
    setCode('')
    setPreview(null)
    setCodeError(null)
    focusStep()
  }

  const openCodeEntry = () => {
    setFieldConsents({})
    setWarningKey('')
    setCodeEntryOpen(true)
    setCode('')
    setPreview(null)
    setCodeError(null)
    setStepError(null)
    focusStep()
  }

  const closeCodeEntry = () => {
    setWarningKey('')
    if (onCancel) { onCancel(); return }
    // 覗いた内容を残さない。次のお客さまの画面に前の人が出ないように。
    setCodeEntryOpen(false)
    setReducingDogs(false)
    setCode('')
    setPreview(null)
    setCodeError(null)
    setDogCount(null)
    setOwner(EMPTY_OWNER)
    setDogs([emptyDog()])
    setNewCredentials([])
    setConfirmedRules([])
    setFieldConsents({})
    focusStep()
  }

  /** 受付コードの中身を引き、確認用の入力欄に写す。 */
  const lookUpCode = async (value = code) => {
    const entered = value.replace(/\D/g, '')
    if (entered.length !== PRE_RECEPTION_CODE_LEN) {
      setCodeError(t(`受付コードは${PRE_RECEPTION_CODE_LEN}桁の数字です。もう一度ご確認ください。`, `Enter the ${PRE_RECEPTION_CODE_LEN}-digit check-in code.`))
      return
    }
    setCodeBusy(true)
    setCodeError(null)
    setLinkedPreviewCustomerId('')
    const storeId = store?.id
    try {
      const found = await fetchPreReception(entered)
      if (currentStoreId.current !== storeId) return
      const draft = found.reception
      setNewCredentials([])
      setPreview(found)
      setDogCount(found.dogCount)
      const loadedAddress = draft?.owner.address ?? found.owner.address
      // お客さまが入れた住所をそのまま見せる。郵便番号の検索で番地を上書きしない。
      if (loadedAddress?.postalCode) certificatePostalCode.current = normalizePostalCode(loadedAddress.postalCode)
      setOwner({
        ...(draft?.owner ?? found.owner),
        email: draft?.owner.email ?? found.owner.email ?? '',
        address: loadedAddress,
      })
      setDogs(
        (draft?.dogs ?? found.dogs).map((dog) => ({ ...dog, ageYears: String(dog.ageYears ?? '') })),
      )
      setConfirmedRules(found.confirmedRules)
    } catch (error) {
      setPreview(null)
      // A confirmed code no longer has a pending preview. Its receipt can be
      // recovered on another staff device without submitting it again.
      try {
        const result = await fetchPreReceptionResult(entered)
        if (storeId && currentStoreId.current === storeId && result.status === 'confirmed' && result.reception) {
          if (window.localStorage.getItem(`field-cafe.pending-staff.${storeId}`) === entered) {
            window.localStorage.removeItem(`field-cafe.pending-staff.${storeId}`)
            setPendingStaffCode(null)
          }
          setReceipt({ ...result.reception, status: 'accepted' })
          return
        }
      } catch { /* Keep the original lookup error. */ }
      setCodeError(locale === 'ja' && error instanceof Error ? error.message : t('受付コードを確認できませんでした', 'Could not find that code. Check the digits and try again.'))
    } finally {
      setCodeBusy(false)
    }
  }

  useEffect(() => {
    if (initialCode && form && connection === 'connected' && autoLookupCode.current !== initialCode) {
      autoLookupCode.current = initialCode
      void lookUpCode(initialCode)
    }
  }, [initialCode, form, connection])

  useEffect(() => {
    const draft = preview?.reception
    if (!draft) {
      restoredDraftCode.current = null
      restoredLinksCode.current = null
      return
    }
    if (membershipConfirmationEnabled && confirmedCustomerId !== (draft.confirmedCustomerId ?? '')) return
    if (restoredDraftCode.current !== preview.code) {
      restoredDraftCode.current = preview.code
      setPlanId(draft.planId ?? '')
      setFieldConsents(Object.fromEntries((draft.fieldConsents ?? [])
        .filter(answer => fieldConsentItems.some(item => item.consentKey === answer.consentKey && item.termsVersion === answer.termsVersion && item.label === answer.label && (item.body ?? null) === (answer.body ?? null)))
        .map(answer => [answer.consentKey, answer.accepted])))
      setNewCredentials((draft.newCredentials ?? []).map(credential => ({ ...credential, draftId: crypto.randomUUID(), manual: !credential.verified })))
    }
    if (restoredLinksCode.current !== preview.code && (!membershipConfirmationEnabled || !draft.confirmedCustomerId || memberDetails?.id === draft.confirmedCustomerId)) {
      restoredLinksCode.current = preview.code
      setSubjectChoices(draft.confirmedSubjectIds ?? [])
      setConfirmedCredentialIds(draft.confirmedCredentialIds ?? [])
      setCredentialUpdates((draft.credentialUpdates ?? []).map(update => ({ ...update, manual: update.verified !== true })))
    }
  }, [preview, confirmedCustomerId, memberDetails?.id, membershipConfirmationEnabled])

  const confirmCode = async () => {
    if (!preview || staffHandoff || returningLookupPending || memberBlocked || reducingDogs || !fieldConsentsComplete || !limits) return
    const error = validateOwner(owner, limits, validationForm ?? undefined, locale) ?? dogBlocker() ?? membershipError()
    if (error) { setWarningKey(''); setCodeError(error); return }
    setCodeError(null)
    if (warnBeforeSkipping()) return
    if (connection !== 'connected') {
      setCodeError(t('受付サービスへ接続できません。再接続してからお試しください。', 'Check-in is unavailable. Reconnect and try again.'))
      return
    }
    setCodeBusy(true)
    setCodeError(null)
    try {
      const result = await confirmPreReception(preview.code, fieldConsentAnswers(), receptionInput())
      if (store?.id && window.localStorage.getItem(`field-cafe.pending-staff.${store.id}`) === preview.code) {
        window.localStorage.removeItem(`field-cafe.pending-staff.${store.id}`); setPendingStaffCode(null)
      }
      setReceipt(result)
      setReceiptCredential(credentialOutcome())
    } catch (error) {
      setCodeError(locale === 'ja' && error instanceof Error ? error.message : t('受付を登録できませんでした', 'Could not complete check-in. Ask staff to check the result.'))
    } finally {
      setCodeBusy(false)
    }
  }

  const checkPendingResult = async () => {
    if (!pendingStaffCode || !store?.id) return
    const storeId = store.id
    const savedCode = pendingStaffCode
    setPendingResultBusy(true)
    setPendingResultMessage(null)
    try {
      const result = await fetchPreReceptionResult(savedCode)
      if (currentStoreId.current !== storeId || window.localStorage.getItem(`field-cafe.pending-staff.${storeId}`) !== savedCode) return
      if (result.status === 'confirmed' && result.reception) {
        window.localStorage.removeItem(`field-cafe.pending-staff.${storeId}`)
        setPendingStaffCode(null)
        setReceipt({ ...result.reception, status: 'accepted' })
      } else if (result.status === 'pending') {
        setCode(savedCode); setCodeEntryOpen(true); setPreview(null)
        setPendingResultMessage('未受付です。受付コードを確認して内容を確認してください。')
      } else {
        setPendingResultMessage('受付の結果を確認中です。受付一覧で状態を確認し、必要に応じて復旧してください。')
      }
    } catch (error) {
      if (currentStoreId.current === storeId) setPendingResultMessage(error instanceof Error ? error.message : '受付結果を確認できませんでした。')
    } finally {
      setPendingResultBusy(false)
    }
  }

  const renderPendingStaff = () => pendingStaffCode && <div role="alert">
    <p>前回の受付コード {pendingStaffCode} の結果を確認してください。受付履歴または受付一覧で状態を確認するまで、同じお客さまを再登録しないでください。</p>
    <button type="button" disabled={pendingResultBusy} onClick={() => void checkPendingResult()}>{t('受付結果を確認', 'Check the previous result')}</button>
    {pendingResultMessage && <p>{pendingResultMessage}</p>}
    <button type="button" onClick={() => { if (store?.id) window.localStorage.removeItem(`field-cafe.pending-staff.${store.id}`); setPendingStaffCode(null) }}>{t('受付状況を確認して解除', 'Clear after checking the result')}</button>
  </div>

  const renderPlanSelection = () => form?.receptionFields.some(field => field.fieldKey === 'plan' && field.enabled) && <label className="field"><span>{t('会員プラン（登録済みの場合は選択不要）', 'Membership plan (skip if already enrolled)')}</span><ChoiceSelect label={t('会員プラン', 'Membership plan')} value={planId} onChange={setPlanId} options={[{ value: '', label: t('登録済み、または選択しない', 'Already enrolled or skip') }, ...(form.membershipPlans ?? []).map(plan => ({ value: plan.id, label: `${plan.name}${plan.feeJpy !== 0 ? t('（Field で料金・登録を確認）', ' (ask staff about registration)') : ''}`, disabled: plan.feeJpy !== 0 }))]} /></label>

  const renderFieldConsents = () => fieldConsentItems.length > 0 && (
    <fieldset className="rules-list field-consents" aria-labelledby="field-consents-title">
      <p id="field-consents-title" className="field-consents-title">{t('お客さま登録の確認事項', 'Guest registration checklist')}</p>
      {guestAgreedConsents.size > 0 && <p className="field-consents-note">{guestAgreedConsents.size === fieldConsentItems.length
        ? t('すべての項目に、お客さまが事前受付で同意済みです。', 'The guest agreed to every item during pre-check-in.')
        : t('「同意済み」の項目は、お客さまが事前受付で同意しています。残りの項目を確認してください。', 'Items marked “Agreed” were agreed during pre-check-in. Confirm the rest.')}</p>}
      {fieldConsentItems.map((item) => {
        const agreed = guestAgreedConsents.has(item.consentKey)
        return <label key={item.consentKey} className={`${consentAccepted(item.consentKey) ? 'is-checked' : ''}${agreed ? ' is-guest-agreed' : ''}`}>
          <input type="checkbox" checked={consentAccepted(item.consentKey)} disabled={agreed}
            onChange={(event) => setFieldConsents((current) => ({ ...current, [item.consentKey]: event.target.checked }))} />
          <span className="check-box" aria-hidden="true">✓</span>
          <span><strong>{item.label}{item.required && !agreed && t('（必須）', ' (required)')}</strong>{agreed && <em className="guest-agreed-badge">{t('お客さま同意済み', 'Agreed by guest')}</em>}{item.body && <small>{item.body}</small>}</span>
        </label>
      })}
    </fieldset>
  )

  const renderMemberLookup = () => <>
    {memberLookupPending && <p role="status">{t('登録情報を確認しています…', 'Checking for an existing registration…')}</p>}
    {memberLookupError && <div>
      <p role="alert">{t('登録情報を確認できませんでした。', 'Could not check for an existing registration.')}</p>
      <button type="button" className="retry-api" onClick={retryLookup}>
        {t('会員を再検索する', 'Retry member search')}
      </button>
    </div>}
    {memberCandidates.length > 0 && <fieldset className="credential-section" disabled={codeBusy || submitting}>
      <legend>{t('お名前を選んでください', 'Choose your name')}</legend>
      <ChoiceSelect label={t('登録済みのお名前', 'Registered names')} value={chosen?.customerId ?? ''}
        onChange={id => {
          const candidate = memberCandidates.find(item => item.customerId === id)
          if (!candidate) return
          if (!lookupName || suggestedName) {
            setOwner(current => ({ ...current, name: candidate.name }))
            setSuggestedName(candidate.name)
          }
          setChosenCustomerId(id)
          setCodeError(null)
          setStepError(null)
        }}
        options={memberCandidates.map(item => ({ value: item.customerId, label: item.name }))} />
    </fieldset>}
  </>

  const changeOwner = (nextOwner: ReceptionOwnerInput) => {
    if (nextOwner.name !== owner.name) {
      setChosenCustomerId('')
      setSuggestedName('')
    }
    if (nextOwner.address !== owner.address) {
      addressRevision.current += 1
      setPostalMessage('')
      setPostalCandidates([])
    }
    setOwner(nextOwner)
  }

  const renderPhone = () => form && <OwnerPhone form={form} locale={locale} phone={owner.phone} onChange={value => {
    const phone = compactDomesticPhone(value)
    if (phone === owner.phone) return
    setChosenCustomerId('')
    setOwner(current => ({ ...current, phone, name: suggestedName && current.name === suggestedName ? '' : current.name }))
    setSuggestedName('')
  }}>
    {renderMemberLookup()}
  </OwnerPhone>

  const renderMemberConfirmation = () => <>
    {subjectError && <div>
      <p role="alert">{t(subjectError, 'Could not load the registered dogs. Ask staff for help.')}</p>
      <button type="button" className="retry-api" onClick={() => setSubjectRetry(value => value + 1)}>
        {t('愛犬の登録情報を再取得する', 'Retry loading registered dogs')}
      </button>
    </div>}
    {confirmedCustomerId && !memberDetails && !subjectError && <p role="status">{t('愛犬の登録情報を確認しています…', 'Loading the registered dogs…')}</p>}
    {memberDetails?.id === confirmedCustomerId && dogs.map((dog, index) => <label key={index}>{t(`愛犬「${dog.name}」の登録確認`, `Registration for ${dog.name}`)}
      <ChoiceSelect label={t(`愛犬 ${dog.name} の登録確認`, `Registration for ${dog.name}`)} value={subjectChoices[index] === undefined ? '' : subjectChoices[index] === null ? 'new' : `existing:${subjectChoices[index]}`} onChange={value => {
        // 撮影済みの証明書は愛犬の入力より前の段階で控えたもの。ここで外すと戻らないと直せないので、登録済みの分だけ選び直す。
        setConfirmedCredentialIds([]); setCredentialUpdates([])
        setSubjectChoices(current => { const next = [...current]; next[index] = value === 'new' ? null : value.startsWith('existing:') ? value.slice(9) : undefined; return next })
      }} options={[{ value: '', label: t('選択してください', 'Select a dog') }, { value: 'new', label: t('新規登録する', 'Register a new dog') }, ...memberDetails.data.subjects.filter(subject => subject.subjectType === 'dog' && !subject.archived && (!onlyEnteredDogs || subject.name.replace(/\s/gu, '') === dog.name.replace(/\s/gu, ''))).map(subject => ({ value: `existing:${subject.id}`, label: subject.name }))]} />
    </label>)}
    {!onlyEnteredDogs && credentialSetting && memberDetails?.id === confirmedCustomerId && memberDetails.data.credentials.some(item => !item.archived && (!item.subjectId || subjectChoices.includes(item.subjectId))) && <fieldset className="credential-section" disabled={submitting || codeBusy}><legend>{t('登録済みの証明書', 'Certificates on file')}</legend>
      {memberDetails?.id === confirmedCustomerId && memberDetails.data.credentials.filter(item => !item.archived && (!item.subjectId || subjectChoices.includes(item.subjectId))).map(item => {
        const update = credentialUpdates.find(entry => entry.id === item.id)
        return <div key={item.id}><label><input type="checkbox" checked={confirmedCredentialIds.includes(item.id)} onChange={event => {
          setConfirmedCredentialIds(current => event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))
          if (!event.target.checked) setCredentialUpdates(current => current.filter(entry => entry.id !== item.id))
        }} />{item.label} · {memberDetails.data.subjects.find(subject => subject.id === item.subjectId)?.name ?? t('会員本人', 'Guest')} · {t('有効期限', 'Expiry date')} {item.expiresOn ?? t('未登録', 'No date')} · {item.verifiedAt ? t('確認記録あり', 'Verified') : t('確認記録なし', 'Not yet verified')}</label>
        {confirmedCredentialIds.includes(item.id) && !update && <button type="button" className="credential-action" disabled={!item.updatedAt} onClick={() => setCredentialUpdates(current => [...current, { id: item.id, expectedUpdatedAt: item.updatedAt!, label: item.label, issuedOn: item.issuedOn, expiresOn: item.expiresOn, verified: null }])}>{t('この証明書を更新', 'Update this certificate')}</button>}
        {update && <fieldset><legend>{item.label}の更新</legend>
          <CredentialPhoto locale={locale} label={t(`${item.label} の更新`, `Update ${item.label}`)} dates={update} disabled={submitting || codeBusy} expectedType={vaccinationType(item.kind)}
            onBusyChange={busy => photoBusy(item.id, busy)}
            onChange={dates => setCredentialUpdates(current => current.map(entry => entry.id === item.id ? { ...entry, ...dates, verified: null } : entry))} />
          {!update.manual && <label><input type="checkbox" checked={update.verified === true} onChange={event => setCredentialUpdates(current => current.map(entry => entry.id === item.id ? { ...entry, verified: event.target.checked ? true : null } : entry))} />{t('更新した証明書を確認した', 'I checked the updated certificate')}</label>}
          <button type="button" className="credential-action credential-action-quiet" onClick={() => setCredentialUpdates(current => current.filter(entry => entry.id !== item.id))}>{t('更新を取り消す', 'Cancel update')}</button>
        </fieldset>}</div>
      })}
    </fieldset>}
  </>

  /** 証明書の撮影と控え。愛犬の入力より前（お客さま情報の段階）で出す。 */
  const renderCredentialCapture = () => <>
    {credentialSetting && <fieldset className="credential-section" disabled={submitting || codeBusy}><legend>{t(`${credentialSetting.label}の確認`, `Verify ${fieldLabel(credentialSetting.label).toLowerCase()}`)}{credentialSetting.required && t('（必須）', ' (required)')}</legend>
      <p>{t('狂犬病や混合ワクチンの接種証明書に記載された接種日と有効期限を読み取ります。手入力した日付はスタッフが後から確認します。', 'Scan the vaccination and expiry dates printed on a rabies or combination vaccine certificate. Staff will verify manually entered dates.')}</p>
      <button type="button" className="primary-button" onClick={() => setNewCredentials(current => [...current, { draftId: crypto.randomUUID(), dogIndex: 0, kind: 'vaccination', label: certificateTitle('vaccination', 'ja'), verified: false }])} disabled={readingPhotos.size > 0}>{t('証明書を追加する', 'Add a certificate')}</button>
        {newCredentials.map((item, index) => <div className="credential-card" key={item.draftId}>
          <label>{t('対象の愛犬', 'Dog covered by this certificate')}<ChoiceSelect label={t(`証明書 ${index + 1} の愛犬`, `Dog for certificate ${index + 1}`)} value={String(item.dogIndex)} onChange={value => setNewCredentials(current => current.map((entry, i) => i === index ? { ...entry, dogIndex: Number(value), verified: false } : entry))} options={dogOptions} /></label>
          <div className="credential-type-choice">{t('接種証明書の種類', 'Type of vaccination certificate')}<ChoiceSelect label={t(`証明書 ${index + 1} の種類`, `Type of certificate ${index + 1}`)} value={vaccinationType(item.kind) ?? 'vaccination'}
            options={['vaccination', 'rabies', 'combination_vaccination'].map(kind => ({ value: kind, label: kind === 'vaccination' ? t('種類未指定', 'Type unspecified') : certificateTitle(kind, locale), disabled: readingPhotos.has(item.draftId) }))}
            onChange={kind => setNewCredentials(current => current.map(entry => entry.draftId === item.draftId ? { ...entry, kind, label: certificateTitle(kind, 'ja'), verified: false } : entry))} /></div>
          <CredentialPhoto locale={locale} label={t(`証明書 ${index + 1} `, `Certificate ${index + 1}`)} dates={item} disabled={submitting || codeBusy} includeDetails initialPhoto={item.photo}
            onBusyChange={busy => photoBusy(item.draftId, busy)}
            onRead={(result, photo) => {
              if (!result) {
                if (item.photo) setNewCredentials(current => current.map(entry => entry.draftId === item.draftId ? { ...entry, photo: undefined } : entry))
                return
              }
              if (result.details) fillCertificateDetails(item.dogIndex, result.details)
              const kind = result.vaccineType ?? 'vaccination'
              setNewCredentials(current => current.map(entry => entry.draftId === item.draftId ? { ...entry, kind, label: certificateTitle(kind, 'ja'), photo: photo ?? undefined } : entry))
            }}
            onChange={dates => setNewCredentials(current => current.map((entry, i) => i === index ? { ...entry, manual: dates.manual ?? entry.manual, issuedOn: dates.issuedOn === undefined ? entry.issuedOn : dates.issuedOn ?? undefined, expiresOn: dates.expiresOn === undefined ? entry.expiresOn : dates.expiresOn ?? undefined, verified: false } : entry))} />
          {!item.manual && <label><input type="checkbox" checked={item.verified} onChange={event => setNewCredentials(current => current.map((entry, i) => i === index ? { ...entry, verified: event.target.checked } : entry))} />{t('証明書を確認した', 'I checked the certificate')}</label>}
          <button type="button" className="credential-action credential-action-remove" disabled={readingPhotos.size > 0} onClick={() => setNewCredentials(current => current.filter((_, i) => i !== index))}>{t('この証明書を削除', 'Remove this certificate')}</button>
        </div>)}
    </fieldset>}
  </>

  const manualCredentials = [...newCredentials, ...credentialUpdates].filter(item => item.manual)
  const renderManualCredentialReminder = () => manualCredentials.length > 0 && (
    <section className="credential-manual-reminder" aria-label={t('スタッフの目視確認', 'Staff verification')}>
      <strong>{t('手入力した証明書は、スタッフが後から確認します', 'Staff will verify manually entered certificates')}</strong>
      <p>{t(`手入力した証明書が${manualCredentials.length}件あります。未確認のまま受付を進められます。スタッフは証明書の原本と照合し、必要に応じて日付を修正してください。`, 'You can continue now. Staff will compare the dates you entered with the original certificates.')}</p>
    </section>
  )

  const renderCodeEntry = () => (
    <section className="checkin-card code-entry" aria-labelledby="step-heading">
      <header className="step-heading">
        <span>Code</span>
        <div>
          <h2 id="step-heading" ref={stepHeadingRef} tabIndex={-1}>{preview ? t('事前受付内容を確認する', 'Review pre-check-in') : t('事前受付コードを入力する', 'Enter a pre-check-in code')}</h2>
          <p>{preview ? t('お客さまの入力内容を確認し、必要な項目を補ってください。', 'Review your details and complete any missing fields.') : t('スマートフォンの画面に表示された6桁の受付コードを入力してください。', 'Enter the six-digit code shown on your phone.')}</p>
        </div>
      </header>
      <div className="step-body" onChangeCapture={() => setWarningKey('')}>
        {!preview ? (
          <div className="code-form">
            <label className="field code-field">
              <span>{t('受付コード', 'Check-in code')} <b>{t('必須', 'Required')}</b></span>
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]*"
                maxLength={PRE_RECEPTION_CODE_LEN}
                value={code}
                onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, PRE_RECEPTION_CODE_LEN))}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void lookUpCode()
                  }
                }}
                placeholder="000000"
              />
            </label>
            <button type="button" className="primary-button" onClick={() => void lookUpCode()} disabled={codeBusy}>
              {codeBusy ? t('確認中…', 'Checking…') : t('内容を確認する', 'Review details')}<span aria-hidden="true">→</span>
            </button>
          </div>
        ) : staffHandoff ? (
          <p role="status">{t('再来店の受付です。受付コード ', 'Show your return-visit code ')}<strong>{preview.code}</strong>{t('をスタッフにお伝えください。', ' to staff.')}</p>
        ) : (
          <div className="code-review" aria-live="polite">
            <p className="code-review-lead">
              {t('受付コード ', 'Check-in code ')}<strong>{preview.code}</strong>{t(' の内容です。お間違いがなければ受付してください。', '. Review your details before checking in.')}
            </p>
            <dl className="code-review-fields">
              {preview.owner.name && <div><dt>{t('お名前', 'Name')}</dt><dd>{preview.owner.name}<small>{preview.owner.nameKana}</small></dd></div>}
              {!preview.owner.name && preview.owner.nameKana && <div><dt>{t('フリガナ', 'Name in kana')}</dt><dd>{preview.owner.nameKana}</dd></div>}
              {preview.owner.phone && <div><dt>{t('電話番号', 'Phone number')}</dt><dd>{preview.owner.phone}</dd></div>}
              {!preview.owner.name && preview.owner.email && <div><dt>{t('メールアドレス', 'Email address')}</dt><dd>{preview.owner.email}</dd></div>}
              {addressSummary && <div><dt>{t('住所', 'Address')}</dt><dd>{addressSummary}</dd></div>}
              <div><dt>{t('ご利用コース', 'Admission pass')}</dt><dd>{t('愛犬 ', '')}{receptionDogCount(dogCount ?? preview.dogCount, locale)} / {amount(dogCount !== preview.dogCount && course ? course.amount : preview.totalAmount)}</dd></div>
              <div>
                <dt>{t('愛犬', 'Dogs')}</dt>
                <dd>
                  <ul className="code-review-dogs">
                    {dogs.map((dog, index) => (
                      <li key={index}>
                        <strong>{dog.name}</strong>
                        <span>{dog.breed || t('犬種未入力', 'Breed not entered')} / {!dog.ageYears ? t('年齢未入力', 'Age not entered') : dog.ageYears + t('歳', ' years')} / {sexName(dog.sex)}</span>
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
              <div>
                <dt>{t('ご利用前の確認', 'Before you visit')}</dt>
                <dd>{preview.confirmedRules.length + guestAgreedConsents.size} {t('項目 確認済み', 'confirmed')}</dd>
              </div>
            </dl>
            {renderDogReduction(true)}
            {preview.returningVisit && (linkedPreviewCustomerId
              ? <div>
                <p role="status">登録済みのお客さま情報を呼び出しました。</p>
                <button type="button" className="refresh-button" onClick={() => {
                  setLinkedPreviewCustomerId('')
                  setOwner({ ...preview.owner, email: preview.owner.email ?? '' })
                  setFieldConsents({})
                }}>お客さまを選び直す</button>
              </div>
              : <ReturningCustomerLookup key={preview.code} limits={form?.limits} initialContact={preview.owner.phone || preview.owner.email || ''}
                initialNameKana={preview.owner.phone || preview.owner.email ? '' : preview.owner.nameKana} onSelect={candidate => {
                setLinkedPreviewCustomerId(candidate.customerId)
                setOwner({
                  ...candidate.owner,
                  nameKana: candidate.owner.nameKana || preview.owner.nameKana,
                  phone: candidate.owner.phone || preview.owner.phone,
                  email: candidate.owner.email || preview.owner.email || '',
                  address: candidate.owner.address ?? preview.owner.address,
                })
                setFieldConsents({})
              }} />)}
            {form && <>
              <h3>{t('お客さま情報の確認・追加入力', 'Review or complete guest details')}</h3>
              {renderPhone()}
              {renderCertificatePrefill()}
              {renderCredentialCapture()}
              {renderMemberConfirmation()}
              {renderPlanSelection()}
              <OwnerFields locale={locale} form={form} owner={owner} onChange={changeOwner} />
              {dogs.map((dog, index) => <fieldset className="dog-card" key={index}>
                <legend>{t(`${dog.name}の追加入力`, `Additional details for ${dog.name}`)}</legend>
                <div className="field-grid">
                  {!preview.dogs[index]?.breed && <label className="field"><span>{t('犬種', 'Breed')}</span>
                    <input value={dog.breed} onChange={event => updateDog(index, 'breed', event.target.value)} />
                  </label>}
                  {preview.dogs[index]?.ageYears == null && <label className="field"><span>{t('年齢', 'Age')}</span>
                    <input type="number" inputMode="numeric" min={limits?.dogAgeYears.min} max={limits?.dogAgeYears.max}
                      value={dog.ageYears} onChange={event => updateDog(index, 'ageYears', event.target.value)} />
                  </label>}
                  {(['birthDate', 'note', 'sex'] as const).map((key) => {
                    const field = fieldSetting(form, key === 'birthDate' ? 'subject_birth_date' : key === 'note' ? 'subject_note' : 'subject_sex', key, key === 'sex')
                    if (!field.enabled) return null
                    if (key === 'birthDate') return <BirthDateField key={key} label={fieldLabel(field.label)} required={field.required}
                      locale={locale} value={dog.birthDate ?? ''} onChange={value => updateDog(index, 'birthDate', value)} />
                    return <label className="field" key={key}><span>{fieldLabel(field.label)} {field.required && <b>{t('必須', 'Required')}</b>}</span>
                      {key === 'sex' ? <ChoiceSelect label={t('性別', 'Sex')} value={dog.sex} onChange={(value) => updateDog(index, 'sex', value as DogForm['sex'])} options={[{ value: '', label: t('未選択', 'Select') }, { value: 'male', label: t('オス', 'Male') }, { value: 'female', label: t('メス', 'Female') }]} />
                        : <input type="text" value={dog[key] ?? ''} onChange={(e) => updateDog(index, key, e.target.value)} />}
                    </label>
                  })}
                  <CustomFields locale={locale} definitions={form.customFieldDefinitions} entity="customer_subject" values={dog.customFields} onChange={(values) => updateDog(index, 'customFields', values)} />
                </div>
              </fieldset>)}
            </>}
            {renderFieldConsents()}
            {renderManualCredentialReminder()}
            <p className="code-review-note">{t('施設で指定された接種証明書をご提示ください。', 'Please show staff the vaccination certificates required by the facility.')}</p>
          </div>
        )}
      </div>
      {warning}
      {codeError && <><p className="step-error" role="alert">{codeError}</p>{preview && <button type="button" className="retry-api" onClick={() => void loadForm()}>{t('確認事項を読み直す', 'Reload the checklist')}</button>}</>}
      {connection === 'error' && (
        <button type="button" className="retry-api" onClick={retry}>{t('受付サービスへ再接続する', 'Reconnect to check-in')}</button>
      )}
      <footer className="step-actions">
        <button type="button" className="back-button" onClick={closeCodeEntry}>
          {preview ? t('やめる', 'Cancel') : t('はじめの画面へ戻る', 'Back to start')}
        </button>
        {preview && !staffHandoff ? (
          <button type="button" className="primary-button" onClick={() => void confirmCode()} disabled={codeBusy || returningLookupPending || reducingDogs || memberBlocked || !fieldConsentsComplete}>
            {codeBusy ? t('受付票を発行中…', 'Issuing your receipt…') : warned ? t('このまま受付する', 'Check in anyway') : t('この内容で受付する', 'Check in')}<span aria-hidden="true">→</span>
          </button>
        ) : (
          <span />
        )}
      </footer>
    </section>
  )

  const renderCurrentStep = () => {
    if (!form || !limits) return null

    if (currentStep === 0) {
      return (
        <>
          <div className="course-options">
            {form.courses.map((option) => (
              <label
                className={`course-option ${dogCount === option.dogCount ? 'is-selected' : ''}`}
                key={option.dogCount}
              >
                <input
                  type="radio"
                  name="courseSize"
                  value={option.dogCount}
                  checked={dogCount === option.dogCount}
                  onChange={() => selectCourse(option.dogCount)}
                />
                <span className="course-dog-count">{receptionCourse(option, locale).title}</span>
                <strong>{amount(option.amount)}</strong>
                <small>{receptionCourse(option, locale).note}</small>
                <span className="selection-mark" aria-hidden="true">✓</span>
              </label>
            ))}
          </div>
          {!returningCustomer && <div className="precheck-link">
            <span>{t('スマートフォンで事前受付を済ませた方', 'Already checked in online?')}</span>
            <button type="button" onClick={openCodeEntry}>{t(t('事前受付コードを入力する', 'Enter a pre-check-in code'), 'Enter a pre-check-in code')}</button>
          </div>}
        </>
      )
    }

    if (currentStep === 1) return <>
      {returningCustomer && <p>登録済みのお客さま情報を呼び出しました。内容をご確認ください。</p>}
      {renderPhone()}
      {renderCertificatePrefill()}
      {renderCredentialCapture()}
      <OwnerFields locale={locale} form={form} owner={owner} onChange={changeOwner} addressAssist={
        <div className="address-guidance">
          <p role="status">{postalMessage ? {
                searching: t('住所を検索しています…', 'Looking up the postal code…'),
                filled: t('住所を入力しました。番地・建物名を追記してください。', 'Address filled in. Check the street and add the building or room number if needed.'),
                choose: t('住所の候補を選んでください。', 'Choose an address from the results.'),
                missing: t('住所が見つかりません。郵便番号を確認するか、手入力してください。', 'No address found. Check the postal code or enter your address by hand.'),
                error: t('住所を取得できませんでした。再検索するか、手入力してください。', 'Could not look up the address. Try again or enter it by hand.'),
              }[postalMessage] : t('郵便番号を7桁入力すると住所を自動入力します。', 'Enter your seven-digit postal code to look up your address.')}</p>
          {postalCandidates.length > 1 && <label className="field">
            <span>{t('住所の候補', 'Address matches')}</span>
            <ChoiceSelect label={t('住所の候補', 'Address matches')} value="" onChange={(value) => {
              const selected = postalCandidates[Number(value)]
              if (!selected) return
              addressRevision.current += 1
              setOwner((current) => current.address ? { ...current, address: mergePostalAddress(current.address, selected) } : current)
              setPostalCandidates([])
              setPostalMessage('filled')
            }} options={postalCandidates.map((candidate, index) => ({ value: String(index), label: `${candidate.state}${candidate.city}${candidate.address1}` }))} />
          </label>}
          <button type="button" className="retry-api" disabled={!/^\d{7}$/.test(normalizePostalCode(postalCode))} onClick={() => { certificatePostalCode.current = ''; setPostalRetry((value) => value + 1) }}>{t('郵便番号から再検索', 'Look up postal code again')}</button>
        </div>
      } />
    </>

    if (currentStep === DOG_STEP) {
      return (
        <div className="dog-cards">
          {memberBlocked && renderMemberLookup()}
          {dogs.map((dog, index) => (
            <fieldset className="dog-card" key={index}>
              <legend><span>Dog</span>{String(index + 1).padStart(2, '0')}</legend>
              <div className="field-grid dog-grid">
                <label className="field">
                  <span>{fieldLabel(fieldSetting(form, 'subject_name', '愛犬のお名前', true).label)} <b>{t('必須', 'Required')}</b></span>
                  <input value={dog.name} onChange={(event) => updateDog(index, 'name', event.target.value)} placeholder={t('モカ', 'Mocha')} />
                </label>
                <label className="field">
                  <span>{t('犬種', 'Breed')} <b>{t('必須', 'Required')}</b></span>
                  <input value={dog.breed} onChange={(event) => updateDog(index, 'breed', event.target.value)} placeholder={t('トイプードル', 'Toy poodle')} />
                </label>
                <label className="field field-compact">
                  <span>{t('年齢', 'Age')} <b>{t('必須', 'Required')}</b></span>
                  <span className="input-suffix">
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
                {fieldSetting(form, 'subject_sex', '性別', true).enabled && <label className="field field-compact">
                  <span>{fieldLabel(fieldSetting(form, 'subject_sex', '性別', true).label)} {fieldSetting(form, 'subject_sex', '性別', true).required && <b>{t('必須', 'Required')}</b>}</span>
                  <ChoiceSelect label={t('性別', 'Sex')} value={dog.sex} onChange={(value) => updateDog(index, 'sex', value as DogForm['sex'])} options={[{ value: '', label: t('未選択', 'Select') }, { value: 'male', label: t('オス', 'Male') }, { value: 'female', label: t('メス', 'Female') }]} />
                </label>}
                {(['birthDate', 'note'] as const).map((key) => {
                  const field = fieldSetting(form, key === 'birthDate' ? 'subject_birth_date' : 'subject_note')
                  if (!form.receptionFields || !field.enabled) return null
                  if (key === 'birthDate') return <BirthDateField key={key} label={fieldLabel(field.label)} required={field.required}
                    locale={locale} value={dog.birthDate ?? ''} onChange={value => updateDog(index, 'birthDate', value)} />
                  return <label className="field" key={key}>
                    <span>{fieldLabel(field.label)} {field.required && <b>{t('必須', 'Required')}</b>}</span>
                    {<input type="text" value={dog.note ?? ''} maxLength={2000} onChange={(e) => updateDog(index, 'note', e.target.value)} />}
                  </label>
                })}
                <CustomFields locale={locale} definitions={form.customFieldDefinitions} entity="customer_subject" values={dog.customFields} onChange={(values) => updateDog(index, 'customFields', values)} />
              </div>
              {validateDog(index, dog, limits, form, locale) === null && (
                <p className="dog-card-status" aria-hidden="true">{t('入力できました', 'Details complete')}</p>
              )}
            </fieldset>
          ))}
        </div>
      )
    }

    if (currentStep === REVIEW_STEP) {
      const credential = credentialOutcome()
      const edit = (step: number, label: string) => (
        <button type="button" className="review-edit" onClick={() => moveToStep(step)} aria-label={t(`${label}を変更`, `Edit ${label}`)}>{t('変更', 'Edit')}</button>
      )
      return (
        <dl className="review-list">
          <div>
            <dt>{t('ご利用コース', 'Admission pass')}</dt>
            <dd><strong>{course && receptionCourse(course, locale).title}</strong>{course && <span>{amount(totalAmount)} / {t(`飲食割引券${amount(course.mealVoucherAmount)}付き`, `${amount(course.mealVoucherAmount)} food and drink voucher`)}</span>}</dd>
            {edit(0, t('ご利用コース', 'Admission pass'))}
          </div>
          <div>
            <dt>{t('お客さま', 'Guest')}</dt>
            <dd>
              <strong>{owner.name}</strong>
              {owner.nameKana && <span>{owner.nameKana}</span>}
              {fieldSetting(form, 'customer_birth_date').enabled && owner.birthDate && <span>{t('生年月日', 'Date of birth')} {owner.birthDate}</span>}
              <span>{owner.phone}</span>
              {owner.email && <span>{owner.email}</span>}
              {addressSummary && <span>{addressSummary}</span>}
            </dd>
            {edit(1, t('お客さま', 'Guest details'))}
          </div>
          <div>
            <dt>{t('愛犬', 'Dogs')}</dt>
            <dd>
              {dogs.map((dog, index) => (
                <p key={index}>
                  <strong>{dog.name}</strong>
                  <span>{[dog.breed, dog.ageYears && t(`${dog.ageYears}歳`, `${dog.ageYears} years`), dog.sex && sexName(dog.sex)].filter(Boolean).join(' / ')}</span>
                  {fieldSetting(form, 'subject_birth_date').enabled && dog.birthDate && <span>{t('誕生日', 'Date of birth')} {dog.birthDate}</span>}
                </p>
              ))}
            </dd>
            {edit(2, t('愛犬', 'Dogs'))}
          </div>
          <div>
            <dt>{t('ご利用前の確認', 'Before you visit')}</dt>
            <dd>
              <strong>{checkedCount} / {checkCount} {t('項目 確認済み', 'confirmed')}</strong>
              {credential && <span>{credential === 'confirmed' ? t('証明書：確認済み', 'Certificate verified') : credential === 'manual' ? t('証明書：スタッフ確認待ち', 'Certificate awaiting staff review') : t('証明書：未確認', 'Certificate not checked')}</span>}
            </dd>
            {edit(RULES_STEP, t('ご利用前の確認', 'Checklist'))}
          </div>
        </dl>
      )
    }

    return (
      <>
        {memberBlocked && renderMemberLookup()}
        {form.rules.length > 0 && <fieldset className="rules-list">
          <legend className="sr-only">{t('ご利用前の確認事項', 'Pre-visit checklist')}</legend>
          {form.rules.map((rule) => (
            <label key={rule.id} className={confirmedRules.includes(rule.id) ? 'is-checked' : ''}>
              <input type="checkbox" checked={confirmedRules.includes(rule.id)} onChange={() => toggleRule(rule.id)} />
              <span className="check-box" aria-hidden="true">✓</span>
              <span><strong>{receptionRule(rule, locale).title}</strong><small>{receptionRule(rule, locale).detail}</small></span>
            </label>
          ))}
        </fieldset>}
        {renderMemberConfirmation()}
        {renderPlanSelection()}
        {renderFieldConsents()}
        {renderManualCredentialReminder()}
      </>
    )
  }

  return (
    <div className="reception-app" lang={locale}>
      <nav className="step-navigation" aria-label={t('受付の進み具合', 'Check-in progress')}>
        <ol>
          {steps.map((step, index) => (
            <li
              key={step.short}
              className={receipt || index < currentStep ? 'is-done' : index === currentStep ? 'is-current' : ''}
            >
              <span>{receipt || index < currentStep ? '✓' : index + 1}</span><strong>{step.short}</strong>
            </li>
          ))}
        </ol>
      </nav>

      <div className={`reception-workspace ${receipt ? 'is-complete' : ''}`}>
        <main className="form-column">
          <section className="page-intro">
            <div><p className="section-code">{staff || returningCustomer ? '店頭受付' : 'Self check-in'} / {businessDate}</p><h1>{t('ドッグラン受付', 'Dog park check-in')}</h1></div>
            <p>{t('画面に沿って入力し、最後に内容を確認して受付します。所要時間は約3分です。', 'Follow the steps and review your details before checking in. It takes about three minutes.')}</p>
          </section>
          {!staff && !returningCustomer && <div className="reception-language">
            <button type="button" className="back-button" lang={locale === 'ja' ? 'en' : 'ja'} onClick={() => {
              setLocale(locale === 'ja' ? 'en' : 'ja')
              setStepError(null)
              setSubmitError(null)
              setCodeError(null)
            }}>{locale === 'ja' ? 'English' : '日本語'}</button>
          </div>}

          {!receipt && renderPendingStaff()}

          {!receipt && !form && (
            <section className="checkin-card">
              <div className="step-body loading-body" role="status">
                {formError ? (
                  <>
                    <p>{t(formError, 'Could not load the check-in form. Reconnect and try again.')}</p>
                    <button type="button" className="retry-api" onClick={retry}>{t('受付サービスへ再接続する', 'Reconnect to check-in')}</button>
                  </>
                ) : (
                  <p>{t('受付フォームを読み込んでいます…', 'Loading the check-in form…')}</p>
                )}
              </div>
            </section>
          )}

          {!receipt && form && codeEntryOpen && renderCodeEntry()}

          {!receipt && form && !codeEntryOpen && (
            <section className="checkin-card" aria-labelledby="step-heading">
              <header className="step-heading">
                <span>Step {String(currentStep + 1).padStart(2, '0')}</span>
                <div><h2 id="step-heading" ref={stepHeadingRef} tabIndex={-1}>{steps[currentStep].title}</h2><p>{steps[currentStep].help}</p></div>
              </header>
              <div className="step-body" inert={checking} onChangeCapture={() => { setWarningKey(''); setStepError(null) }} onClickCapture={() => setStepError(null)}>
                {currentStep === REVIEW_STEP && gaps.size > 0 && <p role="note">{t('未入力のまま受付する項目', 'Details left blank')}　{[...gaps.values()].join(locale === 'ja' ? '、' : ', ')}</p>}
              {renderCurrentStep()}
                {renderDogReduction(currentStep >= 2)}
              </div>
              {warning}
              {stepError && <p className="step-error" role="alert">{stepError}</p>}
              {checking && <p role="status">{t('入力内容と登録情報を照合しています…', 'Checking your details…')}</p>}
              {submitError && <><p className="step-error" role="alert">{submitError}</p><button type="button" className="retry-api" onClick={() => void loadForm()}>{t('確認事項を読み直す', 'Reload the checklist')}</button></>}
              {connection === 'error' && currentStep === REVIEW_STEP && (
                <button type="button" className="retry-api" onClick={retry}>{t('受付サービスへ再接続する', 'Reconnect to check-in')}</button>
              )}
              <footer className="step-actions">
                {currentStep > 0 ? <button type="button" className="back-button" disabled={checking || submitting} onClick={() => moveToStep(currentStep - 1)}>{t('戻る', 'Back')}</button> : <span />}
                {currentStep < REVIEW_STEP ? (
                  <button key="next" type="button" className="primary-button" onClick={continueToNextStep}
                    disabled={checking || reducingDogs || readingPhotos.size > 0 || (currentStep >= 1 && membershipConfirmationEnabled && (memberLookupPending || memberLookupError)) || (currentStep >= DOG_STEP && memberBlocked) || (currentStep === RULES_STEP && (!allRulesConfirmed || !fieldConsentsComplete))}>{warned ? t('このまま進む', 'Continue anyway') : t('次へ進む', 'Continue')} <span aria-hidden="true">→</span></button>
                ) : (
                  <button key="confirm" type="button" className="primary-button" onClick={() => void submitReception()} disabled={submitting || reducingDogs}>
                    {submitting ? t('受付票を発行中…', 'Issuing your receipt…') : t('この内容で受付する', 'Check in')}<span aria-hidden="true">→</span>
                  </button>
                )}
              </footer>
              <p className="privacy-note">{t('入力内容は受付が完了するまで保存されません。', 'Your details are saved when you submit your check-in.')}</p>
            </section>
          )}
        </main>

        {receipt && <aside className="receipt-column" aria-labelledby="receipt-title">
          <div className="receipt-paper">
            <div className="receipt-notch" aria-hidden="true" />
            <header className="receipt-header">
              <div><span>Day pass</span><h2 id="receipt-title">{t('受付票', 'Check-in receipt')}</h2></div><strong>{businessDate}</strong>
            </header>

            <div className="reception-complete" aria-live="polite">
              <span className="complete-stamp">{t('受付済', 'Checked in')}</span>
              <p>Reception number</p>
              <strong>{receipt.receptionNumber}</strong>
              <p className="complete-message">{t('受付が完了しました。', 'Check-in complete.')}{!returningCustomer && <><br />{t('この画面をスタッフへお見せください。', 'Please show this screen to staff.')}</>}</p>
              <dl><div><dt>{t('愛犬', 'Dogs')}</dt><dd>{receptionDogCount(receipt.dogCount, locale)}</dd></div><div><dt>{t('お会計', 'Total')}</dt><dd>{amount(receipt.totalAmount)}</dd></div></dl>
              {receiptCredential && <p className={`receipt-credential is-${receiptCredential}`} role="note">
                <strong>{receiptCredential === 'confirmed' ? t('証明書：確認済み', 'Certificate verified') : receiptCredential === 'manual' ? t('証明書：スタッフ確認待ち', 'Certificate awaiting staff review') : t('証明書：未確認', 'Certificate not checked')}</strong>
                {receiptCredential === 'confirmed' ? t('スタッフの確認は不要です。', 'Your certificate has been checked.') : receiptCredential === 'manual' ? t('手入力の証明書があります。スタッフが原本と照合してください。', 'Staff will compare the manually entered dates with the original certificate.') : t('証明書を確認せずに受け付けました。スタッフが証明書を確認してください。', 'Please show your certificate to staff for verification.')}
              </p>}
              <button type="button" className="next-button" onClick={resetReception}>{returningCustomer ? '受付確認へ戻る' : t('はじめの画面へ戻る', 'Back to start')}</button>
            </div>

            <footer className="receipt-footer"><span>{store?.name}</span><span>Field Cafe / Self check-in</span></footer>
          </div>
        </aside>}
      </div>
    </div>
  )
}
