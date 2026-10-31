import { useEffect, useState } from 'react'
import { fetchReceptionMembership, type ReceptionMembershipView } from './api'

/** Staff explicitly opens sensitive Field membership information. */
export default function MembershipSummary({ customerId }: { customerId: string }) {
  const [requested, setRequested] = useState(false)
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
          <span> · {credential.verifiedAt ? '確認記録あり' : '確認記録なし'}</span></li>
      })}</ul>
      {view.credentials.every(credential => credential.archived) && <p>証明書の登録はありません。</p>}
    </>}
  </section>
}
