import { useEffect, useMemo, useState } from 'react'
import { fetchRecommendations, type MenuEntry } from './api'

/** カートが変わってから聞くまでの待ち時間。続けて＋を押す間は聞かない。 */
export const RECOMMENDATION_DELAY_MS = 800

interface Props {
  /** 選べる商品と、そのカテゴリ名。 */
  groups: { name: string; items: MenuEntry[] }[]
  /** カートにある商品と数。 */
  cart: { item: MenuEntry; quantity: number }[]
  guestCount: number
  soldOutIds: Set<string>
  onAdd: (item: MenuEntry) => void
}

const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

/**
 * 注文入力の「おすすめ」。入力中の注文と時刻・人数から、次に頼まれそうな商品を
 * AI が 3 品まで選ぶ。AI が使えないとき・選べなかったときは何も出さない。
 */
export default function OrderRecommendations({ groups, cart, guestCount, soldOutIds, onAdd }: Props) {
  const [ids, setIds] = useState<string[]>([])

  const categoryOf = useMemo(() => {
    const map = new Map<string, string>()
    for (const group of groups) for (const item of group.items) map.set(item.id, group.name)
    return map
  }, [groups])
  const candidates = useMemo(
    () => groups.flatMap((group) => group.items).filter((item) => !soldOutIds.has(item.id) && item.orderable !== false),
    [groups, soldOutIds],
  )
  // 数量だけが変わったときは聞き直さない（料金がかかるので、品目が変わったときだけ）。
  const cartKey = cart.map((line) => line.item.id).sort().join(',')

  useEffect(() => {
    if (candidates.length === 0) return
    const controller = new AbortController()
    const timer = window.setTimeout(() => {
      fetchRecommendations({
        cart: cart.map((line) => ({ name: line.item.name, category: categoryOf.get(line.item.id), quantity: line.quantity })),
        candidates: candidates.map((item) => ({
          id: item.id,
          name: item.name,
          category: categoryOf.get(item.id),
          description: item.description ?? undefined,
          price: item.price,
        })),
        ...(guestCount > 0 ? { guestCount } : {}),
      }, controller.signal)
        .then(setIds)
        .catch(() => { if (!controller.signal.aborted) setIds([]) })
    }, RECOMMENDATION_DELAY_MS)
    return () => { window.clearTimeout(timer); controller.abort() }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cartKey と人数・候補が変わったときだけ聞く
  }, [cartKey, guestCount, candidates, categoryOf])

  const inCart = new Set(cart.map((line) => line.item.id))
  const shown = ids
    .map((id) => candidates.find((item) => item.id === id))
    .filter((item): item is MenuEntry => item !== undefined && !inCart.has(item.id) && !soldOutIds.has(item.id))
  if (shown.length === 0) return null

  return (
    <section className="order-recommendations" aria-labelledby="order-recommendations-title">
      <h2 id="order-recommendations-title">おすすめ <small>AIが注文内容と時間帯から選んでいます</small></h2>
      <ul>
        {shown.map((item) => (
          <li key={item.id}>
            <button type="button" aria-label={`おすすめの ${item.name} を1つ追加`} onClick={() => onAdd(item)}>
              <strong>{item.name}</strong>
              <em>{formatYen(item.price)}</em>
              <span aria-hidden="true">＋</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
