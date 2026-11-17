import { useEffect, useRef, useState } from 'react'
import { fetchReceptionMembership, reviewReceptionCredential, type ReceptionMembershipView } from './api'

/** Staff explicitly opens sensitive Field membership information. */
export default function MembershipSummary({ customerId, initiallyOpen = false, onChange }: { customerId: string; initiallyOpen?: boolean; onChange?: (view: ReceptionMembershipView) => void }) {
  const [editing, setEditing] = useState<{ id: string; expectedUpdatedAt: string; issuedOn: string; expiresOn: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const saveController = useRef<AbortController | null>(null)
  useEffect(() => () => saveController.current?.abort(), [])
  async function saveReview() {
    if (!editing || saving || !editing.expiresOn) return
    const controller = new AbortController()
    saveController.current = controller
    setSaving(true); setSaveError(null)
    try {
      const result = await reviewReceptionCredential(customerId, editing.id, {
        expectedUpdatedAt: editing.expectedUpdatedAt, issuedOn: editing.issuedOn || null, expiresOn: editing.expiresOn,
      }, controller.signal)
      if (!controller.signal.aborted) { setView(result); setEditing(null); onChange?.(result) }
    } catch (cause) {
      if (!controller.signal.aborted) setSaveError(cause instanceof Error ? cause.message : '証明書を保存できませんでした。')
    } finally {
      if (!controller.signal.aborted) setSaving(false)
    }
  }
  const [requested, setRequested] = useState(initiallyOpen)
  const [retryCount, setRetryCount] = useState(0)
  const [view, setView] = useState<ReceptionMembershipView | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!requested) return
    const controller = new AbortController()
    setView(null); setError(null)
    fetchReceptionMembership(customerId, controller.signal).then(result => {
      if (!controller.signal.aborted) setView(result)
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '会員情報を取得できませんでした。')
    })
    return () => controller.abort()
  }, [customerId, requested, retryCount])
  return <section aria-labelledby="membership-summary-title">
    <h3 id="membership-summary-title" className="detail-section">会員・証明書</h3>
    {!requested && <button type="button" onClick={() => setRequested(true)}>会員情報を確認</button>}
    {requested && !view && !error && <p role="status">会員情報を確認しています…</p>}
    {error && <div><p role="alert">{error}</p><button type="button" onClick={() => setRetryCount(count => count + 1)}>もう一度確認</button></div>}
    {view && <>
      <p>会員プラン: {view.activePlan?.name ?? '有効なプランはありません'}</p>
      <ul>{view.credentials.filter(credential => !credential.archived).map(credential => {
        const subject = view.subjects.find(item => item.id === credential.subjectId)
        return <li key={credential.id}><strong>{credential.label}</strong>{subject && <span> · {subject.name}</span>}
          <span> · 有効期限: {credential.expiresOn ?? '未登録'}</span>
          <span> · {credential.verifiedAt ? '確認済み' : 'スタッフ確認待ち'}</span>
          {credential.updatedAt && <button type="button" className="refresh-button" disabled={saving} onClick={() => {
            setEditing({ id: credential.id, expectedUpdatedAt: credential.updatedAt!, issuedOn: credential.issuedOn ?? '', expiresOn: credential.expiresOn ?? '' })
            setSaveError(null)
          }}>確認・修正</button>}
          {editing?.id === credential.id && <fieldset disabled={saving} className="credential-review">
            <legend>{credential.label}の確認</legend>
            <p>原本と日付を照合し、必要に応じて修正してください。</p>
            <label>接種日<input type="date" value={editing.issuedOn} onChange={event => setEditing({ ...editing, issuedOn: event.target.value })} /></label>
            <label>有効期限<input type="date" required value={editing.expiresOn} onChange={event => setEditing({ ...editing, expiresOn: event.target.value })} /></label>
            {saveError && <p role="alert">{saveError}</p>}
            <button type="button" className="primary-button" disabled={!editing.expiresOn || saving} onClick={() => void saveReview()}>{saving ? '保存しています…' : '原本を確認して保存'}</button>
            <button type="button" className="refresh-button" onClick={() => { setEditing(null); setSaveError(null); setRetryCount(count => count + 1) }}>閉じて再読み込み</button>
          </fieldset>}
        </li>
      })}</ul>
      {view.credentials.every(credential => credential.archived) && <p>証明書の登録はありません。</p>}
    </>}
  </section>
}
