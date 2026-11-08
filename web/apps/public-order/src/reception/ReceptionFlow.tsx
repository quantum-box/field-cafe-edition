import { useEffect, useRef, useState, type FormEvent } from 'react'

import { submitPreReception } from '../server/reception.functions'
import {
  formatExpiry,
  formatYen,
  type OwnerInput,
  type PreReception,
  type ReceptionForm,
} from './contract'
import {
  EMPTY_OWNER,
  emptyDog,
  toDogInput,
  toOwnerInput,
  validateDog,
  validateDogs,
  validateOwner,
  type DogForm,
} from './form'
import { forgetPreReception, recallPreReception, rememberPreReception } from './storage'

const STEPS = [
  { short: 'コース', title: '利用コースを選ぶ', help: '一緒に利用する愛犬の頭数を選んでください。' },
  { short: 'お客さま', title: 'お客さま情報', help: '受付に必要な連絡先を入力してください。' },
  { short: '愛犬', title: '愛犬について', help: '本日利用する愛犬の情報を入力してください。' },
  { short: '確認', title: 'ご利用前の確認', help: '安全にご利用いただくため、確認事項にご同意ください。' },
] as const

interface ReceptionFlowProps {
  tenantId: string
  form: ReceptionForm
}

/**
 * Dog run pre-reception on the guest's own phone: the same four steps as the
 * terminal, ending in a six-digit code instead of a reception number. The
 * number is issued when the guest types the code into the store's terminal
 * (ADR-0004). Until then nothing about them is in the customer ledger.
 */
export function ReceptionFlow({ tenantId, form }: ReceptionFlowProps) {
  const [currentStep, setCurrentStep] = useState(0)
  const [dogCount, setDogCount] = useState<number | null>(null)
  const [owner, setOwner] = useState<OwnerInput>(EMPTY_OWNER)
  const [dogs, setDogs] = useState<DogForm[]>([emptyDog()])
  const [confirmedRules, setConfirmedRules] = useState<string[]>([])
  const [stepError, setStepError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [result, setResult] = useState<PreReception | null>(null)
  const stepHeadingRef = useRef<HTMLHeadingElement>(null)

  // A code issued earlier today is worth more than a blank form.
  useEffect(() => {
    const remembered = recallPreReception(tenantId)
    if (remembered) setResult(remembered)
  }, [tenantId])

  const { limits } = form
  const course = form.courses.find((entry) => entry.dogCount === dogCount) ?? null
  const allRulesConfirmed =
    form.rules.length > 0 && form.rules.every((rule) => confirmedRules.includes(rule.id))

  const focusStep = () => window.requestAnimationFrame(() => stepHeadingRef.current?.focus())
  const moveToStep = (step: number) => {
    setCurrentStep(step)
    setStepError(null)
    setSubmitError(null)
    focusStep()
    window.scrollTo({ top: 0 })
  }

  const selectCourse = (size: number) => {
    setDogCount(size)
    setDogs((current) => Array.from({ length: size }, (_, index) => current[index] ?? emptyDog()))
    setStepError(null)
  }

  const updateOwner = (field: keyof OwnerInput, value: string) => {
    setOwner((current) => ({ ...current, [field]: value }))
  }

  const updateDog = <Field extends keyof DogForm>(index: number, field: Field, value: DogForm[Field]) => {
    setDogs((current) =>
      current.map((dog, dogIndex) => (dogIndex === index ? { ...dog, [field]: value } : dog)),
    )
  }

  const toggleRule = (ruleId: string) => {
    setConfirmedRules((current) =>
      current.includes(ruleId) ? current.filter((id) => id !== ruleId) : [...current, ruleId],
    )
  }

  const continueToNextStep = () => {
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

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (dogCount === null) return
    const error = validateOwner(owner, limits) ?? validateDogs(dogs, limits)
    if (error || !allRulesConfirmed) {
      setStepError(error ?? '未入力の項目があります。入力内容をご確認ください。')
      return
    }

    setSubmitting(true)
    setSubmitError(null)
    try {
      const created = await submitPreReception({
        data: {
          tenantId,
          owner: toOwnerInput(owner),
          dogs: dogs.map(toDogInput),
          confirmedRules,
        },
      })
      rememberPreReception(tenantId, created)
      setResult(created)
      window.scrollTo({ top: 0 })
    } catch (cause) {
      setSubmitError(cause instanceof Error ? cause.message : '事前受付を登録できませんでした。')
    } finally {
      setSubmitting(false)
    }
  }

  const startOver = () => {
    forgetPreReception(tenantId)
    setResult(null)
    setCurrentStep(0)
    setDogCount(null)
    setOwner(EMPTY_OWNER)
    setDogs([emptyDog()])
    setConfirmedRules([])
    setStepError(null)
    setSubmitError(null)
  }

  if (result) {
    return (
      <main className="public-page reception-page" aria-labelledby="reception-complete-title">
        <ReceptionHeader storeName={result.storeName} badge="事前受付 完了" />
        <section className="complete-card reception-complete" aria-live="polite">
          <span className="complete-mark" aria-hidden="true">✓</span>
          <p className="eyebrow">Pre check-in</p>
          <h1 id="reception-complete-title">事前受付ができました</h1>
          <p className="order-number-label">受付コード</p>
          <strong className="order-number reception-code">{result.code}</strong>
          <p className="complete-copy">
            店頭の受付端末で「事前受付コードを入力する」を選び、この6桁を入力してください。
            そのときに受付番号が発行されます。
          </p>
          <dl className="order-total-details">
            <div><dt>お名前</dt><dd>{result.ownerName}</dd></div>
            <div><dt>愛犬</dt><dd>{result.dogCount}頭</dd></div>
            <div><dt>お会計（目安）</dt><dd>{formatYen(result.totalAmount)}</dd></div>
          </dl>
          {result.expiresAt && (
            <p className="reception-expiry">有効期限: {formatExpiry(result.expiresAt)} まで</p>
          )}
          <p className="reception-note">
            この画面を閉じても、同じURLを開くとコードを表示できます。混合ワクチンの接種証明書は店頭でご提示ください。
          </p>
          <div className="form-actions complete-actions">
            <button type="button" className="button button-secondary" onClick={startOver}>
              別の内容で事前受付する
            </button>
          </div>
        </section>
      </main>
    )
  }

  return (
    <main className="public-page reception-page" aria-labelledby="reception-title">
      <ReceptionHeader storeName={form.storeName} badge="ドッグラン受付" />

      <nav className="reception-steps" aria-label="受付の進み具合">
        <ol>
          {STEPS.map((step, index) => (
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

      <form className="reception-card" onSubmit={submit} noValidate>
        <header className="reception-step-heading">
          <p className="eyebrow">Step {String(currentStep + 1).padStart(2, '0')} / {STEPS.length}</p>
          <h1 id="reception-title" ref={stepHeadingRef} tabIndex={-1}>{STEPS[currentStep].title}</h1>
          <p className="reception-help">{STEPS[currentStep].help}</p>
        </header>

        <div className="reception-step-body">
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
                  <span className="rc-course-title">{option.title}</span>
                  <strong>{formatYen(option.amount)}</strong>
                  <small>{option.note}</small>
                </label>
              ))}
              <p className="rc-course-timing">料金は店頭で受付した時刻で決まります。15時以降は夕方利用コースの料金になります。</p>
            </div>
          )}

          {currentStep === 1 && (
            <div className="rc-fields">
              <label className="rc-field">
                <span>お名前 <b>必須</b></span>
                <input autoComplete="name" value={owner.name} onChange={(event) => updateOwner('name', event.target.value)} placeholder="山田 花子" />
              </label>
              <label className="rc-field">
                <span>ふりがな <em>任意</em></span>
                <input value={owner.nameKana} onChange={(event) => updateOwner('nameKana', event.target.value)} placeholder="やまだ はなこ" />
                <small>店舗でお伺いする場合があります。</small>
              </label>
              <label className="rc-field">
                <span>電話番号 <b>必須</b></span>
                <input type="tel" inputMode="tel" autoComplete="tel" value={owner.phone} onChange={(event) => updateOwner('phone', event.target.value)} placeholder="090-1234-5678" />
              </label>
              <label className="rc-field">
                <span>メール <em>任意</em></span>
                <input type="email" inputMode="email" autoComplete="email" value={owner.email ?? ''} onChange={(event) => updateOwner('email', event.target.value)} placeholder="guest@example.com" />
              </label>
            </div>
          )}

          {currentStep === 2 && (
            <div className="rc-dogs">
              {dogs.map((dog, index) => (
                <fieldset className="rc-dog" key={index}>
                  <legend><span>Dog</span>{String(index + 1).padStart(2, '0')}</legend>
                  <div className="rc-fields">
                    <label className="rc-field">
                      <span>愛犬のお名前 <b>必須</b></span>
                      <input value={dog.name} onChange={(event) => updateDog(index, 'name', event.target.value)} placeholder="モカ" />
                    </label>
                    <label className="rc-field">
                      <span>犬種 <b>必須</b></span>
                      <input value={dog.breed} onChange={(event) => updateDog(index, 'breed', event.target.value)} placeholder="トイプードル" />
                    </label>
                    <div className="rc-field-row">
                      <label className="rc-field">
                        <span>年齢 <b>必須</b></span>
                        <span className="rc-input-suffix">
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
                      <label className="rc-field">
                        <span>性別 <b>必須</b></span>
                        <select value={dog.sex} onChange={(event) => updateDog(index, 'sex', event.target.value as DogForm['sex'])}>
                          <option value="">選択してください</option>
                          <option value="male">オス</option>
                          <option value="female">メス</option>
                        </select>
                      </label>
                    </div>
                  </div>
                  {validateDog(index, dog, limits) === null && (
                    <p className="rc-dog-status" aria-hidden="true">入力できました</p>
                  )}
                </fieldset>
              ))}
            </div>
          )}

          {currentStep === 3 && (
            <fieldset className="rc-rules">
              <legend className="sr-only">ご利用前の確認事項</legend>
              {form.rules.map((rule) => (
                <label key={rule.id} className={confirmedRules.includes(rule.id) ? 'is-checked' : ''}>
                  <input type="checkbox" checked={confirmedRules.includes(rule.id)} onChange={() => toggleRule(rule.id)} />
                  <span className="rc-check" aria-hidden="true">✓</span>
                  <span><strong>{rule.title}</strong><small>{rule.detail}</small></span>
                </label>
              ))}
            </fieldset>
          )}
        </div>

        {stepError && <p className="form-error" role="alert">{stepError}</p>}
        {submitError && <p className="form-error" role="alert">{submitError}</p>}

        <footer className="form-actions reception-actions">
          {currentStep > 0 ? (
            <button type="button" className="button button-secondary" onClick={() => moveToStep(currentStep - 1)}>
              戻る
            </button>
          ) : (
            <span />
          )}
          {currentStep < STEPS.length - 1 ? (
            <button type="button" className="button button-primary button-large" onClick={continueToNextStep}>
              次へ進む
            </button>
          ) : (
            <button type="submit" className="button button-primary button-large" disabled={submitting || !allRulesConfirmed}>
              {submitting ? '受付コードを発行中…' : 'この内容で事前受付する'}
            </button>
          )}
        </footer>
        <p className="reception-privacy">入力内容は店頭で受付が完了するまで、お客さま情報として登録されません。</p>
      </form>

      <section className="reception-summary" aria-label="入力内容">
        <h2>入力内容</h2>
        <dl>
          <div className={course ? 'is-filled' : ''}>
            <dt>ご利用コース</dt>
            <dd>{course ? `${course.title} · ${formatYen(course.amount)}` : '未選択'}</dd>
            {course && currentStep > 0 && <button type="button" onClick={() => moveToStep(0)}>変更</button>}
          </div>
          <div className={validateOwner(owner, limits) === null ? 'is-filled' : ''}>
            <dt>お客さま</dt>
            <dd>{owner.name.trim() || '入力待ち'}</dd>
            {currentStep > 1 && <button type="button" onClick={() => moveToStep(1)}>変更</button>}
          </div>
          <div className={dogCount !== null && validateDogs(dogs, limits) === null ? 'is-filled' : ''}>
            <dt>愛犬</dt>
            <dd>{dogs.some((dog) => dog.name.trim()) ? dogs.map((dog) => dog.name.trim() || '未入力').join('・') : '入力待ち'}</dd>
            {currentStep > 2 && <button type="button" onClick={() => moveToStep(2)}>変更</button>}
          </div>
          <div className={allRulesConfirmed ? 'is-filled' : ''}>
            <dt>ご利用前の確認</dt>
            <dd>{confirmedRules.length} / {form.rules.length} 項目</dd>
          </div>
        </dl>
      </section>
    </main>
  )
}

function ReceptionHeader({ storeName, badge }: { storeName: string; badge: string }) {
  return (
    <header className="order-header">
      <div>
        <p className="eyebrow">Field Cafe</p>
        <p className="location-label">{storeName}</p>
      </div>
      <span className="mode-badge">{badge}</span>
    </header>
  )
}
