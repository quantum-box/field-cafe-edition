import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  createReception,
  fetchHealth,
  type ReceptionDog,
  type ReceptionOwner,
  type ReceptionResponse,
} from './api'

type ConnectionState = 'loading' | 'connected' | 'error'
type CourseSize = 1 | 2

const RULES = [
  {
    id: 'vaccination',
    title: '混合ワクチンを確認済み',
    detail: '接種証明書が有効期間内であること',
  },
  {
    id: 'health',
    title: '本日の体調に問題なし',
    detail: '皮膚病・伝染性疾患などの異常がないこと',
  },
  {
    id: 'supervision',
    title: '愛犬から目を離さない',
    detail: 'トラブル時は当事者同士で対応すること',
  },
  {
    id: 'manners',
    title: '施設内のマナーに同意',
    detail: '無駄吠え防止・持ち込みルールを守ること',
  },
] as const

const EMPTY_OWNER: ReceptionOwner = {
  name: '',
  nameKana: '',
  phone: '',
  email: '',
  address: '',
}

const emptyDog = (): ReceptionDog => ({
  name: '',
  breed: '',
  ageYears: 0,
  sex: 'male',
})

const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

export default function App() {
  const [connection, setConnection] = useState<ConnectionState>('loading')
  const [courseSize, setCourseSize] = useState<CourseSize>(1)
  const [owner, setOwner] = useState<ReceptionOwner>(EMPTY_OWNER)
  const [dogs, setDogs] = useState<ReceptionDog[]>([emptyDog()])
  const [confirmedRules, setConfirmedRules] = useState<string[]>([])
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [receipt, setReceipt] = useState<ReceptionResponse | null>(null)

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

  const totalAmount = courseSize === 1 ? 1600 : 2600
  const allRulesConfirmed = confirmedRules.length === RULES.length
  const today = useMemo(
    () =>
      new Intl.DateTimeFormat('ja-JP', {
        month: 'long',
        day: 'numeric',
        weekday: 'short',
      }).format(new Date()),
    [],
  )

  const selectCourse = (size: CourseSize) => {
    setCourseSize(size)
    setDogs((current) =>
      size === 2 ? [current[0] ?? emptyDog(), current[1] ?? emptyDog()] : [current[0] ?? emptyDog()],
    )
  }

  const updateOwner = (field: keyof ReceptionOwner, value: string) => {
    setOwner((current) => ({ ...current, [field]: value }))
  }

  const updateDog = <Field extends keyof ReceptionDog>(
    index: number,
    field: Field,
    value: ReceptionDog[Field],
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

  const submitReception = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!allRulesConfirmed || connection !== 'connected') return

    setSubmitting(true)
    setSubmitError(null)
    try {
      const response = await createReception({ owner, dogs, confirmedRules })
      setReceipt(response)
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : '受付を登録できませんでした')
    } finally {
      setSubmitting(false)
    }
  }

  const resetReception = () => {
    setCourseSize(1)
    setOwner(EMPTY_OWNER)
    setDogs([emptyDog()])
    setConfirmedRules([])
    setSubmitError(null)
    setReceipt(null)
  }

  return (
    <div className="reception-app">
      <header className="app-header">
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true">F</span>
          <div>
            <strong>Field Cafe Edition</strong>
            <span>Bernard Square</span>
          </div>
        </div>
        <nav aria-label="現在の画面">
          <span className="nav-index">01</span>
          <strong>ドッグラン受付</strong>
        </nav>
        <div className={`api-pill api-${connection}`} aria-live="polite">
          <span aria-hidden="true" />
          {connection === 'loading' && '接続確認中'}
          {connection === 'connected' && '受付API 稼働中'}
          {connection === 'error' && '受付API 停止中'}
        </div>
      </header>

      <form className="reception-workspace" onSubmit={submitReception}>
        <main className="form-column">
          <section className="page-intro">
            <div>
              <p className="section-code">Reception / {today}</p>
              <h1>本日の受付</h1>
            </div>
            <p>ご利用コースとお客様情報を確認し、受付票を発行します。</p>
          </section>

          <fieldset className="form-section course-section">
            <legend>
              <span>01</span>
              ご利用コース
            </legend>
            <div className="course-options">
              {([1, 2] as const).map((size) => {
                const amount = size === 1 ? 1600 : 2600
                return (
                  <label className={`course-option ${courseSize === size ? 'is-selected' : ''}`} key={size}>
                    <input
                      type="radio"
                      name="courseSize"
                      value={size}
                      checked={courseSize === size}
                      onChange={() => selectCourse(size)}
                    />
                    <span className="course-dog-count">犬 {size}頭</span>
                    <strong>{formatYen(amount)}</strong>
                    <small>ドッグラン + ご飲食利用券</small>
                  </label>
                )
              })}
            </div>
          </fieldset>

          <fieldset className="form-section">
            <legend>
              <span>02</span>
              飼い主さま
            </legend>
            <div className="field-grid owner-grid">
              <label className="field">
                <span>氏名 <b>必須</b></span>
                <input
                  required
                  autoComplete="name"
                  value={owner.name}
                  onChange={(event) => updateOwner('name', event.target.value)}
                  placeholder="山田 花子"
                />
              </label>
              <label className="field">
                <span>ふりがな <b>必須</b></span>
                <input
                  required
                  value={owner.nameKana}
                  onChange={(event) => updateOwner('nameKana', event.target.value)}
                  placeholder="やまだ はなこ"
                />
              </label>
              <label className="field">
                <span>電話番号 <b>必須</b></span>
                <input
                  required
                  type="tel"
                  autoComplete="tel"
                  value={owner.phone}
                  onChange={(event) => updateOwner('phone', event.target.value)}
                  placeholder="090-1234-5678"
                />
              </label>
              <label className="field">
                <span>メール</span>
                <input
                  type="email"
                  autoComplete="email"
                  value={owner.email}
                  onChange={(event) => updateOwner('email', event.target.value)}
                  placeholder="guest@example.com"
                />
              </label>
              <label className="field field-wide">
                <span>住所</span>
                <input
                  autoComplete="street-address"
                  value={owner.address}
                  onChange={(event) => updateOwner('address', event.target.value)}
                  placeholder="市区町村から入力"
                />
              </label>
            </div>
          </fieldset>

          <section className="form-section dog-section" aria-labelledby="dog-heading">
            <h2 id="dog-heading">
              <span>03</span>
              愛犬情報
            </h2>
            <div className="dog-cards">
              {dogs.map((dog, index) => (
                <fieldset className="dog-card" key={index}>
                  <legend>
                    <span>Dog</span>
                    {String(index + 1).padStart(2, '0')}
                  </legend>
                  <div className="field-grid dog-grid">
                    <label className="field">
                      <span>愛犬名 <b>必須</b></span>
                      <input
                        required
                        value={dog.name}
                        onChange={(event) => updateDog(index, 'name', event.target.value)}
                        placeholder="モカ"
                      />
                    </label>
                    <label className="field">
                      <span>犬種 <b>必須</b></span>
                      <input
                        required
                        value={dog.breed}
                        onChange={(event) => updateDog(index, 'breed', event.target.value)}
                        placeholder="トイプードル"
                      />
                    </label>
                    <label className="field field-compact">
                      <span>年齢 <b>必須</b></span>
                      <span className="input-suffix">
                        <input
                          required
                          min="0"
                          max="30"
                          type="number"
                          value={dog.ageYears}
                          onChange={(event) => updateDog(index, 'ageYears', Number(event.target.value))}
                        />
                        歳
                      </span>
                    </label>
                    <label className="field field-compact">
                      <span>性別 <b>必須</b></span>
                      <select
                        value={dog.sex}
                        onChange={(event) => updateDog(index, 'sex', event.target.value as ReceptionDog['sex'])}
                      >
                        <option value="male">オス</option>
                        <option value="female">メス</option>
                      </select>
                    </label>
                  </div>
                </fieldset>
              ))}
            </div>
          </section>
        </main>

        <aside className="receipt-column" aria-labelledby="receipt-title">
          <div className="receipt-paper">
            <div className="receipt-notch" aria-hidden="true" />
            <header className="receipt-header">
              <div>
                <span>Day pass</span>
                <h2 id="receipt-title">本日の受付票</h2>
              </div>
              <strong>{today}</strong>
            </header>

            {receipt ? (
              <div className="reception-complete" aria-live="polite">
                <span className="complete-stamp">受付済</span>
                <p>Reception number</p>
                <strong>{`RCP-${String(receipt.receptionId).padStart(4, '0')}`}</strong>
                <dl>
                  <div><dt>愛犬</dt><dd>{receipt.dogCount}頭</dd></div>
                  <div><dt>お会計</dt><dd>{formatYen(receipt.totalAmount)}</dd></div>
                </dl>
                <button type="button" className="next-button" onClick={resetReception}>
                  次の受付をはじめる
                </button>
              </div>
            ) : (
              <>
                <div className="price-line">
                  <span>ドッグラン 1日利用</span>
                  <strong>{formatYen(totalAmount)}</strong>
                  <small>犬 {courseSize}頭 / 飲食利用券込み</small>
                </div>

                <fieldset className="rules-list">
                  <legend>ご利用前の確認</legend>
                  {RULES.map((rule) => (
                    <label key={rule.id} className={confirmedRules.includes(rule.id) ? 'is-checked' : ''}>
                      <input
                        type="checkbox"
                        checked={confirmedRules.includes(rule.id)}
                        onChange={() => toggleRule(rule.id)}
                      />
                      <span className="check-box" aria-hidden="true">✓</span>
                      <span>
                        <strong>{rule.title}</strong>
                        <small>{rule.detail}</small>
                      </span>
                    </label>
                  ))}
                </fieldset>

                {submitError && <p className="submit-error" role="alert">{submitError}</p>}
                {connection === 'error' && (
                  <button type="button" className="retry-api" onClick={() => void checkConnection()}>
                    APIへ再接続
                  </button>
                )}
                <button
                  type="submit"
                  className="submit-button"
                  disabled={!allRulesConfirmed || connection !== 'connected' || submitting}
                >
                  {submitting ? '受付票を発行中…' : '受付を完了する'}
                  <span aria-hidden="true">→</span>
                </button>
                {!allRulesConfirmed && (
                  <p className="submit-hint">4つの確認事項をすべてチェックしてください</p>
                )}
              </>
            )}

            <footer>
              <span>Bernard Square</span>
              <span>Field Cafe / Reception</span>
            </footer>
          </div>
        </aside>
      </form>
    </div>
  )
}
