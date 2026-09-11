import { useEffect, useState } from 'react'
import type { Order } from './api-contract'

/** Keep the last known order visible during a temporary network failure. */
export function useOrderStatus(initialOrder: Order | null, fetchOrder: () => Promise<Order | null>, enabled = true) {
  const [order, setOrder] = useState(initialOrder)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setOrder(initialOrder)
    setError(null)
    if (!enabled) return
    let cancelled = false
    let running = false
    const refresh = async () => {
      if (running || document.visibilityState === 'hidden') return
      running = true
      try {
        const next = await fetchOrder()
        if (!cancelled) {
          setOrder(next)
          setError(null)
        }
      } catch {
        if (!cancelled) setError('注文状況を更新できませんでした。自動で再試行します。')
      } finally {
        running = false
      }
    }
    const timer = window.setInterval(() => void refresh(), 15_000)
    const onVisible = () => { void refresh() }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      cancelled = true
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [initialOrder, fetchOrder, enabled])

  return { order, error }
}
