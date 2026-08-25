import { useEffect, useState } from 'react'
import {
  fetchCustomer,
  fetchCustomers,
  fetchDashboard,
  fetchReceptions,
  type CustomerDetail,
  type CustomerRecord,
  type DashboardResponse,
  type DogRecord,
  type ReceptionRecord,
} from './api'
import { formatDate, formatDateTime, formatSex, formatYen } from './format'
import type { ConnectionState } from './connection'

type Tab = 'customers' | 'receptions'

const TABS: { id: Tab; label: string }[] = [
  { id: 'customers', label: '顧客一覧' },
  { id: 'receptions', label: '受付履歴' },
]

/** 一覧の取得件数。API 側の上限（200）以内に収める。 */
const LIST_LIMIT = 100
const SEARCH_DEBOUNCE_MS = 250

interface Props {
  connection: ConnectionState
  onRetryConnection: () => void
}

const describeDogs = (dogs: DogRecord[]) =>
  dogs.length === 0 ? '未登録' : dogs.map((dog) => `${dog.name}（${dog.breed}）`).join('・')

export default function StaffApp({ connection, onRetryConnection }: Props) {
  const [refreshToken, setRefreshToken] = useState(0)
  const [tab, setTab] = useState<Tab>('customers')
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [dashboard, setDashboard] = useState<DashboardResponse | null>(null)
  const [customers, setCustomers] = useState<CustomerRecord[]>([])
  const [receptions, setReceptions] = useState<ReceptionRecord[]>([])
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [detail, setDetail] = useState<CustomerDetail | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedSearch(search.trim()), SEARCH_DEBOUNCE_MS)
    return () => window.clearTimeout(timer)
  }, [search])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)

    Promise.all([
      fetchDashboard(controller.signal),
      fetchCustomers({ query: appliedSearch || undefined, limit: LIST_LIMIT }, controller.signal),
      fetchReceptions({ limit: LIST_LIMIT }, controller.signal),
    ])
      .then(([dashboardResult, customerResult, receptionResult]) => {
        setDashboard(dashboardResult)
        setCustomers(customerResult)
        setReceptions(receptionResult)
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setError(cause instanceof Error ? cause.message : '顧客情報を読み込めませんでした')
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })

    return () => controller.abort()
  }, [appliedSearch, refreshToken])

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null)
      return
    }

    const controller = new AbortController()
    setDetail(null)
    fetchCustomer(selectedId, controller.signal)
      .then(setDetail)
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return
        setError(cause instanceof Error ? cause.message : '顧客の詳細を読み込めませんでした')
      })

    return () => controller.abort()
  }, [selectedId, refreshToken])

  const refresh = () => {
    onRetryConnection()
    setRefreshToken((token) => token + 1)
  }

  return (
    <div className="staff-app">
      <section className="page-intro">
        <div>
          <p className="section-code">Customer records / {dashboard ? formatDate(dashboard.businessDate) : '—'}</p>
          <h1>顧客管理</h1>
        </div>
        <p>セルフ受付で登録されたお客さまと愛犬、来場履歴を確認できます。</p>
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
          <dt>登録顧客</dt>
          <dd>{dashboard ? `${dashboard.customerCount}名` : '—'}</dd>
          <small>{dashboard ? `本日 ${dashboard.newCustomerCount}名が新規` : ''}</small>
        </div>
      </dl>

      {error && (
        <p className="staff-error" role="alert">
          {error}
          <button type="button" className="retry-api" onClick={refresh}>再読み込みする</button>
        </p>
      )}

      {connection === 'error' && !error && (
        <p className="staff-error" role="alert">
          受付サービスへ接続できません。
          <button type="button" className="retry-api" onClick={refresh}>再接続する</button>
        </p>
      )}

      {tab === 'customers' ? (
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
              <p className="record-empty">{loading ? '読み込んでいます…' : '該当するお客さまがいません。'}</p>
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
                        <small>{customer.nameKana}</small>
                      </span>
                      <span className="customer-meta">
                        <em>{customer.phone}</em>
                        <small>{describeDogs(customer.dogs)}</small>
                      </span>
                      <span className="customer-visits">
                        <strong>{customer.visitCount}回</strong>
                        <small>{customer.lastVisitedAt ? formatDateTime(customer.lastVisitedAt) : '未来場'}</small>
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
                  <small>{detail.nameKana}</small>
                </div>
                <dl className="detail-fields">
                  <div><dt>電話番号</dt><dd>{detail.phone}</dd></div>
                  <div><dt>メール</dt><dd>{detail.email ?? '—'}</dd></div>
                  <div><dt>住所</dt><dd>{detail.address ?? '—'}</dd></div>
                  <div><dt>登録日</dt><dd>{formatDate(detail.createdAt)}</dd></div>
                  <div><dt>来場回数</dt><dd>{detail.visitCount}回</dd></div>
                  <div><dt>最終来場</dt><dd>{detail.lastVisitedAt ? formatDateTime(detail.lastVisitedAt) : '—'}</dd></div>
                </dl>

                <h3 className="detail-section">愛犬</h3>
                <ul className="dog-list">
                  {detail.dogs.map((dog) => (
                    <li key={dog.dogId}>
                      <strong>{dog.name}</strong>
                      <span>{dog.breed}</span>
                      <em>{dog.ageYears}歳 / {formatSex(dog.sex)}</em>
                    </li>
                  ))}
                  {detail.dogs.length === 0 && <li className="record-empty">登録された愛犬はありません。</li>}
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
                  {detail.receptions.length === 0 && <li className="record-empty">来場履歴はありません。</li>}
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
            <p className="record-empty">{loading ? '読み込んでいます…' : 'まだ受付がありません。'}</p>
          ) : (
            <ul className="reception-list">
              {receptions.map((reception) => (
                <li key={reception.receptionId}>
                  <span className="reception-number">{reception.receptionNumber}</span>
                  <span className="reception-when">{formatDateTime(reception.receivedAt)}</span>
                  <span className="reception-guest">
                    <button type="button" onClick={() => { setTab('customers'); setSelectedId(reception.customer.customerId) }}>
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
