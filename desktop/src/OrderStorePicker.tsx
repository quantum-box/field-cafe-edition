import { useEffect, useState } from 'react'
import { listPhysicalOrderStores, type PhysicalOrderStore } from './api'

const storageKey = (tenantId: string) => `cafe:order-store:${tenantId}`

export function rememberedOrderStore(tenantId: string | undefined): string {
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
  const [chosen, setChosen] = useState(() => rememberedOrderStore(tenantId))
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!enabled) return
    let active = true
    setChosen(rememberedOrderStore(tenantId))
    setStores([])
    setError(null)
    void listPhysicalOrderStores()
      .then((value) => {
        // 古い API などで一覧の形でなければ、店舗が無い会社として扱う。
        if (active) setStores(Array.isArray(value) ? value : [])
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

/**
 * この店舗の画面に出す注文か（スタッフアプリの shows_order と同じ決め方）。
 * 店舗を選んでいなければ全部。店舗の入っていない注文は、見落とさないようにどの店舗でも出す。
 */
export function showsOrder(order: { storeId?: string | null }, storeId: string): boolean {
  return !storeId || !order.storeId || order.storeId === storeId
}

type PickerProps = ReturnType<typeof useOrderStore> & {
  /** 見出し。注文入力は「注文する店舗」、注文状況は「表示する店舗」。 */
  label?: string
  /** 選んでいないときの項目。 */
  emptyLabel?: string
}

export default function OrderStorePicker({ stores, storeId, choose, error, label = '注文する店舗', emptyLabel = '店舗を選んでください' }: PickerProps) {
  if (error) return <p className="step-error" role="alert">{error}</p>
  if (stores.length === 0) return null
  if (stores.length === 1) return <p className="order-store">{label}: {stores[0].name}</p>
  return (
    <label className="order-store">
      {label}
      <select value={storeId} onChange={(event) => choose(event.target.value)}>
        <option value="">{emptyLabel}</option>
        {stores.map((store) => <option key={store.id} value={store.id}>{store.name}</option>)}
      </select>
    </label>
  )
}
