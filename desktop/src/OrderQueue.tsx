import { useCallback, useEffect, useState } from 'react'
import { advanceOrder, fetchOrders, type Order, type OrderTransition } from './api'

const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

/** How Field spells the pickup lifecycle, and what a cafe calls each step. */
const STATUS_LABELS: Record<string, string> = {
  placed: '受付済み',
  confirmed: '確認済み',
  preparing: '準備中',
  ready: 'お渡しできます',
  picked_up: 'お渡し済み',
  cancelled: '取消',
}

/**
 * The one action that moves an order forward from where it is now. Field
 * refuses transitions it does not allow, so the queue offers only the next
 * step rather than the whole lifecycle.
 */
const NEXT_STEP: Record<string, { transition: OrderTransition; label: string }> = {
  placed: { transition: 'confirm', label: '注文を確認' },
  confirmed: { transition: 'prepare', label: '準備をはじめる' },
  preparing: { transition: 'ready', label: 'できあがり' },
  ready: { transition: 'pickup', label: 'お渡し完了' },
}

/**
 * The counter's view of what is still owed.
 *
 * Field has no push channel for consumer orders, so this polls. The interval is
 * long enough not to hammer the API and short enough that a phone order shows
 * up before the guest reaches the counter.
 */
const POLL_INTERVAL_MS = 15_000

export default function OrderQueue() {
  const [orders, setOrders] = useState<Order[]>([])
  const [scope, setScope] = useState<'open' | 'all'>('open')
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setOrders(await fetchOrders(scope, signal))
        setError(null)
      } catch (caught) {
        if (signal?.aborted) return
        setError(caught instanceof Error ? caught.message : '注文を取得できませんでした')
      } finally {
        if (!signal?.aborted) setLoaded(true)
      }
    },
    [scope],
  )

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    const timer = setInterval(() => void load(controller.signal), POLL_INTERVAL_MS)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [load])

  const advance = async (order: Order, transition: OrderTransition) => {
    setBusyId(order.orderId)
    setError(null)
    try {
      const updated = await advanceOrder(order.orderId, transition)
      setOrders((current) =>
        current
          .map((entry) => (entry.orderId === updated.orderId ? updated : entry))
          .filter((entry) => scope === 'all' || !isClosed(entry.status)),
      )
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '注文を更新できませんでした')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <div className="order-queue">
      <section className="page-intro">
        <div>
          <p className="section-code">Order queue</p>
          <h1>注文状況</h1>
        </div>
        <p>お客さまの注文とスタッフ入力の注文が同じ列に並びます。</p>
      </section>

      <div className="queue-toolbar">
        <div className="queue-scope" role="group" aria-label="表示する注文">
          <button
            type="button"
            className={scope === 'open' ? 'is-selected' : ''}
            onClick={() => setScope('open')}
          >
            対応中
          </button>
          <button
            type="button"
            className={scope === 'all' ? 'is-selected' : ''}
            onClick={() => setScope('all')}
          >
            すべて
          </button>
        </div>
        <button type="button" className="retry-api" onClick={() => void load()}>
          最新にする
        </button>
      </div>

      {error && (
        <p className="step-error" role="alert">
          {error}
        </p>
      )}

      {loaded && orders.length === 0 && <p className="menu-empty">対応中の注文はありません。</p>}

      <ul className="queue-list">
        {orders.map((order) => {
          const next = NEXT_STEP[order.status]
          return (
            <li key={order.orderId} className={`queue-card status-${order.status}`}>
              <header>
                <strong>{orderNumber(order.orderId)}</strong>
                <span className={`queue-status status-${order.status}`}>
                  {STATUS_LABELS[order.status] ?? order.status}
                </span>
              </header>
              <p className="queue-meta">
                <span>{order.channel === 'staff' ? 'スタッフ入力' : 'モバイルオーダー'}</span>
                {order.tableNumber && <span>テーブル {order.tableNumber}</span>}
                {order.customerName && <span>{order.customerName} 様</span>}
                <span>{formatYen(order.totalAmount)}</span>
              </p>
              <ul className="queue-items">
                {order.items.map((item) => (
                  <li key={item.productId}>
                    <span>{item.name}</span>
                    <span>× {item.quantity}</span>
                  </li>
                ))}
              </ul>
              <footer>
                {next ? (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={busyId === order.orderId}
                    onClick={() => void advance(order, next.transition)}
                  >
                    {next.label}
                  </button>
                ) : (
                  <span className="queue-closed">対応済み</span>
                )}
                {!isClosed(order.status) && (
                  <button
                    type="button"
                    className="back-button"
                    disabled={busyId === order.orderId}
                    onClick={() => void advance(order, 'cancel')}
                  >
                    取り消す
                  </button>
                )}
              </footer>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function isClosed(status: string): boolean {
  return status === 'picked_up' || status === 'delivered' || status === 'cancelled'
}

function orderNumber(orderId: string): string {
  return orderId.replace(/^co_/, '').slice(-6).toUpperCase()
}
