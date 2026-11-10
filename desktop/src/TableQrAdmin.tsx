import { useEffect, useRef, useState, type FormEvent } from 'react'
import { QRCodeCanvas } from 'qrcode.react'
import { createTableQr, endTableVisitById, inspectTableVisitById, listPhysicalOrderStores, listTableQrs, maintainTableQr, tableQrUrl, type CreatedTableQr, type PhysicalOrderStore, type TableQr, type TableVisit } from './api'
import { useCurrentStore } from './auth/useCurrentStore'
import StoreOrderingSettingsEditor from './StoreOrderingSettingsEditor'

export default function TableQrAdmin() {
  const store = useCurrentStore()
  const generation = useRef(0)
  const qrCanvas = useRef<HTMLCanvasElement>(null)
  const [entries, setEntries] = useState<TableQr[]>([])
  const [physicalStores, setPhysicalStores] = useState<PhysicalOrderStore[]>([])
  const [physicalStoreId, setPhysicalStoreId] = useState('')
  const [name, setName] = useState('')
  const [number, setNumber] = useState('')
  const [created, setCreated] = useState<CreatedTableQr | null>(null)
  const [visit, setVisit] = useState<{ entry: TableQr; value: TableVisit } | null>(null)
  const [maintenance, setMaintenance] = useState<{ entry: TableQr; action: 'stop' | 'reissue' | 'recover' } | null>(null)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  useEffect(() => {
    const current = ++generation.current
    setEntries([]); setPhysicalStores([]); setPhysicalStoreId(''); setCreated(null); setVisit(null); setMaintenance(null); setConfirm(false); setError(null); setMessage(null); setBusy(false)
    listPhysicalOrderStores().then(items => { if (current === generation.current) setPhysicalStores(items) })
      .catch(cause => { if (current === generation.current) setError(cause instanceof Error ? cause.message : '店舗を取得できませんでした。') })
    listTableQrs().then(items => { if (current === generation.current) setEntries(items) })
      .catch(cause => { if (current === generation.current) setError(cause instanceof Error ? cause.message : '卓を取得できませんでした。') })
    return () => { generation.current++ }
  }, [store?.id])
  const create = async (event: FormEvent) => {
    event.preventDefault()
    if (!physicalStores.some(item => item.id === physicalStoreId) || !name.trim() || !number.trim()) { setError('店舗・卓名・卓番号を選択してください。'); return }
    const current = generation.current
    setBusy(true); setError(null); setMessage(null); setCreated(null)
    try {
      const entry = await createTableQr({ storeId: physicalStoreId, tableName: name.trim(), tableNumber: number.trim() })
      tableQrUrl(entry.publicToken)
      if (current !== generation.current) return
      const { publicToken: _token, ...safeEntry } = entry
      setCreated(entry); setEntries(items => [safeEntry, ...items]); setName(''); setNumber('')
    } catch (cause) { if (current === generation.current) setError(`発行結果を確認できませんでした。再操作の前に一覧を確認してください。${cause instanceof Error ? ` ${cause.message}` : ''}`) }
    finally { if (current === generation.current) setBusy(false) }
  }
  const saveQrImage = () => {
    if (!created || !qrCanvas.current) return
    const filename = `卓上QR-${created.tableNumber ?? created.tableName ?? 'テーブル'}.png`
      .replace(/[\\/:*?"<>|]/g, '-')
    qrCanvas.current.toBlob(blob => {
      if (!blob) { setError('QR画像を保存できませんでした。もう一度お試しください。'); return }
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    }, 'image/png')
  }
  const inspect = async (entry: TableQr) => {
    const current = generation.current
    setBusy(true); setError(null); setMessage(null); setVisit(null); setConfirm(false)
    try { const value = await inspectTableVisitById(entry.id); if (current === generation.current) setVisit({ entry, value }) }
    catch (cause) { if (current === generation.current) setError(cause instanceof Error ? cause.message : '卓の状態を確認できませんでした。') }
    finally { if (current === generation.current) setBusy(false) }
  }
  const end = async () => {
    if (!visit?.value.visitId) return
    const current = generation.current
    setBusy(true); setError(null)
    try {
      await endTableVisitById(visit.entry.id, visit.value.visitId)
      if (current !== generation.current) return
      setVisit(null); setConfirm(false); setMessage('卓の利用を終了しました。次のお客さまは空のカートから始められます。')
    } catch (cause) { if (current === generation.current) { setVisit(null); setConfirm(false); setError(cause instanceof Error ? cause.message : '利用を終了できませんでした。') } }
    finally { if (current === generation.current) setBusy(false) }
  }
  const maintain = async () => {
    if (!maintenance) return
    const current = generation.current
    const { entry, action } = maintenance
    setBusy(true); setError(null); setMessage(null); setCreated(null); setVisit(null)
    try {
      const result = await maintainTableQr(entry.id, action)
      if (current !== generation.current) return
      if (action !== 'stop') {
        if (!result.publicToken) throw new Error('再発行された QR を確認できません。')
        tableQrUrl(result.publicToken)
        setCreated({ ...entry, publicToken: result.publicToken })
      } else setEntries(items => items.map(item => item.id === entry.id ? { ...item, enabled: false } : item))
      setMaintenance(null)
      setMessage(result.warning ?? (action === 'stop' ? 'QR を停止しました。' : '新しい QR を発行しました。古い QR は使えません。'))
    } catch (cause) { if (current === generation.current) { setMaintenance(null); setError(cause instanceof Error ? cause.message : '操作結果を確認できませんでした。') } }
    finally { if (current === generation.current) setBusy(false) }
  }
  return <section className="table-qr-admin">
    <h1>卓上 QR 管理</h1><p>卓ごとの QR を発行し、会計・退店後に利用を終了します。注文受付の停止・再開は店舗を選ぶと設定できます。</p>
    <form onSubmit={event => void create(event)} className="table-qr-form">
      <label>店舗<select value={physicalStoreId} onChange={event => setPhysicalStoreId(event.target.value)} required>
        <option value="">店舗を選択してください</option>
        {physicalStores.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      {physicalStores.length === 0 && <p>利用可能な店舗を取得できません。Field の店舗設定をご確認ください。</p>}
      <label>卓名<input value={name} onChange={event => setName(event.target.value)} required /></label>
      <label>卓番号<input value={number} onChange={event => setNumber(event.target.value)} required /></label>
      <button type="submit" disabled={busy}>QRを発行</button>
    </form>
    {physicalStoreId && <StoreOrderingSettingsEditor key={physicalStoreId} storeId={physicalStoreId} />}
    {error && <p role="alert" className="step-error">{error}</p>}{message && <p role="status">{message}</p>}
    {created && <section className="qr-export" aria-label="発行した卓上QR">
      <div className="qr-export-actions">
        <p>QRを保存して卓に掲示してください。このQRからの注文には卓番号が自動で設定されます。</p>
        <div>
          <button type="button" onClick={saveQrImage}>QR画像を保存</button>
          <button type="button" onClick={() => window.print()}>印刷・PDF保存</button>
          <a href={tableQrUrl(created.publicToken)} target="_blank" rel="noopener noreferrer">注文画面を開く ↗</a>
        </div>
        <small>このQRは発行時だけ表示されます。画面を閉じる前に保存してください。</small>
      </div>
      <div className="qr-print-sheet">
        <p className="qr-store-name">{created.storeName}</p>
        <h2>{created.tableName}</h2>
        <p className="qr-table-number">テーブル {created.tableNumber}</p>
        <QRCodeCanvas ref={qrCanvas} value={tableQrUrl(created.publicToken)} size={1024} style={{ width: '100%', maxWidth: 256, height: 'auto' }} marginSize={4} level="M" role="img" aria-label={`${created.tableName}の注文用QRコード`} />
        <p className="qr-order-prompt">スマートフォンで読み取ってご注文ください</p>
        <p className="qr-table-help">テーブル番号は自動で設定されます</p>
      </div>
    </section>}
    <h2>卓の一覧</h2><ul>{entries.map(entry => <li key={entry.id}>
      <strong>{entry.storeName} · {entry.tableName ?? entry.tableNumber ?? '卓'}</strong> {entry.enabled ? '有効' : '停止中'}
      {!entry.storeId && <p role="status">この QR は物理店舗に紐付いていません。利用を終了して停止し、店舗を選んで新しい QR を発行してください。</p>}
      {entry.storeId && !entry.requireStoreOrderingSettings && <p role="status">この QR は店舗の受付停止・営業時間に連動しません。利用を終了して停止し、新しい QR を発行してください。</p>}
      <button type="button" disabled={busy || !entry.enabled} onClick={() => void inspect(entry)}>利用状況を確認</button>
      <button type="button" disabled={busy || !entry.enabled} onClick={() => setMaintenance({ entry, action: 'reissue' })}>QRを再発行</button>
      <button type="button" disabled={busy || !entry.enabled} onClick={() => setMaintenance({ entry, action: 'stop' })}>QRを停止</button>
      <button type="button" disabled={busy || !entry.enabled} onClick={() => setMaintenance({ entry, action: 'recover' })}>QRの復旧</button>
    </li>)}</ul>
    {maintenance && <div><p>{maintenance.entry.tableName}の QR を{maintenance.action === 'stop' ? '停止' : maintenance.action === 'recover' ? '復旧して再発行' : '再発行'}します。現在の QR と共有カートは使えなくなります。注文結果が未確認の場合は操作できません。</p>
      <button type="button" disabled={busy} onClick={() => void maintain()}>確認して{maintenance.action === 'stop' ? '停止' : maintenance.action === 'recover' ? '復旧して再発行' : '再発行'}</button>
      <button type="button" disabled={busy} onClick={() => setMaintenance(null)}>戻る</button></div>}
    {visit && <div className="table-visit-result"><strong>{visit.value.storeName} · {visit.value.tableName}</strong>
      <p>{visit.value.active ? `${visit.value.members}人が参加しています。` : '現在利用中のグループはありません。'}</p>
      {visit.value.pending && <p role="alert">送信結果が未確認の注文があります。注文結果を確認してから終了してください。</p>}
      {visit.value.active && !visit.value.pending && (confirm ? <div><p>会計と退店は済みましたか？ 全員の共有カートを終了します。</p>
        <button type="button" disabled={busy} onClick={() => void end()}>この卓の利用を終了</button>
        <button type="button" disabled={busy} onClick={() => setConfirm(false)}>戻る</button></div>
        : <button type="button" disabled={busy} onClick={() => setConfirm(true)}>利用終了へ進む</button>)}
    </div>}
  </section>
}
