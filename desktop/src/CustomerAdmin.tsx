import MembershipSummary from './MembershipSummary'
import Reception from './Reception'
import { useEffect, useState } from 'react'
import {
  fetchCustomer,
  fetchCustomers,
  fetchDashboard,
  fetchPreReceptions,
  fetchReceptions,
  publicReceptionUrl,
  recoverPreReception,
  type CustomerDetail,
  type CustomerRecord,
  type DashboardResponse,
  type DogRecord,
  type PreReceptionDog,
  type PreReceptionSummary,
  type ReceptionRecord,
} from './api'
import { useCurrentStore } from './auth/useCurrentStore'
import { currentStore } from './auth/session'
import { formatDate, formatDateTime, formatSex, formatYen } from './format'

type Tab = 'customers' | 'receptions' | 'pre-receptions'

const TABS: { id: Tab; label: string }[] = [
  { id: 'customers', label: '顧客一覧' },
  { id: 'receptions', label: '受付履歴' },
  { id: 'pre-receptions', label: '事前受付' },
]

/** 一覧の取得件数。API 側の上限（200）以内に収める。 */
const LIST_LIMIT = 100
const SEARCH_DEBOUNCE_MS = 250

const describeDogs = (dogs: (DogRecord | PreReceptionDog)[]) =>
  dogs.length === 0 ? '未登録' : dogs.map((dog) => `${dog.name}（${dog.breed}）`).join('・')

/**
 * スタッフ向けの顧客管理。
 *
 * お客さま本体は TACHYON Field の顧客台帳にある。この画面はそれを引いてきて、
 * このアプリだけが持つ愛犬と来場履歴を重ねて見せる。
 */
export default function CustomerAdmin() {
  const [refreshToken, setRefreshToken] = useState(0)
  const [tab, setTab] = useState<Tab>('customers')
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null)
  const [customers, setCustomers] = useState<CustomerRecord[]>([])
  const [receptions, setReceptions] = useState<ReceptionRecord[]>([])
  const [preReceptions, setPreReceptions] = useState<PreReceptionSummary[]>([])
  const [confirmingCode, setConfirmingCode] = useState<string | null>(null)
  const [recoveringCode, setRecoveringCode] = useState<string | null>(null)
  const [recoveryMessage, setRecoveryMessage] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const store = useCurrentStore()
  const [visibleStoreId, setVisibleStoreId] = useState(store?.id)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<CustomerDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setDashboard(null); setCustomers([]); setReceptions([]); setPreReceptions([])
    setSelectedId(null); setDetail(null); setConfirmingCode(null); setRecoveringCode(null)
    setRecoveryMessage(null); setError(null); setVisibleStoreId(store?.id)
  }, [store?.id])

  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedSearch(search.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [search])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)

    // 本日の集計はこのアプリのデータベースから、顧客一覧は TACHYON Field から
    // 来る。片方が落ちてももう片方は出せるよう、まとめて失敗させない。
    void Promise.allSettled([
      fetchDashboard(controller.signal),
      fetchCustomers({ query: appliedSearch || undefined, limit: LIST_LIMIT }, controller.signal),
      fetchReceptions({ limit: LIST_LIMIT }, controller.signal),
      fetchPreReceptions(controller.signal),
    ]).then(([dashboardResult, customerResult, receptionResult, preReceptionResult]) => {
      if (controller.signal.aborted) return

      if (dashboardResult.status === 'fulfilled') setDashboard(dashboardResult.value)
      if (customerResult.status === 'fulfilled') setCustomers(customerResult.value)
      if (receptionResult.status === 'fulfilled') setReceptions(receptionResult.value)
      if (preReceptionResult.status === 'fulfilled') setPreReceptions(preReceptionResult.value)

      const failure = [dashboardResult, customerResult, receptionResult, preReceptionResult].find(
        (result) => result.status === 'rejected',
      )
      setError(
        failure === undefined
          ? null
          : failure.reason instanceof Error
            ? failure.reason.message
            : '顧客情報を読み込めませんでした',
      )
      setLoading(false)
    })

    return () => controller.abort()
  }, [appliedSearch, refreshToken, store?.id])

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null)
      return
    }

    const controller = new AbortController()
    setDetail(null)
    fetchCustomer(selectedId, controller.signal)
      .then(value => { if (!controller.signal.aborted) setDetail(value) })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setError(cause instanceof Error ? cause.message : '顧客の詳細を読み込めませんでした')
      })

    return () => controller.abort()
  }, [selectedId, refreshToken, store?.id])

  const refresh = () => setRefreshToken((token) => token + 1)

  const checkIn = (code: string) => setConfirmingCode(code)
  const recover = async (code: string) => {
    const storeId = store?.id
    setRecoveringCode(code); setError(null); setRecoveryMessage(null)
    try {
      const result = await recoverPreReception(code)
      if (currentStore()?.id !== storeId) return
      setRecoveryMessage(`受付を復旧しました。受付番号 ${result.receptionNumber}`)
      refresh()
    } catch (cause) {
      if (currentStore()?.id === storeId) setError(cause instanceof Error ? cause.message : '受付を復旧できませんでした。')
    } finally { setRecoveringCode(null) }
  }

  const receptionUrl = store ? publicReceptionUrl(store.id) : null

  const copyReceptionUrl = async () => {
    if (!receptionUrl) return
    try {
      await navigator.clipboard.writeText(receptionUrl)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2_000)
    } catch {
      setCopied(false)
    }
  }

  if (visibleStoreId !== store?.id) return <p role="status">店舗を切り替えています。</p>

  if (confirmingCode) return <>
    <button type="button" className="back-button" onClick={() => { setConfirmingCode(null); refresh() }}>顧客管理へ戻る</button>
    <Reception initialCode={confirmingCode} onCancel={() => { setConfirmingCode(null); refresh() }} />
  </>

  return (
    <div className="customer-admin">
      <section className="page-intro">
        <div>
          <p className="section-code">
            Customer records / {dashboard ? formatDate(dashboard.businessDate) : '—'}
          </p>
          <h1>顧客管理</h1>
        </div>
        <p>セルフ受付で TACHYON Field に登録されたお客さまと、愛犬・来場履歴を確認できます。</p>
      </section>

      <div className="staff-toolbar">
        <div className="staff-tabs" role="tablist" aria-label="表示する情報">
          {TABS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              className={tab === entry.id ? 'is-active' : ''}
              onClick={() => setTab(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        <button type="button" className="refresh-button" onClick={refresh} disabled={loading}>
          {loading ? '読み込み中…' : '最新に更新'}
        </button>
      </div>

      <dl className="staff-stats">
        <div className="stat-tile">
          <dt>本日の受付</dt>
          <dd>{dashboard ? `${dashboard.today.receptionCount}件` : '—'}</dd>
        </div>
        <div className="stat-tile">
          <dt>本日の頭数</dt>
          <dd>{dashboard ? `${dashboard.today.dogCount}頭` : '—'}</dd>
        </div>
        <div className="stat-tile">
          <dt>本日の売上</dt>
          <dd>{dashboard ? formatYen(dashboard.today.totalAmount) : '—'}</dd>
        </div>
        <div className="stat-tile">
          <dt>本日のお客さま</dt>
          <dd>{dashboard ? `${dashboard.today.guestCount}名` : '—'}</dd>
          <small>{dashboard ? `うち ${dashboard.today.firstVisitCount}名がはじめて` : ''}</small>
        </div>
        <div className="stat-tile">
          <dt>事前受付 待ち</dt>
          <dd>{dashboard ? `${dashboard.today.pendingPreReceptionCount}件` : '—'}</dd>
          <small>スマートフォンで入力済み</small>
        </div>
      </dl>

      {error && (
        <p className="staff-error" role="alert">
          {error}
          <button type="button" className="retry-api" onClick={refresh}>再読み込みする</button>
        </p>
      )}

      {tab === 'pre-receptions' ? (
        <section className="record-panel" aria-labelledby="pre-reception-list-title">
          <header className="record-panel-header">
            <h2 id="pre-reception-list-title">事前受付</h2>
            <span>{preReceptions.length}件</span>
          </header>
          {recoveryMessage && <p role="status">{recoveryMessage}</p>}
          <div className="public-url">
            <div>
              <strong>お客さま用の事前受付URL</strong>
              <small>QRコードにして店頭やWebに掲示します。開いた方は自分のスマートフォンで入力できます。</small>
            </div>
            <code>{receptionUrl ?? '店舗が選ばれていません'}</code>
            <button type="button" onClick={() => void copyReceptionUrl()} disabled={!receptionUrl}>
              {copied ? 'コピーしました' : 'URLをコピー'}
            </button>
          </div>
          {preReceptions.length === 0 ? (
            <p className="record-empty">
              {loading ? '読み込んでいます…' : '受付を待っている事前受付はありません。'}
            </p>
          ) : (
            <ul className="reception-list pre-reception-list">
              {preReceptions.map((entry) => (
                <li key={entry.code}>
                  <span className="reception-number">{entry.code}</span>
                  <span className="reception-when">{formatDateTime(entry.createdAt)}</span>
                  <span className="reception-guest">
                    <strong>{entry.owner.name}</strong>
                    <small>{entry.owner.phone} · {describeDogs(entry.dogs)}</small>
                    {entry.status !== 'pending' && <small role="status">受付結果を確認中です。再登録せず、Field と受付履歴を確認してください。</small>}
                  </span>
                  <span className="reception-amount">
                    <strong>{formatYen(entry.totalAmount)}</strong>
                    <small>{entry.dogCount}頭</small>
                  </span>
                  <button
                    type="button"
                    className="check-in-button"
                    onClick={() => void checkIn(entry.code)}
                    disabled={confirmingCode !== null || entry.status !== 'pending'}
                  >
                    {confirmingCode === entry.code ? '受付中…' : '受付する'}
                  </button>
                  {entry.status === 'uncertain' && <button type="button" disabled={recoveringCode !== null} onClick={() => void recover(entry.code)}>{recoveringCode === entry.code ? '復旧中…' : '受付結果を復旧'}</button>}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : tab === 'customers' ? (
        <div className="staff-workspace">
          <section className="record-panel" aria-labelledby="customer-list-title">
            <header className="record-panel-header">
              <h2 id="customer-list-title">お客さま</h2>
              <span>{customers.length}件</span>
            </header>
            <label className="field staff-search">
              <span className="sr-only">お客さまを検索</span>
              <input
                type="search"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="お名前・ふりがな・電話番号で検索"
              />
            </label>
            {customers.length === 0 ? (
              <p className="record-empty">
                {loading ? '読み込んでいます…' : '該当するお客さまがいません。'}
              </p>
            ) : (
              <ul className="customer-list">
                {customers.map((customer) => (
                  <li key={customer.customerId}>
                    <button
                      type="button"
                      className={selectedId === customer.customerId ? 'is-selected' : ''}
                      onClick={() => setSelectedId(customer.customerId)}
                      aria-pressed={selectedId === customer.customerId}
                    >
                      <span className="customer-name">
                        <strong>{customer.name}</strong>
                        <small>{customer.nameKana ?? '—'}</small>
                      </span>
                      <span className="customer-meta">
                        <em>{customer.phone ?? '—'}</em>
                        <small>{describeDogs(customer.dogs)}</small>
                      </span>
                      <span className="customer-visits">
                        <strong>{customer.visitCount}回</strong>
                        <small>
                          {customer.lastVisitedAt ? formatDateTime(customer.lastVisitedAt) : '未来場'}
                        </small>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="record-panel customer-detail" aria-labelledby="customer-detail-title">
            <header className="record-panel-header">
              <h2 id="customer-detail-title">お客さまの詳細</h2>
              {detail && <span>累計 {formatYen(detail.totalAmount)}</span>}
            </header>

            {!detail ? (
              <p className="record-empty">
                {selectedId === null ? '一覧からお客さまを選んでください。' : '読み込んでいます…'}
              </p>
            ) : (
              <div className="detail-body">
                <div className="detail-headline">
                  <strong>{detail.name}</strong>
                  <small>{detail.nameKana ?? '—'}</small>
                </div>
                <dl className="detail-fields">
                  <div><dt>電話番号</dt><dd>{detail.phone ?? '—'}</dd></div>
                  <div><dt>メール</dt><dd>{detail.email ?? '—'}</dd></div>
                  <div><dt>来場回数</dt><dd>{detail.visitCount}回</dd></div>
                  <div>
                    <dt>最終来場</dt>
                    <dd>{detail.lastVisitedAt ? formatDateTime(detail.lastVisitedAt) : '—'}</dd>
                  </div>
                  <div><dt>Field 顧客ID</dt><dd className="field-id">{detail.customerId}</dd></div>
                </dl>

                <MembershipSummary key={`${store?.id ?? ''}:${detail.customerId}`} customerId={detail.customerId} />

                <h3 className="detail-section">愛犬</h3>
                <ul className="dog-list">
                  {detail.dogs.map((dog) => (
                    <li key={dog.dogId}>
                      <strong>{dog.name}</strong>
                      <span>{dog.breed}</span>
                      <em>{dog.ageYears}歳 / {formatSex(dog.sex)}</em>
                    </li>
                  ))}
                  {detail.dogs.length === 0 && (
                    <li className="record-empty">登録された愛犬はありません。</li>
                  )}
                </ul>

                <h3 className="detail-section">来場履歴</h3>
                <ul className="history-list">
                  {detail.receptions.map((reception) => (
                    <li key={reception.receptionId}>
                      <strong>{reception.receptionNumber}</strong>
                      <span>{formatDateTime(reception.receivedAt)}</span>
                      <em>{reception.dogCount}頭 / {formatYen(reception.totalAmount)}</em>
                    </li>
                  ))}
                  {detail.receptions.length === 0 && (
                    <li className="record-empty">来場履歴はありません。</li>
                  )}
                </ul>
              </div>
            )}
          </section>
        </div>
      ) : (
        <section className="record-panel" aria-labelledby="reception-list-title">
          <header className="record-panel-header">
            <h2 id="reception-list-title">受付履歴</h2>
            <span>{receptions.length}件</span>
          </header>
          {receptions.length === 0 ? (
            <p className="record-empty">
              {loading ? '読み込んでいます…' : 'まだ受付がありません。'}
            </p>
          ) : (
            <ul className="reception-list">
              {receptions.map((reception) => (
                <li key={reception.receptionId}>
                  <span className="reception-number">{reception.receptionNumber}</span>
                  <span className="reception-when">{formatDateTime(reception.receivedAt)}</span>
                  <span className="reception-guest">
                    <button
                      type="button"
                      onClick={() => {
                        setTab('customers')
                        setSelectedId(reception.customer.customerId)
                      }}
                    >
                      {reception.customer.name}
                    </button>
                    <small>{describeDogs(reception.dogs)}</small>
                  </span>
                  <span className="reception-amount">
                    <strong>{formatYen(reception.totalAmount)}</strong>
                    <small>{reception.dogCount}頭</small>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  )
}
