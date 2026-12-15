import { useEffect, useRef, useState } from 'react'
import type { Order } from './api'
import { hasLateItems } from './queuePolling'

export function useOrderAlerts(
  tenantId: string | undefined,
  orders: Order[],
  loaded: boolean,
) {
  const [enabled, setEnabled] = useState(false)
  const [message, setMessage] = useState('')
  const audio = useRef<AudioContext | null>(null)
  const seen = useRef<Set<string> | null>(null)
  useEffect(() => {
    seen.current = null
    setEnabled(false)
    setMessage('')
  }, [tenantId])
  useEffect(() => {
    if (!loaded) return
    // 調理中の注文にも品目を足せるので、足された品目も新しい注文と同じように知らせる。
    const itemKeys = (order: Order) =>
      order.items.flatMap((item) => (item.itemId ? [`${order.orderId}/${item.itemId}`] : []))
    const ids = new Set(orders.flatMap((order) => [order.orderId, ...itemKeys(order)]))
    if (seen.current === null) {
      seen.current = ids
      return
    }
    const fresh = orders.filter(
      (order) => !seen.current!.has(order.orderId) && order.status === 'placed',
    )
    // お渡しした注文は一覧に無いので、品目が足されて戻ってきたときに初めて見ることがある。
    const added = orders.filter((order) =>
      seen.current!.has(order.orderId)
        ? itemKeys(order).some((key) => !seen.current!.has(key))
        : hasLateItems(order),
    )
    for (const id of ids) seen.current.add(id)
    if (!fresh.length && !added.length) return
    setMessage(
      fresh.length
        ? `新しい注文が${fresh.length}件入りました`
        : `${added.length}件の注文に品目が追加されました`,
    )
    if (enabled && audio.current?.state === 'running') {
      const context = audio.current
      const oscillator = context.createOscillator()
      const gain = context.createGain()
      oscillator.connect(gain)
      gain.connect(context.destination)
      oscillator.frequency.value = 880
      gain.gain.setValueAtTime(0.15, context.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, context.currentTime + 0.6)
      oscillator.start()
      oscillator.stop(context.currentTime + 0.6)
    }
  }, [orders, loaded, enabled])
  useEffect(
    () => () => {
      void audio.current?.close()
    },
    [],
  )
  const toggle = async () => {
    if (enabled) {
      setEnabled(false)
      return
    }
    try {
      audio.current ??= new AudioContext()
      await audio.current.resume()
      setEnabled(audio.current.state === 'running')
      setMessage(
        audio.current.state === 'running'
          ? '新規注文の通知音を有効にしました'
          : '通知音を有効にできませんでした',
      )
    } catch {
      setMessage('この端末では通知音を利用できません')
    }
  }
  return { enabled, message, toggle }
}
