import { useEffect, useState } from 'react'
import { fetchFieldDirectReceptions, fetchPreReceptions, fetchReceptionPage, recoverPreReception, type FieldDirectReception, type PreReceptionSummary, type ReceptionRecord, type ReturningCustomer } from './api'
import { formatDateTime, formatSex, formatYen } from './format'
import MembershipSummary from './MembershipSummary'
import MemberNumberReception from './MemberNumberReception'
import Reception from './Reception'
import { ReceptionPhoneSearch } from './ReturningCustomerLookup'
import { credentialReview, readReceptionReviews, type CredentialReview, type ReviewedReception } from './receptionReview'

function businessDate() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date())
}

export default function ReceptionAdmin() {
  const [date, setDate] = useState(businessDate)
  const [query, setQuery] = useState('')
  const [search, setSearch] = useState('')
  const [pendingOnly, setPendingOnly] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const [rows, setRows] = useState<ReviewedReception[]>([])
  const [pending, setPending] = useState<PreReceptionSummary[]>([])
  const [selected, setSelected] = useState<ReceptionRecord | null>(null)
  const [code, setCode] = useState('')
  const [confirmingCode, setConfirmingCode] = useState<string | null>(null)
  const [returningCustomer, setReturningCustomer] = useState<ReturningCustomer | null>(null)
  const [cursor, setCursor] = useState<{ beforeReceivedAt: string; beforeId: number } | null>(null)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pendingLoading, setPendingLoading] = useState(true)
  const [pendingError, setPendingError] = useState<string | null>(null)
  const [recovering, setRecovering] = useState<string | null>(null)
  const [recoveryMessage, setRecoveryMessage] = useState<string | null>(null)
  const [fieldDirect, setFieldDirect] = useState<FieldDirectReception[]>([])
  const [fieldDirectError, setFieldDirectError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    if (!cursor) {
      setRows([])
      setHasMore(false)
    }
    async function load() {
      const cache = new Map<string, CredentialReview>()
      let next = cursor
      let more = false
      try {
        do {
          const page = await fetchReceptionPage({ date: date || undefined, query: search || undefined, limit: 30, ...next }, controller.signal)
          const reviewed = await readReceptionReviews(page.receptions, cache, controller.signal)
          const append = next !== null
          setRows(current => append ? [...current, ...reviewed] : reviewed)
          more = page.hasMore
          const last = page.receptions.at(-1)
          if (more && !last) throw new Error('受付一覧の続きを取得できませんでした。再読み込みしてください。')
          next = last ? { beforeReceivedAt: last.receivedAt, beforeId: last.receptionId } : null
        } while (pendingOnly && more)
        setHasMore(!pendingOnly && more)
      } catch (cause) {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '受付一覧を読み込めませんでした。')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    void load()
    return () => controller.abort()
  }, [date, search, refresh, cursor, pendingOnly])

  useEffect(() => {
    const controller = new AbortController()
    setPendingError(null)
    setPendingLoading(true)
    fetchPreReceptions(controller.signal)
      .then(items => { if (!controller.signal.aborted) setPending(items) })
      .catch(cause => {
        if (!controller.signal.aborted) setPendingError(cause instanceof Error ? cause.message : '事前受付を読み込めませんでした。')
      })
      .finally(() => { if (!controller.signal.aborted) setPendingLoading(false) })
    return () => controller.abort()
  }, [refresh])

  // Field の画面で直接登録された受付。Cafe の受付票がないので一覧とは別に見せる。
  useEffect(() => {
    const controller = new AbortController()
    setFieldDirect([])
    setFieldDirectError(null)
    if (!date) return
    fetchFieldDirectReceptions(date, controller.signal)
      .then(items => { if (!controller.signal.aborted) setFieldDirect(items) })
      .catch(cause => {
        if (!controller.signal.aborted) setFieldDirectError(cause instanceof Error ? cause.message : 'Fieldで登録された受付を読み込めませんでした。')
      })
    return () => controller.abort()
  }, [date, refresh])

  const reload = () => {
    setCursor(null)
    setRefresh(value => value + 1)
  }

  async function recover(codeToRecover: string) {
    setRecovering(codeToRecover)
    setPendingError(null)
    try {
      const result = await recoverPreReception(codeToRecover)
      setRecoveryMessage(`受付を復旧しました。受付番号 ${result.receptionNumber}`)
      reload()
    } catch (cause) {
      setPendingError(cause instanceof Error ? cause.message : '受付を復旧できませんでした。')
    } finally {
      setRecovering(null)
    }
  }

  const visibleRows = pendingOnly ? rows.filter(row => row.credentialReview !== null && (row.credentialReview.pending > 0 || row.credentialReview.total === 0)) : rows
  const term = search.toLowerCase()
  const visibleFieldDirect = pendingOnly ? [] : fieldDirect.filter(item => !term || [item.customerName, ...item.dogNames].some(value => value.toLowerCase().includes(term)))
  const unknownCount = new Set(rows.filter(row => row.credentialReview === null).map(row => row.customer.customerId)).size

  if (confirmingCode !== null) return <div className="reception-admin">
    <button type="button" className="refresh-button" onClick={() => { setConfirmingCode(null); reload() }}>受付確認の一覧へ戻る</button>
    <Reception key={confirmingCode} initialCode={confirmingCode} staff onCancel={() => { setConfirmingCode(null); reload() }} />
  </div>

  if (returningCustomer) {
    const close = () => { setReturningCustomer(null); reload() }
    return <div className="reception-admin">
      <button type="button" className="refresh-button" onClick={close}>受付確認の一覧へ戻る</button>
      <Reception returningCustomer={returningCustomer} onCancel={close} />
    </div>
  }

  return <div className="reception-admin">
    <section className="page-intro">
      <div><p className="section-code">Dog run / Reception</p><h1>ドッグラン受付確認</h1></div>
      <p>事前受付を確定し、Cafeで受付したお客さまの証明書を確認します。</p>
    </section>
    <ReceptionPhoneSearch onSelect={setReturningCustomer} />
    <MemberNumberReception onDone={reload} />
    <section className="record-panel reception-admin-pending" aria-labelledby="pending-title">
      <h2 id="pending-title">事前受付の確認</h2>
      <form className="reception-admin-code" onSubmit={event => { event.preventDefault(); if (/^\d{6}$/.test(code)) setConfirmingCode(code) }}>
        <label>受付コード<input value={code} inputMode="numeric" pattern="[0-9]{6}" maxLength={6} placeholder="6桁のコード" onChange={event => setCode(event.target.value.replace(/\D/g, ''))} /></label>
        <button type="submit" className="primary-button" disabled={!/^\d{6}$/.test(code)}>内容を確認する</button>
      </form>
      {pendingError && <p role="alert" className="staff-error">{pendingError}</p>}
      {recoveryMessage && <p role="status">{recoveryMessage}</p>}
      {pendingLoading && <p role="status">事前受付を読み込んでいます…</p>}
      {!pendingLoading && pending.length === 0 && !pendingError && <p>受付待ちの事前受付はありません。</p>}
      <ul className="reception-admin-pending-list">{pending.map(item => <li key={item.code}>
        <div><strong>{item.owner.name || item.owner.nameKana || item.owner.phone || item.owner.email}{item.returningVisit && '（再来店）'}</strong><span>受付コード {item.code} · {item.dogs.map(dog => dog.name).join('・')} · {formatYen(item.totalAmount)}</span></div>
        {item.status === 'pending'
          ? <button type="button" className="refresh-button" onClick={() => setConfirmingCode(item.code)}>受付内容を確認</button>
          : <span>受付結果を確認中</span>}
        {item.status === 'uncertain' && <button type="button" className="refresh-button" disabled={recovering !== null} onClick={() => void recover(item.code)}>{recovering === item.code ? '復旧中…' : '受付結果を復旧'}</button>}
      </li>)}</ul>
    </section>
    <div className="reception-admin-toolbar">
      <form onSubmit={event => { event.preventDefault(); setSearch(query.trim()); setCursor(null); setSelected(null) }}>
        <label>受付日<input type="date" value={date} onChange={event => { setDate(event.target.value); setCursor(null); setSelected(null) }} /></label>
        <label>受付を検索<input value={query} placeholder="お名前・愛犬の名前・電話番号・受付番号" onChange={event => setQuery(event.target.value)} /></label>
        <button type="submit" className="refresh-button">検索</button>
      </form>
      <label className="reception-review-filter"><input type="checkbox" checked={pendingOnly} onChange={event => {
        setPendingOnly(event.target.checked)
        setCursor(null)
        setSelected(null)
      }} />スタッフ確認待ちのみ</label>
      <button type="button" className="refresh-button" onClick={reload} disabled={loading}>最新に更新</button>
    </div>
    <div className="reception-admin-grid">
      <section className="record-panel" aria-labelledby="reception-list-title">
        <h2 id="reception-list-title">Cafeの受付票</h2>
        {error && <p role="alert" className="staff-error">{error}</p>}
        {loading && <p role="status">{pendingOnly ? 'スタッフ確認待ちのお客さまを調べています…' : '受付と証明書の確認状況を読み込んでいます…'}</p>}
        {unknownCount > 0 && <p role="alert" className="staff-error">{unknownCount}名の証明書の確認状況を取得できませんでした。「最新に更新」で再確認してください。</p>}
        {!loading && !error && unknownCount === 0 && visibleRows.length === 0 && <p>{pendingOnly ? 'スタッフ確認待ちのお客さまはいません。' : '該当する受付はありません。'}</p>}
        <ul className="reception-admin-list">{visibleRows.map(item => <li key={item.receptionId}>
          <button type="button" aria-pressed={selected?.receptionId === item.receptionId} onClick={() => setSelected(item)}>
            <span>{item.receptionNumber} · {formatDateTime(item.receivedAt)}</span>
            <strong>{item.customer.name}</strong>
            <span className={`credential-review-badge ${item.credentialReview === null ? 'is-unknown' : item.credentialReview.pending > 0 || item.credentialReview.total === 0 ? 'is-pending' : 'is-confirmed'}`}>
              {item.credentialReview === null ? '確認状況を取得できません' : item.credentialReview.pending > 0 ? `スタッフ確認待ち ${item.credentialReview.pending}件` : item.credentialReview.total > 0 ? '証明書確認済み' : '証明書未登録・要確認'}
            </span>
            <span>{item.dogs.map(dog => dog.name).join('・')} · {item.dogCount}頭 · {formatYen(item.totalAmount)}</span>
            <small>受付内容・証明書を確認 →</small>
          </button>
        </li>)}</ul>
        {hasMore && <button type="button" className="refresh-button" disabled={loading} onClick={() => {
          const last = rows.at(-1)
          if (last) setCursor({ beforeReceivedAt: last.receivedAt, beforeId: last.receptionId })
        }}>さらに読み込む</button>}
        {fieldDirectError && <p role="alert" className="staff-error">{fieldDirectError}</p>}
        {visibleFieldDirect.length > 0 && <section aria-labelledby="field-direct-title">
          <h3 id="field-direct-title">Fieldで直接登録された受付</h3>
          <p>Fieldの画面で登録された受付です。Cafeの受付票がないため、証明書の確認や飲食割引券は使えません。</p>
          <ul className="reception-admin-pending-list">{visibleFieldDirect.map(item => <li key={item.usageReceptionId}>
            <div><strong>{item.customerName || 'お名前未登録'}</strong><span>{formatDateTime(item.receivedAt)}{item.dogNames.length > 0 && ` · ${item.dogNames.join('・')} · ${item.dogNames.length}頭`}</span></div>
          </li>)}</ul>
        </section>}
      </section>
      <section className="record-panel reception-admin-detail" aria-labelledby="reception-detail-title">
        <h2 id="reception-detail-title">受付内容の確認</h2>
        {!selected ? <p>一覧から受付を選ぶと、お客さま・愛犬・証明書の確認ができます。</p> : <>
          <p className="section-code">{selected.receptionNumber} · {formatDateTime(selected.receivedAt)}</p>
          <h3>{selected.customer.name}</h3>
          <p>{selected.customer.nameKana} · {selected.customer.phone || '電話番号未登録'}</p>
          <p>{selected.dogCount}頭 · {formatYen(selected.totalAmount)}</p>
          <h3>愛犬</h3>
          <ul>{selected.dogs.map(dog => <li key={dog.dogId}>{dog.name} · {dog.breed || '犬種未入力'} · {dog.ageYears == null ? '年齢未入力' : dog.ageYears + '歳'} · {formatSex(dog.sex)}</li>)}</ul>
          <MembershipSummary key={`${selected.customer.customerId}:${refresh}`} customerId={selected.customer.customerId} initiallyOpen onChange={view => {
            const review = credentialReview(view)
            setRows(current => current.map(row => row.customer.customerId === selected.customer.customerId ? { ...row, credentialReview: review } : row))
            reload()
          }} />
        </>}
      </section>
    </div>
  </div>
}
