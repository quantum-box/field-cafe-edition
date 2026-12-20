import { useEffect, useRef, useState } from 'react'
import { markItemServed, type Order, type ServingStatus } from './api'

interface Check {
  orderId: string
  itemId: string
  partId?: string
  served: boolean
}

/** 保存待ちの印はボードにだけ反映する。完了やお渡しはサーバーの応答で決める。 */
export function useServingChecks(
  tenant: string | undefined,
  saveOrder: (orderId: string, write: () => Promise<ServingStatus>) => Promise<void>,
) {
  const [pending, setPending] = useState<Check[]>([])
  const [error, setError] = useState<string | null>(null)
  const queues = useRef(new Map<string, Promise<void>>())
  useEffect(() => {
    queues.current.clear()
    setPending([])
    setError(null)
  }, [tenant])

  function toggle(order: Order, itemId: string, served: boolean, partId?: string) {
    const { orderId } = order
    const partIdToMark = partId ?? (order.servingParts ? 'main' : undefined)
    const change = { orderId, itemId, served, partId: partIdToMark }
    setError(null)
    setPending(current => [change, ...current])

    // 別の注文は待たせず、同じ注文の連続タップだけを押した順に送る。
    const save = async () => {
      try {
        await saveOrder(orderId, () => markItemServed(orderId, itemId, served, partIdToMark))
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '提供チェックを保存できませんでした。')
      } finally {
        setPending(current => current.filter(check => check !== change))
      }
    }
    const prior = queues.current.get(orderId)
    const next = prior ? prior.then(save) : save()
    queues.current.set(orderId, next)
    void next.finally(() => {
      if (queues.current.get(orderId) === next) queues.current.delete(orderId)
    })
  }

  function partsFor(order: Order, itemId: string) {
    const parts = order.servingParts?.[itemId]
    if (!parts || !pending.length) return parts
    return parts.map(part => {
      const check = pending.find(check =>
        check.orderId === order.orderId && check.itemId === itemId && check.partId === part.id)
      return check ? { ...part, served: check.served } : part
    })
  }

  function saving(orderId: string, itemId?: string) {
    return pending.some(check => check.orderId === orderId && (!itemId || check.itemId === itemId))
  }

  return { error, toggle, partsFor, saving }
}
