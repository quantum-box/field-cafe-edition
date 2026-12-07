import { useEffect, useState } from 'react'
import { listPhysicalOrderStores, type PhysicalOrderStore } from './api'

const storageKey = (tenantId: string) => `cafe:order-store:${tenantId}`

function remembered(tenantId: string | undefined): string {
  if (!tenantId) return ''
  try {
    return localStorage.getItem(storageKey(tenantId)) ?? ''
  } catch {
    return ''
  }
}

/**
 * スタッフが注文を入れる店舗。会計・締めは店舗ごとに集計するので、注文に店舗が
 * 入っていないと「店舗未指定の注文」に回ってしまう。
 *
 * 店舗が1つだけならその店舗にする。複数あるときは、この端末で前に選んだ店舗を使う。
 */
export function useOrderStore(enabled: boolean, tenantId: string | undefined) {
  const [stores, setStores] = useState<PhysicalOrderStore[]>([])
  const [chosen, setChosen] = useState(() => remembered(tenantId))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) return
    let active = true
    setChosen(remembered(tenantId))
    setStores([])
    setError(null)
    void listPhysicalOrderStores()
      .then((value) => {
        if (active) setStores(value)
      })
      .catch(() => {
        if (active) setError('店舗の一覧を読み込めませんでした。この注文は店舗未指定で入ります。')
      })
    return () => {
      active = false
    }
  }, [enabled, tenantId])

  const storeId = stores.length === 1
    ? stores[0].id
    : stores.some((store) => store.id === chosen) ? chosen : ''

  const choose = (id: string) => {
    setChosen(id)
    if (!tenantId) return
    try {
      localStorage.setItem(storageKey(tenantId), id)
    } catch {
      // 覚えておけなくても、この画面で選んだ店舗で注文できる。
    }
  }

  return { stores, storeId, choose, error }
}

export default function OrderStorePicker({ stores, storeId, choose, error }: ReturnType<typeof useOrderStore>) {
  if (error) return <p className="step-error" role="alert">{error}</p>
  if (stores.length === 0) return null
  if (stores.length === 1) return <p className="order-store">注文する店舗: {stores[0].name}</p>
  return (
    <label className="order-store">
      注文する店舗
      <select value={storeId} onChange={(event) => choose(event.target.value)}>
        <option value="">店舗を選んでください</option>
        {stores.map((store) => <option key={store.id} value={store.id}>{store.name}</option>)}
      </select>
    </label>
  )
}
