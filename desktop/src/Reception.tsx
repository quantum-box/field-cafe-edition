import CredentialPhoto from './CredentialPhoto'
import { DatePicker } from './DatePicker'
import { ChoiceSelect } from './ChoiceSelect'
import { OwnerFields, CustomFields } from './ReceptionFields'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import {
  confirmPreReception,
  createReception,
  stageStaffReception,
  fetchHealth,
  fetchCustomers,
  fetchReceptionMembership,
  type ReceptionMembershipView,
  type NewReceptionCredential,
  type ReceptionCredentialUpdate,
  fetchPreReception,
  fetchPreReceptionResult,
  fetchReceptionForm,
  type CreateReceptionResponse,
  type PreReceptionSummary,
  type ReceptionForm,
  type ReceptionOwnerInput,
  type CustomerRecord,
} from './api'
import { formatSex, formatYen, today } from './format'
import {
  fieldSetting,
  EMPTY_OWNER,
  emptyDog,
  toDogInput,
  toOwnerInput,
  validateDog,
  validateDogs,
  validateOwner,
  type DogForm,
} from './receptionForm'
import { HEALTH_POLL_INTERVAL_MS, type ConnectionState } from './connection'
import { lookupPostalAddress, normalizePostalCode, type PostalAddress } from './postalAddress'
import { useCurrentStore } from './auth/useCurrentStore'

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

/** 受付コードの桁数。API 側の定義（src/pre_receptions.rs）と対。 */
const PRE_RECEPTION_CODE_LEN = 6

/**
 * Dog run self check-in: four steps, a receipt that fills in as the guest
 * types, and no storage until the API answers.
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

export default function Reception({ initialCode = '', onCancel }: { initialCode?: string; onCancel?: () => void } = {}) {
  const [connection, setConnection] = useState<ConnectionState>('loading')
  const [form, setForm] = useState<ReceptionForm | null>(null)
  const formRef = useRef(form)
  formRef.current = form
  const [planId, setPlanId] = useState('')
  const [memberCandidates, setMemberCandidates] = useState<CustomerRecord[]>([])
  const [confirmedCustomerId, setConfirmedCustomerId] = useState('')
  const [memberLookupError, setMemberLookupError] = useState<string | null>(null)
  const [memberLookupPending, setMemberLookupPending] = useState(false)
  const [memberDetails, setMemberDetails] = useState<{ id: string; data: ReceptionMembershipView } | null>(null)
  const [subjectChoices, setSubjectChoices] = useState<(string | null | undefined)[]>([])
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
  const [newCredentials, setNewCredentials] = useState<(NewReceptionCredential & { draftId: string; expiryAbsent?: boolean; manual?: boolean })[]>([])
  const [credentialUpdates, setCredentialUpdates] = useState<(ReceptionCredentialUpdate & { expiryAbsent?: boolean; manual?: boolean })[]>([])
  const [pendingStaffCode, setPendingStaffCode] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [currentStep, setCurrentStep] = useState(0)
  const [dogCount, setDogCount] = useState<number | null>(null)
  const [owner, setOwner] = useState<ReceptionOwnerInput>(EMPTY_OWNER)
  const [postalMessage, setPostalMessage] = useState('')
  const [postalCandidates, setPostalCandidates] = useState<PostalAddress[]>([])
  const [postalRetry, setPostalRetry] = useState(0)
  const addressRevision = useRef(0)
  const postalCode = owner.address?.postalCode ?? ''
  const [dogs, setDogs] = useState<DogForm[]>([emptyDog()])
  const [confirmedRules, setConfirmedRules] = useState<string[]>([])
  const [fieldConsents, setFieldConsents] = useState<Record<string, boolean>>({})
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
      setForm(fresh)
      // 確認事項が変わっていなければ、読み直しのあいだに付けたチェックは消さない。
      if (!keepCurrent || consentsChanged) setFieldConsents({})
    } catch (error) {
      if (signal?.aborted || keepCurrent) return
      setFormError(error instanceof Error ? error.message : '受付フォームを読み込めませんでした')
    }
  }, [])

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
    setCurrentStep(0)
    setDogCount(null)
    setOwner(EMPTY_OWNER)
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

  useEffect(() => {
    const controller = new AbortController()
    setMemberCandidates([]); setConfirmedCustomerId(''); setMemberLookupError(null)
    if ((!preview && currentStep !== STEPS.length - 1) || !form?.receptionFields.some(field => (field.fieldKey === 'plan' || field.fieldKey === 'credential') && field.enabled) || !owner.phone.trim()) { setMemberLookupPending(false); return () => controller.abort() }
    setMemberLookupPending(true)
    const nameKey = owner.name.replace(/\s/gu, '')
    const phoneKey = owner.phone.replace(/\D/gu, '')
    void fetchCustomers({ query: owner.phone, limit: 100 }, controller.signal).then(items => {
      if (!controller.signal.aborted) {
        const matches = items.filter(item => item.name.replace(/\s/gu, '') === nameKey && (item.phone ?? '').replace(/\D/gu, '') === phoneKey)
        setMemberCandidates(matches)
        const savedCustomerId = preview?.reception?.confirmedCustomerId
        if (savedCustomerId && matches.some(item => item.customerId === savedCustomerId)) setConfirmedCustomerId(savedCustomerId)
      }
    }).catch(cause => { if (!controller.signal.aborted) setMemberLookupError(cause instanceof Error ? cause.message : '会員候補を確認できません。') }).finally(() => { if (!controller.signal.aborted) setMemberLookupPending(false) })
    return () => controller.abort()
  }, [preview, currentStep, form, owner.name, owner.phone, store?.id])

  useEffect(() => {
    const controller = new AbortController()
    restoredDraftCode.current = null
    restoredLinksCode.current = null
    setMemberDetails(null); setSubjectChoices([]); setSubjectError(null); setConfirmedCredentialIds([]); setNewCredentials([]); setCredentialUpdates([])
    if (confirmedCustomerId) {
      void fetchReceptionMembership(confirmedCustomerId, controller.signal).then(data => {
        if (!controller.signal.aborted) setMemberDetails({ id: confirmedCustomerId, data })
      }).catch(cause => { if (!controller.signal.aborted) setSubjectError(cause instanceof Error ? cause.message : '愛犬の登録情報を確認できません。') })
    }
    return () => controller.abort()
  }, [confirmedCustomerId, store?.id])

  const dogNames = JSON.stringify(dogs.map(dog => dog.name))
  useEffect(() => { setSubjectChoices([]); setConfirmedCredentialIds([]); setNewCredentials([]); setCredentialUpdates([]) }, [dogNames])

  const subjectsConfirmed = !confirmedCustomerId || (memberDetails?.id === confirmedCustomerId && !subjectError && dogs.every((_, index) => subjectChoices[index] !== undefined))
  const confirmedSubjects = () => confirmedCustomerId ? { confirmedSubjectIds: dogs.map((_, index) => subjectChoices[index] ?? null), ...(confirmedCredentialIds.length ? { confirmedCredentialIds } : {}), ...(credentialUpdates.length ? { credentialUpdates: credentialUpdates.map(({ expiryAbsent: _expiryAbsent, manual, ...update }) => ({ ...update, verified: manual ? false : update.verified })) } : {}) } : {}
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

  const businessDate = useMemo(today, [])
  const limits = form?.limits
  const course = form?.courses.find((entry) => entry.dogCount === dogCount)
  const totalAmount = course?.amount ?? 0
  const ownerComplete = Boolean(limits) && validateOwner(owner, limits!, form ?? undefined) === null
  const dogsComplete =
    Boolean(limits) &&
    dogCount !== null &&
    dogs.length === dogCount &&
    validateDogs(dogs, limits!, form ?? undefined) === null
  const fieldConsentItems = form?.fieldConsentItems?.filter((item) => item.active) ?? []
  const fieldConsentsComplete = fieldConsentItems.every((item) => !item.required || fieldConsents[item.consentKey] === true)
  const fieldConsentAnswers = () => fieldConsentItems.map((item) => ({
    consentKey: item.consentKey, termsVersion: item.termsVersion,
    label: item.label, body: item.body, accepted: fieldConsents[item.consentKey] === true,
  }))
  // Field に確認事項がある店舗では固定の確認事項が届かないので、そちらの回答だけで揃う。
  const allRulesConfirmed = Boolean(
    form && (form.rules.length > 0 || fieldConsentItems.length > 0) && form.rules.every((rule) => confirmedRules.includes(rule.id)),
  )
  const checkCount = form ? form.rules.length + fieldConsentItems.length : 0
  const checkedCount = (form?.rules.filter((rule) => confirmedRules.includes(rule.id)).length ?? 0) +
    fieldConsentItems.filter((item) => fieldConsents[item.consentKey] === true).length

  const selectCourse = (size: number) => {
    setDogCount(size)
    setDogs((current) => Array.from({ length: size }, (_, index) => current[index] ?? emptyDog()))
    setStepError(null)
  }

  useEffect(() => {
    const normalized = normalizePostalCode(postalCode)
    setPostalCandidates([])
    setPostalMessage('')
    if (!form || !fieldSetting(form, 'customer_address', '住所').enabled || !/^\d{7}$/.test(normalized)) return
    let active = true
    const revision = addressRevision.current
    const controller = new AbortController()
    const timer = window.setTimeout(async () => {
      if (addressRevision.current !== revision) return
      setPostalMessage('住所を検索しています…')
      const timeout = window.setTimeout(() => controller.abort(), 8000)
      try {
        const addresses = await lookupPostalAddress(normalized, controller.signal)
        if (!active || controller.signal.aborted || addressRevision.current !== revision) return
        if (addresses.length === 1) {
          setOwner((current) => current.address ? { ...current, address: { ...current.address, ...addresses[0] } } : current)
          setPostalMessage('住所を入力しました。番地・建物名を追記してください。')
        } else if (addresses.length > 1) {
          setPostalCandidates(addresses)
          setPostalMessage('住所の候補を選んでください。')
        } else {
          setPostalMessage('住所が見つかりません。郵便番号を確認するか、手入力してください。')
        }
      } catch {
        if (active && addressRevision.current === revision) setPostalMessage('住所を取得できませんでした。再検索するか、手入力してください。')
      } finally {
        window.clearTimeout(timeout)
      }
    }, 400)
    return () => {
      active = false
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [postalCode, postalRetry, form, store?.id])

  const addressSummary = owner.address
    ? [owner.address.postalCode, owner.address.state, owner.address.city, owner.address.address1, owner.address.address2].filter(Boolean).join(' ')
    : ''

  const updateDog = <Field extends keyof DogForm>(
    index: number,
    field: Field,
    value: DogForm[Field],
  ) => {
    setDogs((current) =>
      current.map((dog, dogIndex) => (dogIndex === index ? { ...dog, [field]: value } : dog)),
    )
  }

  const toggleRule = (ruleId: string) => {
    setConfirmedRules((current) =>
      current.includes(ruleId) ? current.filter((id) => id !== ruleId) : [...current, ruleId],
    )
  }

  const focusStep = () => window.requestAnimationFrame(() => stepHeadingRef.current?.focus())
  const moveToStep = (step: number) => {
    setCurrentStep(step)
    setStepError(null)
    setSubmitError(null)
    focusStep()
  }

  const continueToNextStep = () => {
    if (!limits) return
    if (currentStep === 0 && dogCount === null) {
      setStepError('利用する愛犬の頭数を選んでください。')
      return
    }
    if (currentStep === 1) {
      const error = validateOwner(owner, limits, form ?? undefined)
      if (error) {
        setStepError(error)
        return
      }
    }
    if (currentStep === 2) {
      const error = validateDogs(dogs, limits, form ?? undefined)
      if (error) {
        setStepError(error)
        return
      }
    }
    moveToStep(Math.min(currentStep + 1, STEPS.length - 1))
  }

  const submitReception = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!limits || dogCount === null) return
    if (readingPhotos.size > 0) { setStepError('写真の読み取りが終わるまでお待ちください。'); return }
    if (!credentialUpdatesValid) { setStepError("更新する証明書の情報を確認してください。"); return }
    if (!newCredentialsValid) { setStepError('証明書の有効期限を入力してください。写真から読み取った場合は、日付の確認も必要です。'); return }
    if (!credentialConfirmed) { setStepError('証明書を確認してください。登録がない場合は Field で登録してください。'); return }
    if (!subjectsConfirmed) { setStepError("愛犬の登録情報を確認し、それぞれ選択してください。"); return }
    if (memberLookupPending || memberLookupError || (memberCandidates.length > 0 && !confirmedCustomerId)) { setStepError('既存会員の候補を確認し、該当するお客さまを選択してください。'); return }
    const error = validateOwner(owner, limits, form ?? undefined) ?? validateDogs(dogs, limits, form ?? undefined)
    if (error || !allRulesConfirmed || !fieldConsentsComplete) {
      setStepError(error ?? '未入力の項目があります。受付票を確認してください。')
      return
    }
    if (connection !== 'connected') {
      setSubmitError('受付サービスへ接続できません。再接続してからお試しください。')
      return
    }

    setSubmitting(true)
    setSubmitError(null)
    try {
      const input = {
        owner: toOwnerInput(owner, form ?? undefined),
        dogs: dogs.map((dog) => toDogInput(dog, form ?? undefined)),
        confirmedRules,
        ...(confirmedCustomerId ? { confirmedCustomerId } : {}),
        ...confirmedSubjects(),
        ...(planId ? { planId } : {}),
        ...(newCredentials.length ? { newCredentials: newCredentials.map(({ draftId: _draftId, expiryAbsent: _expiryAbsent, manual, ...credential }) => ({ ...credential, verified: manual ? false : credential.verified })) } : {}),
        ...(fieldConsentItems.length ? { fieldConsents: fieldConsentAnswers() } : {}),
      }
      const needsStaging = form?.receptionFields.some(field => field.enabled && (field.fieldKey === 'plan' || field.fieldKey === 'credential'))
      if (needsStaging) {
        if (!store?.id) throw new Error('店舗を選択してから受付してください。')
        const storageKey = `field-cafe.pending-staff.${store.id}`
        if (window.localStorage.getItem(storageKey)) throw new Error('前回の受付結果を確認してください。')
        const staged = await stageStaffReception(input)
        // Save the recovery code before any Field mutation. If storage fails,
        // leave the pending row untouched and do not send confirmation.
        window.localStorage.setItem(storageKey, staged.code)
        setPendingStaffCode(staged.code)
        const result = await confirmPreReception(staged.code, fieldConsentAnswers(), input)
        window.localStorage.removeItem(storageKey)
        setPendingStaffCode(null)
        setReceipt(result)
      } else {
        setReceipt(await createReception(input))
      }
      setReceiptCredential(credentialOutcome())
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : '受付を登録できませんでした')
    } finally {
      setSubmitting(false)
    }
  }

  const resetReception = () => {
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
    setCodeEntryOpen(true)
    setCode('')
    setPreview(null)
    setCodeError(null)
    setStepError(null)
    focusStep()
  }

  const closeCodeEntry = () => {
    if (onCancel) { onCancel(); return }
    // 覗いた内容を受付票に残さない。次のお客さまの画面に前の人が出ないように。
    setCodeEntryOpen(false)
    setCode('')
    setPreview(null)
    setCodeError(null)
    setDogCount(null)
    setOwner(EMPTY_OWNER)
    setDogs([emptyDog()])
    setConfirmedRules([])
    setFieldConsents({})
    focusStep()
  }

  /** 受付コードの中身を引き、受付票の側にも写す。 */
  const lookUpCode = async (value = code) => {
    const entered = value.replace(/\D/g, '')
    if (entered.length !== PRE_RECEPTION_CODE_LEN) {
      setCodeError(`受付コードは${PRE_RECEPTION_CODE_LEN}桁の数字です。もう一度ご確認ください。`)
      return
    }
    setCodeBusy(true)
    setCodeError(null)
    const storeId = store?.id
    try {
      const found = await fetchPreReception(entered)
      if (currentStoreId.current !== storeId) return
      const draft = found.reception
      setPreview(found)
      setConfirmedCustomerId(draft?.confirmedCustomerId ?? '')
      setDogCount(found.dogCount)
      setOwner({
        ...(draft?.owner ?? found.owner),
        email: draft?.owner.email ?? found.owner.email ?? '',
        address: draft?.owner.address ?? found.owner.address,
      })
      setDogs(
        (draft?.dogs ?? found.dogs).map((dog) => ({ ...dog, ageYears: String(dog.ageYears) })),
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
      setCodeError(error instanceof Error ? error.message : '受付コードを確認できませんでした')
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
    if (confirmedCustomerId !== (draft.confirmedCustomerId ?? '')) return
    if (restoredDraftCode.current !== preview.code) {
      restoredDraftCode.current = preview.code
      setPlanId(draft.planId ?? '')
      setFieldConsents(Object.fromEntries((draft.fieldConsents ?? [])
        .filter(answer => fieldConsentItems.some(item => item.consentKey === answer.consentKey && item.termsVersion === answer.termsVersion && item.label === answer.label && (item.body ?? null) === (answer.body ?? null)))
        .map(answer => [answer.consentKey, answer.accepted])))
      setNewCredentials((draft.newCredentials ?? []).map(credential => ({ ...credential, draftId: crypto.randomUUID(), manual: !credential.verified })))
    }
    if (restoredLinksCode.current !== preview.code && (!draft.confirmedCustomerId || memberDetails?.id === draft.confirmedCustomerId)) {
      restoredLinksCode.current = preview.code
      setSubjectChoices(draft.confirmedSubjectIds ?? [])
      setConfirmedCredentialIds(draft.confirmedCredentialIds ?? [])
      setCredentialUpdates((draft.credentialUpdates ?? []).map(update => ({ ...update, manual: update.verified !== true })))
    }
  }, [preview, confirmedCustomerId, memberDetails?.id])

  const confirmCode = async () => {
    if (!preview || !fieldConsentsComplete || !limits) return
    if (readingPhotos.size > 0) { setCodeError('写真の読み取りが終わるまでお待ちください。'); return }
    if (!credentialUpdatesValid) { setCodeError("更新する証明書の情報を確認してください。"); return }
    if (!newCredentialsValid) { setCodeError('証明書の有効期限を入力してください。写真から読み取った場合は、日付の確認も必要です。'); return }
    if (!credentialConfirmed) { setCodeError('証明書を確認してください。登録がない場合は Field で登録してください。'); return }
    if (!subjectsConfirmed) { setCodeError("愛犬の登録情報を確認し、それぞれ選択してください。"); return }
    if (memberLookupPending || memberLookupError || (memberCandidates.length > 0 && !confirmedCustomerId)) { setCodeError('既存会員の候補を確認し、該当するお客さまを選択してください。'); return }
    const error = validateOwner(owner, limits, form ?? undefined) ?? validateDogs(dogs, limits, form ?? undefined)
    if (error) { setCodeError(error); return }
    if (connection !== 'connected') {
      setCodeError('受付サービスへ接続できません。再接続してからお試しください。')
      return
    }
    setCodeBusy(true)
    setCodeError(null)
    try {
      const result = await confirmPreReception(preview.code, fieldConsentAnswers(), { owner: toOwnerInput(owner, form ?? undefined), dogs: dogs.map((dog) => toDogInput(dog, form ?? undefined)), confirmedRules, fieldConsents: fieldConsentAnswers(), ...(planId ? { planId } : {}), ...(confirmedCustomerId ? { confirmedCustomerId } : {}), ...confirmedSubjects(), ...(newCredentials.length ? { newCredentials: newCredentials.map(({ draftId: _draftId, expiryAbsent: _expiryAbsent, manual, ...credential }) => ({ ...credential, verified: manual ? false : credential.verified })) } : {}) })
      if (store?.id && window.localStorage.getItem(`field-cafe.pending-staff.${store.id}`) === preview.code) {
        window.localStorage.removeItem(`field-cafe.pending-staff.${store.id}`); setPendingStaffCode(null)
      }
      setReceipt(result)
      setReceiptCredential(credentialOutcome())
    } catch (error) {
      setCodeError(error instanceof Error ? error.message : '受付を登録できませんでした')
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
    <button type="button" disabled={pendingResultBusy} onClick={() => void checkPendingResult()}>受付結果を確認</button>
    {pendingResultMessage && <p>{pendingResultMessage}</p>}
    <button type="button" onClick={() => { if (store?.id) window.localStorage.removeItem(`field-cafe.pending-staff.${store.id}`); setPendingStaffCode(null) }}>受付状況を確認して解除</button>
  </div>

  const renderPlanSelection = () => form?.receptionFields.some(field => field.fieldKey === 'plan' && field.enabled) && <label className="field"><span>会員プラン（登録済みの場合は選択不要）</span><ChoiceSelect label="会員プラン" value={planId} onChange={setPlanId} options={[{ value: '', label: '登録済み、または選択しない' }, ...(form.membershipPlans ?? []).map(plan => ({ value: plan.id, label: `${plan.name}${plan.feeJpy !== 0 ? '（Field で料金・登録を確認）' : ''}`, disabled: plan.feeJpy !== 0 }))]} /></label>

  const renderFieldConsents = () => fieldConsentItems.length > 0 && (
    <fieldset className="rules-list field-consents" aria-labelledby="field-consents-title">
      <p id="field-consents-title" className="field-consents-title">お客さま登録の確認事項</p>
      {fieldConsentItems.map((item) => (
        <label key={item.consentKey} className={fieldConsents[item.consentKey] ? 'is-checked' : ''}>
          <input type="checkbox" checked={fieldConsents[item.consentKey] === true}
            onChange={(event) => setFieldConsents((current) => ({ ...current, [item.consentKey]: event.target.checked }))} />
          <span className="check-box" aria-hidden="true">✓</span>
          <span><strong>{item.label}{item.required && '（必須）'}</strong>{item.body && <small>{item.body}</small>}</span>
        </label>
      ))}
    </fieldset>
  )

  const renderMemberConfirmation = () => <>
    {memberLookupError && <p role="alert">{memberLookupError}</p>}
    {memberCandidates.length > 0 && <fieldset><legend>既存会員の本人確認</legend><p>候補の情報を確認して該当するお客さまを選んでください。</p>{memberCandidates.map(candidate => <label key={candidate.customerId}><input type="radio" name="confirmed-customer" checked={confirmedCustomerId === candidate.customerId} onChange={() => setConfirmedCustomerId(candidate.customerId)} />{candidate.name} · 電話番号下4桁: {(candidate.phone ?? '').replace(/\D/gu, '').slice(-4)} · 愛犬: {candidate.dogs.map(dog => dog.name).join('、') || '登録なし'}</label>)}</fieldset>}
    {subjectError && <p role="alert">{subjectError}</p>}
    {confirmedCustomerId && !memberDetails && !subjectError && <p role="status">愛犬の登録情報を確認しています…</p>}
    {memberDetails?.id === confirmedCustomerId && dogs.map((dog, index) => <label key={index}>愛犬「{dog.name}」の登録確認
      <ChoiceSelect label={`愛犬 ${dog.name} の登録確認`} value={subjectChoices[index] === undefined ? '' : subjectChoices[index] === null ? 'new' : `existing:${subjectChoices[index]}`} onChange={value => {
        setConfirmedCredentialIds([]); setNewCredentials([]); setCredentialUpdates([])
        setSubjectChoices(current => { const next = [...current]; next[index] = value === 'new' ? null : value.startsWith('existing:') ? value.slice(9) : undefined; return next })
      }} options={[{ value: '', label: '選択してください' }, { value: 'new', label: '新規登録する' }, ...memberDetails.data.subjects.filter(subject => subject.subjectType === 'dog' && !subject.archived).map(subject => ({ value: `existing:${subject.id}`, label: `${subject.name}（${subject.id}）` }))]} />
    </label>)}
    {credentialSetting && <fieldset className="credential-section" disabled={submitting || codeBusy}><legend>{credentialSetting.label}の確認{credentialSetting.required && '（必須）'}</legend>
      <p>写真で読み取るか、日付を手入力してください。手入力した内容はスタッフが後から確認します。有効期限の記載がない場合は接種日から1年間です。</p>
      {memberDetails?.id === confirmedCustomerId && memberDetails.data.credentials.filter(item => !item.archived && (!item.subjectId || subjectChoices.includes(item.subjectId))).map(item => {
        const update = credentialUpdates.find(entry => entry.id === item.id)
        return <div key={item.id}><label><input type="checkbox" checked={confirmedCredentialIds.includes(item.id)} onChange={event => {
          setConfirmedCredentialIds(current => event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))
          if (!event.target.checked) setCredentialUpdates(current => current.filter(entry => entry.id !== item.id))
        }} />{item.label} · {memberDetails.data.subjects.find(subject => subject.id === item.subjectId)?.name ?? '会員本人'} · 有効期限: {item.expiresOn ?? '未登録'} · {item.verifiedAt ? '確認記録あり' : '確認記録なし'}</label>
        {confirmedCredentialIds.includes(item.id) && !update && <button type="button" className="credential-action" disabled={!item.updatedAt} onClick={() => setCredentialUpdates(current => [...current, { id: item.id, expectedUpdatedAt: item.updatedAt!, label: item.label, issuedOn: item.issuedOn, expiresOn: item.expiresOn, verified: null }])}>この証明書を更新</button>}
        {update && <fieldset><legend>{item.label}の更新</legend>
          <CredentialPhoto label={`${item.label} の更新`} dates={update} disabled={submitting || codeBusy}
            onBusyChange={busy => photoBusy(item.id, busy)}
            onChange={dates => setCredentialUpdates(current => current.map(entry => entry.id === item.id ? { ...entry, ...dates, verified: null } : entry))} />
          {!update.manual && <label><input type="checkbox" checked={update.verified === true} onChange={event => setCredentialUpdates(current => current.map(entry => entry.id === item.id ? { ...entry, verified: event.target.checked ? true : null } : entry))} />更新した証明書を確認した</label>}
          <button type="button" className="credential-action credential-action-quiet" onClick={() => setCredentialUpdates(current => current.filter(entry => entry.id !== item.id))}>更新を取り消す</button>
        </fieldset>}</div>
      })}
      {<><button type="button" className="primary-button" onClick={() => setNewCredentials(current => [...current, { draftId: crypto.randomUUID(), dogIndex: 0, kind: 'vaccination', label: 'ワクチン接種証明書', verified: false }])} disabled={readingPhotos.size > 0}>証明書を追加する</button>
        {newCredentials.map((item, index) => <div className="credential-card" key={item.draftId}>
          <label>対象の愛犬<ChoiceSelect label={`証明書 ${index + 1} の愛犬`} value={String(item.dogIndex)} onChange={value => setNewCredentials(current => current.map((entry, i) => i === index ? { ...entry, dogIndex: Number(value), verified: false } : entry))} options={dogs.map((dog, dogIndex) => ({ value: String(dogIndex), label: dog.name }))} /></label>
          <CredentialPhoto label={`証明書 ${index + 1} `} dates={item} disabled={submitting || codeBusy}
            onBusyChange={busy => photoBusy(item.draftId, busy)}
            onChange={dates => setNewCredentials(current => current.map((entry, i) => i === index ? { ...entry, manual: dates.manual ?? entry.manual, expiryAbsent: dates.expiryAbsent ?? entry.expiryAbsent, issuedOn: dates.issuedOn === undefined ? entry.issuedOn : dates.issuedOn ?? undefined, expiresOn: dates.expiresOn === undefined ? entry.expiresOn : dates.expiresOn ?? undefined, verified: false } : entry))} />
          {!item.manual && <label><input type="checkbox" checked={item.verified} onChange={event => setNewCredentials(current => current.map((entry, i) => i === index ? { ...entry, verified: event.target.checked } : entry))} />証明書を確認した</label>}
          <button type="button" className="credential-action credential-action-remove" disabled={readingPhotos.size > 0} onClick={() => setNewCredentials(current => current.filter((_, i) => i !== index))}>この証明書を削除</button>
        </div>)}
      </>}
    </fieldset>}
  </>

  const manualCredentials = [...newCredentials, ...credentialUpdates].filter(item => item.manual)
  const renderManualCredentialReminder = () => manualCredentials.length > 0 && (
    <section className="credential-manual-reminder" aria-label="スタッフの目視確認">
      <strong>手入力した証明書は、スタッフが後から確認します</strong>
      <p>手入力した証明書が{manualCredentials.length}件あります。未確認のまま受付を進められます。スタッフは証明書の原本と照合し、必要に応じて日付を修正してください。</p>
    </section>
  )

  const renderCodeEntry = () => (
    <section className="checkin-card code-entry" aria-labelledby="step-heading">
      <header className="step-heading">
        <span>Code</span>
        <div>
          <h2 id="step-heading" ref={stepHeadingRef} tabIndex={-1}>{preview ? '事前受付内容を確認する' : '事前受付コードを入力する'}</h2>
          <p>{preview ? 'お客さまの入力内容を確認し、必要な項目を補ってください。' : 'スマートフォンの画面に表示された6桁の受付コードを入力してください。'}</p>
        </div>
      </header>
      <div className="step-body">
        {!preview ? (
          <div className="code-form">
            <label className="field code-field">
              <span>受付コード <b>必須</b></span>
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
              {codeBusy ? '確認中…' : '内容を確認する'}<span aria-hidden="true">→</span>
            </button>
          </div>
        ) : (
          <div className="code-review" aria-live="polite">
            <p className="code-review-lead">
              受付コード <strong>{preview.code}</strong> の内容です。お間違いがなければ受付してください。
            </p>
            <dl className="code-review-fields">
              <div><dt>お名前</dt><dd>{preview.owner.name}<small>{preview.owner.nameKana}</small></dd></div>
              <div><dt>電話番号</dt><dd>{preview.owner.phone}</dd></div>
              {addressSummary && <div><dt>住所</dt><dd>{addressSummary}</dd></div>}
              <div><dt>ご利用コース</dt><dd>愛犬 {preview.dogCount}頭 / {formatYen(preview.totalAmount)}</dd></div>
              <div>
                <dt>愛犬</dt>
                <dd>
                  <ul className="code-review-dogs">
                    {preview.dogs.map((dog, index) => (
                      <li key={index}>
                        <strong>{dog.name}</strong>
                        <span>{dog.breed} / {dog.ageYears}歳 / {formatSex(dog.sex)}</span>
                      </li>
                    ))}
                  </ul>
                </dd>
              </div>
              <div>
                <dt>ご利用前の確認</dt>
                <dd>{preview.confirmedRules.length} 項目 確認済み</dd>
              </div>
            </dl>
            {form && <>
              <h3>お客さま情報の確認・追加入力</h3>
              {renderMemberConfirmation()}
              {renderPlanSelection()}
              <OwnerFields form={form} owner={owner} onChange={setOwner} />
              {dogs.map((dog, index) => <fieldset className="dog-card" key={index}>
                <legend>{dog.name}の追加入力</legend>
                <div className="field-grid">
                  {(['birthDate', 'note', 'sex'] as const).map((key) => {
                    const field = fieldSetting(form, key === 'birthDate' ? 'subject_birth_date' : key === 'note' ? 'subject_note' : 'subject_sex', key, key === 'sex')
                    return field.enabled && <label className="field" key={key}><span>{field.label} {field.required && <b>必須</b>}</span>
                      {key === 'sex' ? <ChoiceSelect label="性別" value={dog.sex} onChange={(value) => updateDog(index, 'sex', value as DogForm['sex'])} options={[{ value: '', label: '未選択' }, { value: 'male', label: 'オス' }, { value: 'female', label: 'メス' }]} />
                        : key === 'birthDate' ? <DatePicker label={field.label} value={dog.birthDate ?? ''} onChange={(value) => updateDog(index, 'birthDate', value)} /> : <input type="text" value={dog[key] ?? ''} onChange={(e) => updateDog(index, key, e.target.value)} />}
                    </label>
                  })}
                  <CustomFields definitions={form.customFieldDefinitions} entity="customer_subject" values={dog.customFields} onChange={(values) => updateDog(index, 'customFields', values)} />
                </div>
              </fieldset>)}
            </>}
            {renderFieldConsents()}
            {renderManualCredentialReminder()}
            <p className="code-review-note">混合ワクチンの接種証明書をご提示ください。</p>
          </div>
        )}
      </div>
      {codeError && <><p className="step-error" role="alert">{codeError}</p>{preview && <button type="button" className="retry-api" onClick={() => void loadForm()}>確認事項を読み直す</button>}</>}
      {connection === 'error' && (
        <button type="button" className="retry-api" onClick={retry}>受付サービスへ再接続する</button>
      )}
      <footer className="step-actions">
        <button type="button" className="back-button" onClick={closeCodeEntry}>
          {preview ? 'やめる' : 'はじめの画面へ戻る'}
        </button>
        {preview ? (
          <button type="button" className="primary-button" onClick={() => void confirmCode()} disabled={codeBusy || memberLookupPending || !fieldConsentsComplete}>
            {codeBusy ? '受付票を発行中…' : 'この内容で受付する'}<span aria-hidden="true">→</span>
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
                <span className="course-dog-count">{option.title}</span>
                <strong>{formatYen(option.amount)}</strong>
                <small>{option.note}</small>
                <span className="selection-mark" aria-hidden="true">✓</span>
              </label>
            ))}
          </div>
          <div className="precheck-link">
            <span>スマートフォンで事前受付を済ませた方</span>
            <button type="button" onClick={openCodeEntry}>事前受付コードを入力する</button>
          </div>
        </>
      )
    }

    if (currentStep === 1) return <OwnerFields form={form} owner={owner} onChange={(nextOwner) => {
      if (nextOwner.address !== owner.address) {
        addressRevision.current += 1
        setPostalMessage('')
        setPostalCandidates([])
      }
      setOwner(nextOwner)
    }} addressAssist={
      <div className="address-guidance">
        <p role="status">{postalMessage || '郵便番号を7桁入力すると住所を自動入力します。'}</p>
        {postalCandidates.length > 1 && <label className="field">
          <span>住所の候補</span>
          <ChoiceSelect label="住所の候補" value="" onChange={(value) => {
            const selected = postalCandidates[Number(value)]
            if (!selected) return
            addressRevision.current += 1
            setOwner((current) => current.address ? { ...current, address: { ...current.address, ...selected } } : current)
            setPostalCandidates([])
            setPostalMessage('住所を入力しました。番地・建物名を追記してください。')
          }} options={postalCandidates.map((candidate, index) => ({ value: String(index), label: `${candidate.state}${candidate.city}${candidate.address1}` }))} />
        </label>}
        <button type="button" className="retry-api" disabled={!/^\d{7}$/.test(normalizePostalCode(postalCode))} onClick={() => setPostalRetry((value) => value + 1)}>郵便番号から再検索</button>
      </div>
    } />

    if (currentStep === 2) {
      return (
        <div className="dog-cards">
          {dogs.map((dog, index) => (
            <fieldset className="dog-card" key={index}>
              <legend><span>Dog</span>{String(index + 1).padStart(2, '0')}</legend>
              <div className="field-grid dog-grid">
                <label className="field">
                  <span>{fieldSetting(form, 'subject_name', '愛犬のお名前', true).label} <b>必須</b></span>
                  <input value={dog.name} onChange={(event) => updateDog(index, 'name', event.target.value)} placeholder="モカ" />
                </label>
                <label className="field">
                  <span>犬種 <b>必須</b></span>
                  <input value={dog.breed} onChange={(event) => updateDog(index, 'breed', event.target.value)} placeholder="トイプードル" />
                </label>
                <label className="field field-compact">
                  <span>年齢 <b>必須</b></span>
                  <span className="input-suffix">
                    <input
                      type="number"
                      inputMode="numeric"
                      min={limits.dogAgeYears.min}
                      max={limits.dogAgeYears.max}
                      value={dog.ageYears}
                      onChange={(event) => updateDog(index, 'ageYears', event.target.value)}
                      placeholder="3"
                    />歳
                  </span>
                </label>
                {fieldSetting(form, 'subject_sex', '性別', true).enabled && <label className="field field-compact">
                  <span>{fieldSetting(form, 'subject_sex', '性別', true).label} {fieldSetting(form, 'subject_sex', '性別', true).required && <b>必須</b>}</span>
                  <ChoiceSelect label="性別" value={dog.sex} onChange={(value) => updateDog(index, 'sex', value as DogForm['sex'])} options={[{ value: '', label: '未選択' }, { value: 'male', label: 'オス' }, { value: 'female', label: 'メス' }]} />
                </label>}
                {(['birthDate', 'note'] as const).map((key) => {
                  const field = fieldSetting(form, key === 'birthDate' ? 'subject_birth_date' : 'subject_note')
                  return form.receptionFields && field.enabled && <label className="field" key={key}>
                    <span>{field.label} {field.required && <b>必須</b>}</span>
                    {key === 'birthDate' ? <DatePicker label={field.label} value={dog.birthDate ?? ''} onChange={(value) => updateDog(index, 'birthDate', value)} /> : <input type="text" value={dog.note ?? ''} maxLength={2000} onChange={(e) => updateDog(index, 'note', e.target.value)} />}
                  </label>
                })}
                <CustomFields definitions={form.customFieldDefinitions} entity="customer_subject" values={dog.customFields} onChange={(values) => updateDog(index, 'customFields', values)} />
              </div>
              {validateDog(index, dog, limits, form) === null && (
                <p className="dog-card-status" aria-hidden="true">入力できました</p>
              )}
            </fieldset>
          ))}
        </div>
      )
    }

    return (
      <>
        {form.rules.length > 0 && <fieldset className="rules-list">
          <legend className="sr-only">ご利用前の確認事項</legend>
          {form.rules.map((rule) => (
            <label key={rule.id} className={confirmedRules.includes(rule.id) ? 'is-checked' : ''}>
              <input type="checkbox" checked={confirmedRules.includes(rule.id)} onChange={() => toggleRule(rule.id)} />
              <span className="check-box" aria-hidden="true">✓</span>
              <span><strong>{rule.title}</strong><small>{rule.detail}</small></span>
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
    <div className="reception-app">
      <nav className="step-navigation" aria-label="受付の進み具合">
        <ol>
          {STEPS.map((step, index) => (
            <li
              key={step.short}
              className={receipt || index < currentStep ? 'is-done' : index === currentStep ? 'is-current' : ''}
            >
              <span>{receipt || index < currentStep ? '✓' : index + 1}</span><strong>{step.short}</strong>
            </li>
          ))}
        </ol>
      </nav>

      <form className={`reception-workspace ${receipt ? 'is-complete' : ''}`} onSubmit={submitReception} noValidate onKeyDown={blockEnterSubmit}>
        <main className="form-column">
          <section className="page-intro">
            <div><p className="section-code">Self check-in / {businessDate}</p><h1>ドッグラン受付</h1></div>
            <p>画面に沿って入力すると、受付票ができあがります。所要時間は約3分です。</p>
          </section>

          {!receipt && renderPendingStaff()}

          {!receipt && !form && (
            <section className="checkin-card">
              <div className="step-body loading-body" role="status">
                {formError ? (
                  <>
                    <p>{formError}</p>
                    <button type="button" className="retry-api" onClick={retry}>受付サービスへ再接続する</button>
                  </>
                ) : (
                  <p>受付フォームを読み込んでいます…</p>
                )}
              </div>
            </section>
          )}

          {!receipt && form && codeEntryOpen && renderCodeEntry()}

          {!receipt && form && !codeEntryOpen && (
            <section className="checkin-card" aria-labelledby="step-heading">
              <header className="step-heading">
                <span>Step {String(currentStep + 1).padStart(2, '0')}</span>
                <div><h2 id="step-heading" ref={stepHeadingRef} tabIndex={-1}>{STEPS[currentStep].title}</h2><p>{STEPS[currentStep].help}</p></div>
              </header>
              <div className="step-body">{renderCurrentStep()}</div>
              {stepError && <p className="step-error" role="alert">{stepError}</p>}
              {submitError && <><p className="step-error" role="alert">{submitError}</p><button type="button" className="retry-api" onClick={() => void loadForm()}>確認事項を読み直す</button></>}
              {connection === 'error' && currentStep === STEPS.length - 1 && (
                <button type="button" className="retry-api" onClick={retry}>受付サービスへ再接続する</button>
              )}
              <footer className="step-actions">
                {currentStep > 0 ? <button type="button" className="back-button" onClick={() => moveToStep(currentStep - 1)}>戻る</button> : <span />}
                {/* key を分けないと React が同じ要素を送信ボタンに作り替え、「次へ進む」のクリックがそのまま受付の送信になる。 */}
                {currentStep < STEPS.length - 1 ? (
                  <button key="next" type="button" className="primary-button" onClick={continueToNextStep}>次へ進む <span aria-hidden="true">→</span></button>
                ) : (
                  <button key="submit" type="submit" className="primary-button" disabled={submitting || memberLookupPending || !allRulesConfirmed || !fieldConsentsComplete}>
                    {submitting ? '受付票を発行中…' : 'この内容で受付する'}<span aria-hidden="true">→</span>
                  </button>
                )}
              </footer>
              <p className="privacy-note">入力内容は受付が完了するまで保存されません。</p>
            </section>
          )}
        </main>

        <aside className="receipt-column" aria-labelledby="receipt-title">
          <div className="receipt-paper">
            <div className="receipt-notch" aria-hidden="true" />
            <header className="receipt-header">
              <div><span>Day pass</span><h2 id="receipt-title">あなたの受付票</h2></div><strong>{businessDate}</strong>
            </header>

            {receipt ? (
              <div className="reception-complete" aria-live="polite">
                <span className="complete-stamp">受付済</span>
                <p>Reception number</p>
                <strong>{receipt.receptionNumber}</strong>
                <p className="complete-message">受付が完了しました。<br />この画面をスタッフへお見せください。</p>
                <dl><div><dt>愛犬</dt><dd>{receipt.dogCount}頭</dd></div><div><dt>お会計</dt><dd>{formatYen(receipt.totalAmount)}</dd></div></dl>
                {receiptCredential && <p className={`receipt-credential is-${receiptCredential}`} role="note">
                  <strong>{receiptCredential === 'confirmed' ? '証明書：確認済み' : receiptCredential === 'manual' ? '証明書：スタッフ確認待ち' : '証明書：未確認'}</strong>
                  {receiptCredential === 'confirmed' ? 'スタッフの確認は不要です。' : receiptCredential === 'manual' ? '手入力の証明書があります。スタッフが原本と照合してください。' : '証明書を確認せずに受け付けました。スタッフが証明書を確認してください。'}
                </p>}
                <button type="button" className="next-button" onClick={resetReception}>はじめの画面へ戻る</button>
              </div>
            ) : (
              <div className="receipt-preview" aria-live="polite">
                <div className="receipt-progress"><span>{codeEntryOpen ? '事前受付の内容' : '受付票を作成中'}</span><strong>{codeEntryOpen ? (preview ? '確認' : 'コード') : `${currentStep + 1} / ${STEPS.length}`}</strong></div>
                <div className={`receipt-entry ${course ? 'is-filled' : ''}`}>
                  <span className="receipt-entry-number">01</span>
                  <div><small>ご利用コース</small><strong>{course ? course.title : '選択すると印字されます'}</strong><em>{course ? `${formatYen(totalAmount)} / 飲食割引券${formatYen(course.mealVoucherAmount)}付き` : '—'}</em></div>
                  {course && currentStep > 0 && !codeEntryOpen && <button type="button" onClick={() => moveToStep(0)}>変更</button>}
                </div>
                <div className={`receipt-entry ${ownerComplete ? 'is-filled' : ''}`}>
                  <span className="receipt-entry-number">02</span>
                  <div><small>お客さま</small><strong>{owner.name.trim() || '入力待ち'}</strong><em>{owner.phone.trim() || '—'}</em>{addressSummary && <em>{addressSummary}</em>}</div>
                  {ownerComplete && currentStep > 1 && !codeEntryOpen && <button type="button" onClick={() => moveToStep(1)}>変更</button>}
                </div>
                <div className={`receipt-entry ${dogsComplete ? 'is-filled' : ''}`}>
                  <span className="receipt-entry-number">03</span>
                  <div><small>愛犬</small><strong>{dogs.some((dog) => dog.name.trim()) ? dogs.map((dog) => dog.name || '未入力').join('・') : '入力待ち'}</strong><em>{dogs.some((dog) => dog.breed.trim()) ? dogs.map((dog) => dog.breed || '未入力').join('・') : '—'}</em></div>
                  {dogsComplete && currentStep > 2 && !codeEntryOpen && <button type="button" onClick={() => moveToStep(2)}>変更</button>}
                </div>
                <div className={`receipt-entry ${allRulesConfirmed && fieldConsentsComplete ? 'is-filled' : ''}`}>
                  <span className="receipt-entry-number">04</span>
                  <div><small>ご利用前の確認</small><strong>{checkedCount} / {checkCount} 項目 確認済み</strong><em>{allRulesConfirmed && fieldConsentsComplete ? '受付の準備ができました' : 'すべての項目をご確認ください'}</em></div>
                </div>
              </div>
            )}

            <footer className="receipt-footer"><span>{store?.name}</span><span>Field Cafe / Self check-in</span></footer>
          </div>
        </aside>
      </form>
    </div>
  )
}
