import { useEffect, useRef, useState } from 'react'
import { assignOrderCustomer, fetchCustomer, fetchOrderCustomer, fetchOrderCustomerHistory, fetchReceptionPage,
  type AssignOrderCustomerInput, type CustomerDetail, type OrderCustomerAssignment, type OrderCustomerChange, type ReceptionRecord } from './api'

/** Staff explicitly selects a reception or explicitly clears an assignment. */
export default function OrderCustomerEditor({ orderId, orderNumber, onClose, onChanged }: {
  orderId: string; orderNumber: string; onClose: () => void; onChanged: () => void
}) {
  const [current, setCurrent] = useState<OrderCustomerAssignment | null>(null)
  const [currentCustomer, setCurrentCustomer] = useState<CustomerDetail | null>(null)
  const [currentCustomerError, setCurrentCustomerError] = useState<string | null>(null)
  const [history, setHistory] = useState<OrderCustomerChange[]>([])
  const [historyMore, setHistoryMore] = useState(false)
  const [candidates, setCandidates] = useState<ReceptionRecord[]>([])
  const [candidateMore, setCandidateMore] = useState(false)
  const [candidateLoaded, setCandidateLoaded] = useState(false)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState('')
  const [pending, setPending] = useState<AssignOrderCustomerInput | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const revision = useRef(0)

  const refresh = async (signal?: AbortSignal) => {
    const [assignment, changes] = await Promise.all([fetchOrderCustomer(orderId, signal), fetchOrderCustomerHistory(orderId, undefined, signal)])
    if (signal?.aborted) return
    setCurrent(assignment); setHistory(changes.items); setHistoryMore(changes.hasMore); setPending(null); setSelected('')
  }
  useEffect(() => {
    const controller = new AbortController()
    setCurrent(null); setHistory([]); setError(null); setNotice(null); setPending(null); setSelected('')
    void refresh(controller.signal).catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '顧客情報を確認できません。') })
    return () => { revision.current++; controller.abort() }
    // orderId identifies the entire editor; callbacks and local state do not restart the read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderId])

  useEffect(() => {
    const controller = new AbortController()
    setCurrentCustomer(null); setCurrentCustomerError(null)
    if (current?.customerId) {
      void fetchCustomer(current.customerId, controller.signal).then(value => {
        if (!controller.signal.aborted) setCurrentCustomer(value)
      }).catch(() => { if (!controller.signal.aborted) setCurrentCustomerError('現在の顧客の詳細を取得できません。') })
    }
    return () => controller.abort()
  }, [current?.customerId])

  const loadCandidates = async (more = false) => {
    const request = ++revision.current; setBusy(true); setError(null)
    const last = more ? candidates.at(-1) : undefined
    try {
      const result = await fetchReceptionPage({ limit: 50, query: query.trim() || undefined, ...(last ? { beforeReceivedAt: last.receivedAt, beforeId: last.receptionId } : {}) })
      if (request !== revision.current) return
      setCandidates(existing => more ? [...existing, ...result.receptions.filter(item => !existing.some(previous => previous.receptionId === item.receptionId))] : result.receptions)
      setCandidateMore(result.hasMore); setCandidateLoaded(true)
    } catch (cause) { if (request === revision.current) setError(cause instanceof Error ? cause.message : '受付を取得できません。') }
    finally { if (request === revision.current) setBusy(false) }
  }
  const moreHistory = async () => {
    const last = history.at(-1); if (!last) return
    setBusy(true); setError(null)
    try { const result = await fetchOrderCustomerHistory(orderId, last.id); setHistory(existing => [...existing, ...result.items]); setHistoryMore(result.hasMore) }
    catch (cause) { setError(cause instanceof Error ? cause.message : '履歴を取得できません。') }
    finally { setBusy(false) }
  }
  const apply = async (input: AssignOrderCustomerInput) => {
    setPending(input); setBusy(true); setError(null); setNotice(null)
    try {
      await assignOrderCustomer(orderId, input)
      await refresh()
      setNotice('顧客の設定を更新しました。'); onChanged()
    } catch (cause) { setError(cause instanceof Error ? cause.message : '結果を確認できません。状況を再確認してください。') }
    finally { setBusy(false) }
  }
  const submit = () => {
    if (!current || !selected) return
    void apply({ confirmedReceptionId: selected === 'none' ? null : Number(selected), expectedVersion: current.version, requestKey: crypto.randomUUID().toLowerCase() })
  }
  return <section className="queue-card" aria-label={`${orderNumber} の顧客確認`}>
    <h3>{orderNumber} の顧客</h3>
    <button type="button" onClick={onClose}>閉じる</button>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}
    {!current && !error && <p role="status">確認しています…</p>}
    {current && <>
      <p>現在の顧客: {current.customerId ?? '未特定'}{currentCustomer?.customerId === current.customerId && ` · ${currentCustomer.name} · ${currentCustomer.phone ?? '電話番号なし'}`}</p>
      {currentCustomerError && <p role="status">{currentCustomerError}</p>}
      {pending ? <div><p>操作の結果を確認してください。同じ内容の再試行、または最新状況の確認ができます。</p>
        <button type="button" disabled={busy} onClick={() => void apply(pending)}>同じ操作を再試行</button>
        <button type="button" disabled={busy} onClick={() => { setBusy(true); setError(null); void refresh().catch(cause => setError(cause instanceof Error ? cause.message : '確認できません。')).finally(() => setBusy(false)) }}>状況を再確認</button>
      </div> : <>
        <label>受付の名前・電話番号・受付番号で検索<input value={query} maxLength={100} onChange={event => { revision.current++; setQuery(event.target.value); setCandidates([]); setCandidateLoaded(false); setCandidateMore(false); setSelected(''); setBusy(false) }} /></label>
        <button type="button" disabled={busy} onClick={() => void loadCandidates()}>受付を検索</button>
        <label>対象のお客さまを確認<select value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="">選択してください</option><option value="none">顧客の紐付けを解除する</option>
          {candidates.map(item => <option key={item.receptionId} value={item.receptionId}>{item.receptionNumber} · {item.businessDate} · {item.customer.name} · {item.customer.phone} · {item.dogs.map(dog => dog.name).join('、')}</option>)}
        </select></label>
        {candidateLoaded && candidates.length === 0 && <p>該当する受付がありません。</p>}
        {candidateMore && <button type="button" disabled={busy} onClick={() => void loadCandidates(true)}>さらに受付を表示</button>}
        <button type="button" disabled={busy || !selected} onClick={submit}>顧客の設定を保存</button>
      </>}
      <h4>顧客の変更履歴</h4>
      {history.length === 0 ? <p>変更履歴はありません。</p> : <ul>{history.map(item => <li key={item.id}>{item.createdAt} · {item.previousCustomerId ?? '未特定'} → {item.customerId ?? '未特定'} · {item.actorId}{!item.changed && '（変更なし）'}</li>)}</ul>}
      {historyMore && <button type="button" disabled={busy} onClick={() => void moreHistory()}>さらに履歴を表示</button>}
    </>}
  </section>
}
