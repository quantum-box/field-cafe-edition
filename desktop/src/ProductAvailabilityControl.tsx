import { useEffect, useState } from 'react'
import { getProductAvailability, putProductAvailability } from './api'

/** A manual pause is distinct from publication and tracked inventory. */
export default function ProductAvailabilityControl({ productId, productName }: { productId: string; productName: string }) {
  const [soldOut, setSoldOut] = useState<boolean | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let live = true
    setSoldOut(null); setError(null)
    getProductAvailability(productId).then(value => {
      if (live) setSoldOut(value.soldOut)
    }).catch(() => { if (live) setError('売切れ設定を確認できませんでした。') })
    return () => { live = false }
  }, [productId, retry])

  async function toggle() {
    if (soldOut === null || busy) return
    setBusy(true); setError(null)
    try {
      const result = await putProductAvailability(productId, !soldOut)
      setSoldOut(result.soldOut)
    } catch {
      // A timeout can occur after the server commits; reload before another edit.
      setSoldOut(null)
      setError('変更結果を確認できませんでした。状態を読み直してください。')
    } finally { setBusy(false) }
  }

  return <div aria-label={`${productName}の売切れ設定`}>
    {soldOut !== null && <>
      <span>{soldOut ? '一時売切れ' : '一時売切れなし'}</span>{' '}
      <button type="button" disabled={busy} onClick={() => void toggle()}>
        {soldOut ? '売切れを解除' : '売切れにする'}
      </button>
      {soldOut && <small>解除後も在庫がない場合は注文できません。</small>}
    </>}
    {soldOut === null && !error && <span>売切れ設定を確認中…</span>}
    {error && <><span role="alert">{error}</span>{' '}
      <button type="button" onClick={() => setRetry(value => value + 1)}>状態を読み直す</button>
    </>}
  </div>
}
