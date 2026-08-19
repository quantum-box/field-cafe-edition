import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import {
  createReception,
  fetchHealth,
  type ReceptionDog,
  type ReceptionOwner,
  type ReceptionResponse,
} from './api'

type ConnectionState = 'loading' | 'connected' | 'error'
type CourseSize = 1 | 2

const STEPS = [
  { short: 'コース', title: '利用コースを選ぶ', help: '一緒に利用する愛犬の頭数を選んでください。' },
  { short: 'お客さま', title: 'お客さま情報', help: '受付に必要な連絡先を入力してください。' },
  { short: '愛犬', title: '愛犬について', help: '本日利用する愛犬の情報を入力してください。' },
  { short: '確認', title: 'ご利用前の確認', help: '安全にご利用いただくため、4項目をご確認ください。' },
] as const

const RULES = [
  { id: 'vaccination', title: '混合ワクチンを確認しました', detail: '接種証明書が有効期間内であること' },
  { id: 'health', title: '本日の体調に問題はありません', detail: '皮膚病・伝染性疾患などの異常がないこと' },
  { id: 'supervision', title: '愛犬から目を離しません', detail: 'トラブル時は当事者同士で対応すること' },
  { id: 'manners', title: '施設内のマナーに同意します', detail: '無駄吠え防止・持ち込みルールを守ること' },
] as const

const EMPTY_OWNER: ReceptionOwner = { name: '', nameKana: '', phone: '', email: '', address: '' }
const emptyDog = (): ReceptionDog => ({ name: '', breed: '', ageYears: 0, sex: 'male' })
const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

export default function App() {
  const [connection, setConnection] = useState<ConnectionState>('loading')
  const [currentStep, setCurrentStep] = useState(0)
  const [courseSize, setCourseSize] = useState<CourseSize | null>(null)
  const [owner, setOwner] = useState<ReceptionOwner>(EMPTY_OWNER)
  const [dogs, setDogs] = useState<ReceptionDog[]>([emptyDog()])
  const [confirmedRules, setConfirmedRules] = useState<string[]>([])
  const [stepError, setStepError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [receipt, setReceipt] = useState<ReceptionResponse | null>(null)
  const stepHeadingRef = useRef<HTMLHeadingElement>(null)

  const checkConnection = useCallback(async (signal?: AbortSignal) => {
    setConnection('loading')
    try {
      await fetchHealth(signal)
      setConnection('connected')
    } catch {
      if (!signal?.aborted) setConnection('error')
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void checkConnection(controller.signal)
    return () => controller.abort()
  }, [checkConnection])

  const today = useMemo(
    () => new Intl.DateTimeFormat('ja-JP', { month: 'long', day: 'numeric', weekday: 'short' }).format(new Date()),
    [],
  )
  const totalAmount = courseSize === 2 ? 2600 : courseSize === 1 ? 1600 : 0
  const ownerComplete = Boolean(owner.name.trim() && owner.nameKana.trim() && owner.phone.trim())
  const dogsComplete = Boolean(
    courseSize && dogs.length === courseSize && dogs.every((dog) => dog.name.trim() && dog.breed.trim()),
  )
  const allRulesConfirmed = confirmedRules.length === RULES.length

  const selectCourse = (size: CourseSize) => {
    setCourseSize(size)
    setDogs((current) =>
      size === 2 ? [current[0] ?? emptyDog(), current[1] ?? emptyDog()] : [current[0] ?? emptyDog()],
    )
    setStepError(null)
  }

  const updateOwner = (field: keyof ReceptionOwner, value: string) => {
    setOwner((current) => ({ ...current, [field]: value }))
  }

  const updateDog = <Field extends keyof ReceptionDog>(index: number, field: Field, value: ReceptionDog[Field]) => {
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
    if (currentStep === 0 && !courseSize) {
      setStepError('利用する愛犬の頭数を選んでください。')
      return
    }
    if (currentStep === 1 && !ownerComplete) {
      setStepError('氏名、ふりがな、電話番号を入力してください。')
      return
    }
    if (currentStep === 2 && !dogsComplete) {
      setStepError('愛犬の名前と犬種を入力してください。')
      return
    }
    moveToStep(Math.min(currentStep + 1, STEPS.length - 1))
  }

  const submitReception = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!courseSize || !ownerComplete || !dogsComplete || !allRulesConfirmed) {
      setStepError('未入力の項目があります。受付票を確認してください。')
      return
    }
    if (connection !== 'connected') {
      setSubmitError('受付サービスへ接続できません。再接続してからお試しください。')
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      setReceipt(await createReception({ owner, dogs, confirmedRules }))
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : '受付を登録できませんでした')
    } finally {
      setSubmitting(false)
    }
  }

  const resetReception = () => {
    setCurrentStep(0)
    setCourseSize(null)
    setOwner(EMPTY_OWNER)
    setDogs([emptyDog()])
    setConfirmedRules([])
    setStepError(null)
    setSubmitError(null)
    setReceipt(null)
    focusStep()
  }

  const renderCurrentStep = () => {
    if (currentStep === 0) {
      return (
        <div className="course-options">
          {([1, 2] as const).map((size) => {
            const amount = size === 1 ? 1600 : 2600
            return (
              <label className={`course-option ${courseSize === size ? 'is-selected' : ''}`} key={size}>
                <input type="radio" name="courseSize" value={size} checked={courseSize === size} onChange={() => selectCourse(size)} />
                <span className="course-dog-count">愛犬 {size}頭</span>
                <strong>{formatYen(amount)}</strong>
                <small>ドッグラン1日利用 + ご飲食利用券</small>
                <span className="selection-mark" aria-hidden="true">✓</span>
              </label>
            )
          })}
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
          <label className="field field-wide">
            <span>住所 <em>任意</em></span>
            <input autoComplete="street-address" value={owner.address} onChange={(event) => updateOwner('address', event.target.value)} placeholder="市区町村から入力" />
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
                    <input min="0" max="30" inputMode="numeric" type="number" value={dog.ageYears} onChange={(event) => updateDog(index, 'ageYears', Number(event.target.value))} />歳
                  </span>
                </label>
                <label className="field field-compact">
                  <span>性別 <b>必須</b></span>
                  <select value={dog.sex} onChange={(event) => updateDog(index, 'sex', event.target.value as ReceptionDog['sex'])}>
                    <option value="male">オス</option><option value="female">メス</option>
                  </select>
                </label>
              </div>
            </fieldset>
          ))}
        </div>
      )
    }

    return (
      <fieldset className="rules-list">
        <legend className="sr-only">ご利用前の確認事項</legend>
        {RULES.map((rule) => (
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
      <header className="app-header">
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true">F</span>
          <div><strong>Field Cafe Edition</strong><span>Bernard Square</span></div>
        </div>
        <span className="self-service-label">セルフ受付</span>
        <div className={`api-pill api-${connection}`} aria-live="polite">
          <span aria-hidden="true" />
          {connection === 'loading' && '接続確認中'}
          {connection === 'connected' && '受付できます'}
          {connection === 'error' && 'ただいま受付できません'}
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
            <div><p className="section-code">Self check-in / {today}</p><h1>ドッグラン受付</h1></div>
            <p>画面に沿って入力すると、受付票ができあがります。所要時間は約3分です。</p>
          </section>

          {!receipt && (
            <section className="checkin-card" aria-labelledby="step-heading">
              <header className="step-heading">
                <span>Step {String(currentStep + 1).padStart(2, '0')}</span>
                <div><h2 id="step-heading" ref={stepHeadingRef} tabIndex={-1}>{STEPS[currentStep].title}</h2><p>{STEPS[currentStep].help}</p></div>
              </header>
              <div className="step-body">{renderCurrentStep()}</div>
              {stepError && <p className="step-error" role="alert">{stepError}</p>}
              {submitError && <p className="step-error" role="alert">{submitError}</p>}
              {connection === 'error' && currentStep === STEPS.length - 1 && (
                <button type="button" className="retry-api" onClick={() => void checkConnection()}>受付サービスへ再接続する</button>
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
              <div><span>Day pass</span><h2 id="receipt-title">あなたの受付票</h2></div><strong>{today}</strong>
            </header>

            {receipt ? (
              <div className="reception-complete" aria-live="polite">
                <span className="complete-stamp">受付済</span>
                <p>Reception number</p>
                <strong>{`RCP-${String(receipt.receptionId).padStart(4, '0')}`}</strong>
                <p className="complete-message">受付が完了しました。<br />この画面をスタッフへお見せください。</p>
                <dl><div><dt>愛犬</dt><dd>{receipt.dogCount}頭</dd></div><div><dt>お会計</dt><dd>{formatYen(receipt.totalAmount)}</dd></div></dl>
                <button type="button" className="next-button" onClick={resetReception}>はじめの画面へ戻る</button>
              </div>
            ) : (
              <div className="receipt-preview" aria-live="polite">
                <div className="receipt-progress"><span>受付票を作成中</span><strong>{currentStep + 1} / {STEPS.length}</strong></div>
                <div className={`receipt-entry ${courseSize ? 'is-filled' : ''}`}>
                  <span className="receipt-entry-number">01</span>
                  <div><small>ご利用コース</small><strong>{courseSize ? `愛犬 ${courseSize}頭` : '選択すると印字されます'}</strong><em>{courseSize ? `${formatYen(totalAmount)} / 飲食利用券込み` : '—'}</em></div>
                  {courseSize && currentStep > 0 && <button type="button" onClick={() => moveToStep(0)}>変更</button>}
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
                  <div><small>ご利用前の確認</small><strong>{confirmedRules.length} / {RULES.length} 項目 確認済み</strong><em>{allRulesConfirmed ? '受付の準備ができました' : 'すべての項目をご確認ください'}</em></div>
                </div>
              </div>
            )}

            <footer className="receipt-footer"><span>Bernard Square</span><span>Field Cafe / Self check-in</span></footer>
          </div>
        </aside>
      </form>
    </div>
  )
}
