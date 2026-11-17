import { useState } from 'react'
import { createGuestSession } from '../server/public-order.functions'

/** A fixed table QR can be reused, but a previous visit must not silently rejoin. */
export function VisitEnded({ publicToken }: { publicToken: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const startAgain = async () => {
    setBusy(true)
    setError(null)
    try {
      await createGuestSession({ data: { publicToken } })
      window.location.reload()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '注文を開始できませんでした。')
      setBusy(false)
    }
  }
  return <main className="public-page" aria-labelledby="visit-ended-title">
    <p className="eyebrow">Field Cafe</p>
    <h1 id="visit-ended-title">この卓の利用が終了しました</h1>
    <p>ご利用ありがとうございました。新しい利用で注文する場合は、下のボタンから始めてください。</p>
    {error && <p role="alert">{error}</p>}
    <button type="button" className="button button-primary" disabled={busy} onClick={() => void startAgain()}>
      {busy ? '準備しています…' : '新しく注文を始める'}
    </button>
  </main>
}
