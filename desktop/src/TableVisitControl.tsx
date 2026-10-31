import { useEffect, useRef, useState } from 'react'
import { endTableVisitById, inspectTableVisitById, listTableQrs, type TableQr, type TableVisit } from './api'
import { useCurrentStore } from './auth/useCurrentStore'

/** The counter ends a visit; completing one order does not clear the whole table. */
export default function TableVisitControl() {
  const store = useCurrentStore()
  const sequence = useRef(0)
  const listSequence = useRef(0)
  const [entries, setEntries] = useState<TableQr[]>([])
  const [entryId, setEntryId] = useState('')
  const [inspected, setInspected] = useState<{ entryId: string; visit: TableVisit } | null>(null)
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const loadEntries = async () => {
    const current = ++listSequence.current
    setLoading(true); setError(null); setEntries([])
    try {
      const result = await listTableQrs()
      if (current === listSequence.current) setEntries(result.filter(entry => entry.mode === 'qr' && entry.enabled))
    } catch (cause) {
      if (current === listSequence.current) setError(cause instanceof Error ? cause.message : '卓の一覧を取得できませんでした。')
    } finally { if (current === listSequence.current) setLoading(false) }
  }
  useEffect(() => {
    sequence.current++; listSequence.current++
    setEntries([]); setEntryId(''); setInspected(null); setConfirm(false); setError(null); setMessage(null); setBusy(false)
    if (store?.id) void loadEntries()
    return () => { sequence.current++; listSequence.current++ }
  }, [store?.id])

  const inspect = async () => {
    if (!entries.some(entry => entry.id === entryId)) return
    const current = ++sequence.current
    const target = entryId
    setBusy(true); setError(null); setMessage(null); setConfirm(false); setInspected(null)
    try {
      const visit = await inspectTableVisitById(target)
      if (current === sequence.current) setInspected({ entryId: target, visit })
    } catch (cause) {
      if (current === sequence.current) setError(cause instanceof Error ? cause.message : '卓の状態を確認できませんでした。')
    } finally { if (current === sequence.current) setBusy(false) }
  }
  const end = async () => {
    if (!inspected?.visit.visitId) return
    const current = ++sequence.current
    setBusy(true); setError(null)
    try {
      await endTableVisitById(inspected.entryId, inspected.visit.visitId)
      if (current !== sequence.current) return
      setInspected({ ...inspected, visit: { ...inspected.visit, active: false, visitId: null } })
      setConfirm(false)
      setMessage('この卓の利用を終了しました。次のお客さまは同じ卓上QRから新しく開始できます。')
    } catch (cause) {
      if (current === sequence.current) {
        setError(cause instanceof Error ? cause.message : '卓の利用を終了できませんでした。')
        setConfirm(false); setInspected(null)
      }
    } finally { if (current === sequence.current) setBusy(false) }
  }

  return (
    <details className="table-visit-control">
      <summary>会計・退店後に卓の利用を終了する</summary>
      <p>店舗と卓を選んで利用状況を確認します。終了すると同席者全員の共有カートと接続が閉じます。</p>
      <form onSubmit={event => { event.preventDefault(); void inspect() }} className="table-visit-form">
        <label htmlFor="table-entry">店舗・卓</label>
        <div>
          <select id="table-entry" value={entryId} required disabled={busy || loading}
            onChange={event => { sequence.current++; setEntryId(event.target.value); setInspected(null); setConfirm(false); setError(null); setMessage(null) }}>
            <option value="">{loading ? '卓を読み込み中…' : '卓を選択してください'}</option>
            {entries.map(entry => <option key={entry.id} value={entry.id}>{entry.storeName} · {entry.tableName || entry.tableNumber || '卓'}</option>)}
          </select>
          <button type="submit" disabled={busy || loading || !entryId}>{busy ? '確認中…' : '卓を確認'}</button>
        </div>
      </form>
      {!loading && entries.length === 0 && <p>利用できる卓上 QR がありません。</p>}
      <button type="button" disabled={busy || loading} onClick={() => { setEntryId(''); setInspected(null); setConfirm(false); void loadEntries() }}>卓の一覧を更新</button>
      {error && <p role="alert" className="step-error">{error}</p>}
      {message && <p role="status">{message}</p>}
      {inspected && <div className="table-visit-result">
        <strong>{inspected.visit.storeName} · {inspected.visit.tableName}</strong>
        <p>{inspected.visit.active ? `${inspected.visit.members}人が参加しています。` : '現在利用中のグループはありません。'}</p>
        {inspected.visit.pending && <p role="alert">送信結果が未確認の注文があります。注文結果を確認してから終了してください。</p>}
        {inspected.visit.active && !inspected.visit.pending && (confirm ? <div>
          <p>会計と退店は済みましたか？ この卓の全員の共有カートを終了します。</p>
          <div className="table-visit-actions">
            <button type="button" disabled={busy} onClick={() => void end()}>この卓の利用を終了</button>
            <button type="button" disabled={busy} onClick={() => setConfirm(false)}>戻る</button>
          </div>
        </div> : <button type="button" disabled={busy} onClick={() => setConfirm(true)}>利用終了へ進む</button>)}
      </div>}
    </details>
  )
}
