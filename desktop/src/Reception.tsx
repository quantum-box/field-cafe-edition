import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  createReception,
  fetchHealth,
  fetchReceptionForm,
  type CreateReceptionResponse,
  type ReceptionForm,
  type ReceptionOwnerInput,
} from './api'
import { formatYen, today } from './format'
import {
  EMPTY_OWNER,
  emptyDog,
  toDogInput,
  toOwnerInput,
  validateDog,
  validateDogs,
  validateOwner,
  type DogForm,
} from './receptionForm'
import { CONNECTION_LABELS, HEALTH_POLL_INTERVAL_MS, type ConnectionState } from './connection'
import { useCurrentStore } from './auth/useCurrentStore'

const STEPS = [
  { short: 'コース', title: '利用コースを選ぶ', help: '一緒に利用する愛犬の頭数を選んでください。' },
  { short: 'お客さま', title: 'お客さま情報', help: '受付に必要な連絡先を入力してください。' },
  { short: '愛犬', title: '愛犬について', help: '本日利用する愛犬の情報を入力してください。' },
  { short: '確認', title: 'ご利用前の確認', help: '安全にご利用いただくため、確認事項にご同意ください。' },
] as const

/**
 * Dog run self check-in: four steps, a receipt that fills in as the guest
 * types, and no storage until the API answers.
 *
 * コースの金額も確認事項の文言も入力の上下限も、この画面は持たない。
 * `GET /v1/reception-form` が唯一の定義元で、ここはそれを描くだけである。
 */
export default function Reception() {
  const [connection, setConnection] = useState<ConnectionState>('loading')
  const [form, setForm] = useState<ReceptionForm | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [currentStep, setCurrentStep] = useState(0)
  const [dogCount, setDogCount] = useState<number | null>(null)
  const [owner, setOwner] = useState<ReceptionOwnerInput>(EMPTY_OWNER)
  const [dogs, setDogs] = useState<DogForm[]>([emptyDog()])
  const [confirmedRules, setConfirmedRules] = useState<string[]>([])
  const [stepError, setStepError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [receipt, setReceipt] = useState<CreateReceptionResponse | null>(null)
  const stepHeadingRef = useRef<HTMLHeadingElement>(null)
  // 受付票はお客さまの手元に残る。1つの配備が複数の店舗を捌く以上、屋号は
  // いま名乗っている店舗から取る（ADR-0003）。
  const store = useCurrentStore()

  const checkConnection = useCallback(async (signal?: AbortSignal) => {
    try {
      await fetchHealth(signal)
      setConnection('connected')
    } catch {
      if (!signal?.aborted) setConnection('error')
    }
  }, [])

  const loadForm = useCallback(async (signal?: AbortSignal) => {
    setFormError(null)
    try {
      setForm(await fetchReceptionForm(signal))
    } catch (error) {
      if (signal?.aborted) return
      setFormError(error instanceof Error ? error.message : '受付フォームを読み込めませんでした')
    }
  }, [])

  // 起動時だけでなく一定間隔でも確認する。API やデータベースが途中で落ちたまま
  // 「受付できます」と表示し続けないため。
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
  }, [checkConnection, loadForm])

  const retry = () => {
    void checkConnection()
    void loadForm()
  }

  const businessDate = useMemo(today, [])
  const limits = form?.limits
  const course = form?.courses.find((entry) => entry.dogCount === dogCount)
  const totalAmount = course?.amount ?? 0
  const ownerComplete = Boolean(limits) && validateOwner(owner, limits!) === null
  const dogsComplete =
    Boolean(limits) &&
    dogCount !== null &&
    dogs.length === dogCount &&
    validateDogs(dogs, limits!) === null
  const allRulesConfirmed = Boolean(
    form && form.rules.length > 0 && form.rules.every((rule) => confirmedRules.includes(rule.id)),
  )

  const selectCourse = (size: number) => {
    setDogCount(size)
    setDogs((current) => Array.from({ length: size }, (_, index) => current[index] ?? emptyDog()))
    setStepError(null)
  }

  const updateOwner = (field: keyof ReceptionOwnerInput, value: string) => {
    setOwner((current) => ({ ...current, [field]: value }))
  }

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
      const error = validateOwner(owner, limits)
      if (error) {
        setStepError(error)
        return
      }
    }
    if (currentStep === 2) {
      const error = validateDogs(dogs, limits)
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
    const error = validateOwner(owner, limits) ?? validateDogs(dogs, limits)
    if (error || !allRulesConfirmed) {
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
      setReceipt(
        await createReception({
          owner: toOwnerInput(owner),
          dogs: dogs.map(toDogInput),
          confirmedRules,
        }),
      )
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
    setStepError(null)
    setSubmitError(null)
    setReceipt(null)
    focusStep()
  }

  const renderCurrentStep = () => {
    if (!form || !limits) return null

    if (currentStep === 0) {
      return (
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
      )
    }

    if (currentStep === 1) {
      return (
        <div className="field-grid owner-grid">
          <label className="field">
            <span>お名前 <b>必須</b></span>
            <input autoComplete="name" value={owner.name} onChange={(event) => updateOwner('name', event.target.value)} placeholder="山田 花子" />
          </label>
          <label className="field">
            <span>ふりがな <b>必須</b></span>
            <input value={owner.nameKana} onChange={(event) => updateOwner('nameKana', event.target.value)} placeholder="やまだ はなこ" />
          </label>
          <label className="field">
            <span>電話番号 <b>必須</b></span>
            <input type="tel" inputMode="tel" autoComplete="tel" value={owner.phone} onChange={(event) => updateOwner('phone', event.target.value)} placeholder="090-1234-5678" />
          </label>
          <label className="field">
            <span>メール <em>任意</em></span>
            <input type="email" inputMode="email" autoComplete="email" value={owner.email} onChange={(event) => updateOwner('email', event.target.value)} placeholder="guest@example.com" />
          </label>
        </div>
      )
    }

    if (currentStep === 2) {
      return (
        <div className="dog-cards">
          {dogs.map((dog, index) => (
            <fieldset className="dog-card" key={index}>
              <legend><span>Dog</span>{String(index + 1).padStart(2, '0')}</legend>
              <div className="field-grid dog-grid">
                <label className="field">
                  <span>愛犬のお名前 <b>必須</b></span>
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
                <label className="field field-compact">
                  <span>性別 <b>必須</b></span>
                  <select value={dog.sex} onChange={(event) => updateDog(index, 'sex', event.target.value as DogForm['sex'])}>
                    <option value="">選択してください</option>
                    <option value="male">オス</option>
                    <option value="female">メス</option>
                  </select>
                </label>
              </div>
              {validateDog(index, dog, limits) === null && (
                <p className="dog-card-status" aria-hidden="true">入力できました</p>
              )}
            </fieldset>
          ))}
        </div>
      )
    }

    return (
      <fieldset className="rules-list">
        <legend className="sr-only">ご利用前の確認事項</legend>
        {form.rules.map((rule) => (
          <label key={rule.id} className={confirmedRules.includes(rule.id) ? 'is-checked' : ''}>
            <input type="checkbox" checked={confirmedRules.includes(rule.id)} onChange={() => toggleRule(rule.id)} />
            <span className="check-box" aria-hidden="true">✓</span>
            <span><strong>{rule.title}</strong><small>{rule.detail}</small></span>
          </label>
        ))}
      </fieldset>
    )
  }

  return (
    <div className="reception-app">
      <header className="screen-header">
        <span className="self-service-label">セルフ受付</span>
        <div className={`api-pill api-${connection}`} aria-live="polite">
          <span aria-hidden="true" />
          {CONNECTION_LABELS[connection]}
        </div>
      </header>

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

      <form className={`reception-workspace ${receipt ? 'is-complete' : ''}`} onSubmit={submitReception} noValidate>
        <main className="form-column">
          <section className="page-intro">
            <div><p className="section-code">Self check-in / {businessDate}</p><h1>ドッグラン受付</h1></div>
            <p>画面に沿って入力すると、受付票ができあがります。所要時間は約3分です。</p>
          </section>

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

          {!receipt && form && (
            <section className="checkin-card" aria-labelledby="step-heading">
              <header className="step-heading">
                <span>Step {String(currentStep + 1).padStart(2, '0')}</span>
                <div><h2 id="step-heading" ref={stepHeadingRef} tabIndex={-1}>{STEPS[currentStep].title}</h2><p>{STEPS[currentStep].help}</p></div>
              </header>
              <div className="step-body">{renderCurrentStep()}</div>
              {stepError && <p className="step-error" role="alert">{stepError}</p>}
              {submitError && <p className="step-error" role="alert">{submitError}</p>}
              {connection === 'error' && currentStep === STEPS.length - 1 && (
                <button type="button" className="retry-api" onClick={retry}>受付サービスへ再接続する</button>
              )}
              <footer className="step-actions">
                {currentStep > 0 ? <button type="button" className="back-button" onClick={() => moveToStep(currentStep - 1)}>戻る</button> : <span />}
                {currentStep < STEPS.length - 1 ? (
                  <button type="button" className="primary-button" onClick={continueToNextStep}>次へ進む <span aria-hidden="true">→</span></button>
                ) : (
                  <button type="submit" className="primary-button" disabled={submitting || !allRulesConfirmed}>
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
                <button type="button" className="next-button" onClick={resetReception}>はじめの画面へ戻る</button>
              </div>
            ) : (
              <div className="receipt-preview" aria-live="polite">
                <div className="receipt-progress"><span>受付票を作成中</span><strong>{currentStep + 1} / {STEPS.length}</strong></div>
                <div className={`receipt-entry ${course ? 'is-filled' : ''}`}>
                  <span className="receipt-entry-number">01</span>
                  <div><small>ご利用コース</small><strong>{course ? course.title : '選択すると印字されます'}</strong><em>{course ? `${formatYen(totalAmount)} / 飲食利用券込み` : '—'}</em></div>
                  {course && currentStep > 0 && <button type="button" onClick={() => moveToStep(0)}>変更</button>}
                </div>
                <div className={`receipt-entry ${ownerComplete ? 'is-filled' : ''}`}>
                  <span className="receipt-entry-number">02</span>
                  <div><small>お客さま</small><strong>{owner.name.trim() || '入力待ち'}</strong><em>{owner.phone.trim() || '—'}</em></div>
                  {ownerComplete && currentStep > 1 && <button type="button" onClick={() => moveToStep(1)}>変更</button>}
                </div>
                <div className={`receipt-entry ${dogsComplete ? 'is-filled' : ''}`}>
                  <span className="receipt-entry-number">03</span>
                  <div><small>愛犬</small><strong>{dogs.some((dog) => dog.name.trim()) ? dogs.map((dog) => dog.name || '未入力').join('・') : '入力待ち'}</strong><em>{dogs.some((dog) => dog.breed.trim()) ? dogs.map((dog) => dog.breed || '未入力').join('・') : '—'}</em></div>
                  {dogsComplete && currentStep > 2 && <button type="button" onClick={() => moveToStep(2)}>変更</button>}
                </div>
                <div className={`receipt-entry ${allRulesConfirmed ? 'is-filled' : ''}`}>
                  <span className="receipt-entry-number">04</span>
                  <div><small>ご利用前の確認</small><strong>{confirmedRules.length} / {form?.rules.length ?? 0} 項目 確認済み</strong><em>{allRulesConfirmed ? '受付の準備ができました' : 'すべての項目をご確認ください'}</em></div>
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
