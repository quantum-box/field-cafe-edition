import { watchBoard } from './boardEvents'
import { useCallback, useEffect, useRef, useState } from 'react'
import { advanceBoardStage, advanceOrder, markItemServed, fetchMenu, fetchMenuItems, fetchOrderBoard, fetchOrderChanges, fetchOrders, type Order, type OrderTransition } from './api'
import { DEFAULT_BOARD_STAGES, boardStep, groupOrderItems, type BoardStage, type ItemGroup } from './boardStages'
import { categoryNamesByProduct, groupByCategory, type MenuGroup } from './menuGroups'
import { hasLateItems, isClosed, mergeOrderChanges, nextCursor, type QueueScope } from './queuePolling'
import TableVisitControl from './TableVisitControl'
import CounterOrderEditor from './CounterOrderEditor'
import { printOrder } from './orderPrinting'
import { useOrderAlerts } from './useOrderAlerts'
import OrderCustomerEditor from './OrderCustomerEditor'
import { useCurrentStore } from './auth/useCurrentStore'
import OrderStorePicker, { showsOrder, useOrderStore } from './OrderStorePicker'
import { callNumber } from '../../shared/order-number'

const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

/** 注文ボードの段階にあたらない状態の呼び方。段階は店ごとに決める（`boardStages.ts`）。 */
const STATUS_LABELS: Record<string, string> = {
  pending: '支払い待ち',
  picked_up: 'お渡し済み',
  cancelled: '取消',
}

// Recover missed hints and writes from older clients.
const POLL_INTERVAL_MS = 5_000

export default function OrderQueue({ kitchen = false }: { kitchen?: boolean }) {
  const [orders, setOrders] = useState<Order[]>([])
  const [servingItem, setServingItem] = useState<string | null>(null)
  const [scope, setScope] = useState<QueueScope>('open')
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [live, setLive] = useState(false)
  const [loaded, setLoaded] = useState(false)
  // The latest change seen, as Field stamped it. Null until the full read.
  const cardVersion = useRef(0)
  const cursor = useRef<string | null>(null)
  const [counterOrder, setCounterOrder] = useState<Order | null>(null)
  const [customerOrder, setCustomerOrder] = useState<Order | null>(null)
  const store = useCurrentStore()
  // 注文入力と同じ店舗を見る。選んだ店舗の注文と、店舗の入っていない注文だけ出す。
  const orderStore = useOrderStore(true, store?.id)
  const storeOrders = orders.filter(order => showsOrder(order, orderStore.storeId))
  const alerts = useOrderAlerts(store?.id, storeOrders, loaded)
  const [category, setCategory] = useState('')
  // 注文入力と同じまとめ方で担当カテゴリを並べる。Field の商品にカテゴリが
  // 無いときは、メニュー管理で付けたカテゴリ名でまとめる。
  const [categories, setCategories] = useState<MenuGroup[]>([])
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [])
  // 品目のまとめ（例: ドリンク・フード）。空なら品目を分けずに出す。
  const [itemGroups, setItemGroups] = useState<ItemGroup[]>([])
  const wantsCategories = kitchen || itemGroups.length > 0
  useEffect(() => {
    const controller = new AbortController()
    if (wantsCategories) {
      void Promise.all([
        fetchMenu(controller.signal),
        fetchMenuItems(controller.signal).catch(() => []),
      ]).then(([menu, admin]) => {
        if (!controller.signal.aborted) setCategories(groupByCategory(menu, categoryNamesByProduct(admin)))
      }).catch(() => {})
    }
    return () => controller.abort()
  }, [wantsCategories, store?.id])
  const categoryByProduct: Record<string, string> = {}
  for (const group of categories) for (const item of group.items) categoryByProduct[item.id] = group.name
  const selectedCategory = categories.find(group => group.id === category)
  const productIds = selectedCategory ? new Set(selectedCategory.items.map(item => item.id)) : null
  const displayed = storeOrders.filter(order => !kitchen || ['placed', 'confirmed', 'preparing', 'ready'].includes(order.status) || hasLateItems(order)).filter(order => !productIds || order.items.some(item => productIds.has(item.productId)))

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const version = cardVersion.current
        const next = await fetchOrders(scope, signal)
        // The socket queued a newer read. Never erase its card with an older list.
        if (signal?.aborted || version !== cardVersion.current) return
        cursor.current = nextCursor(next)
        setOrders(next)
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

  const loadChanges = useCallback(
    async (signal?: AbortSignal) => {
      const since = cursor.current
      if (!since) return loadAll(signal)
      try {
        const changes = await fetchOrderChanges(since, signal)
        if (signal?.aborted) return
        cursor.current = nextCursor(changes, since)
        setOrders((current) => mergeOrderChanges(current, changes, scope))
        setError(null)
      } catch (caught) {
        if (signal?.aborted) return
        setError(caught instanceof Error ? caught.message : '注文を取得できませんでした')
      }
    },
    [loadAll, scope],
  )

  // 店の段階。読めないうちは、これまでの段階で出す。
  const [stages, setStages] = useState<BoardStage[]>(DEFAULT_BOARD_STAGES)
  const loadStages = useCallback((signal?: AbortSignal) => {
    fetchOrderBoard(signal).then(settings => {
      if (signal?.aborted) return
      setStages(settings.stages)
      setItemGroups(settings.groups)
    }).catch(() => {})
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    cursor.current = null
    setLive(false)
    setLoaded(false)
    setOrders([])
    setStages(DEFAULT_BOARD_STAGES)
    setItemGroups([])
    // One read at a time. If more hints arrive, do one trailing read after this response.
    let reading = false
    let pending = false
    let full = false
    const refresh = async (reset: boolean) => {
      full ||= reset
      pending = true
      if (reading) return
      reading = true
      while (pending && !signal.aborted) {
        const all = full
        pending = full = false
        const orders = all ? loadAll(signal) : loadChanges(signal)
        if (all) loadStages(signal)
        await orders
      }
      reading = false
    }
    void refresh(true)
    const timer = setInterval(() => void refresh(false), POLL_INTERVAL_MS)
    if (store) watchBoard(store.id, signal, refresh, setLive, order => {
      // Only authoritative reads advance the cursor. A card can arrive out of order.
      cardVersion.current++
      setOrders(current => current.some(item => item.orderId === order.orderId)
        ? current : mergeOrderChanges(current, [order], scope))
    })
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [loadAll, loadChanges, loadStages, store?.id, scope])

  const advance = async (order: Order, transition: OrderTransition | { fromStageId: string }) => {
    setBusyId(order.orderId)
    setError(null)
    try {
      const updated = typeof transition === 'string'
        ? await advanceOrder(order.orderId, transition)
        : await advanceBoardStage(order.orderId, transition.fromStageId)
      setOrders((current) => mergeOrderChanges(current, [updated], scope))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '注文を更新できませんでした')
      // 段階の設定が変わった・ほかの端末が進めたなどで断られた。読み直す。
      if (typeof transition !== 'string') {
        loadStages()
        void loadAll()
      }
    } finally {
      setBusyId(null)
    }
  }

  const toggleServed = async (order: Order, itemId: string, served: boolean) => {
    setServingItem(itemId)
    setError(null)
    try {
      const result = await markItemServed(order.orderId, itemId, served)
      setOrders((current) => current.map((o) => (o.orderId === order.orderId ? { ...o, servedItemIds: result.servedItemIds } : o)))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '「出した」を記録できませんでした')
    } finally {
      setServingItem(null)
    }
  }

  return (
    <div className={`order-queue ${kitchen ? 'kitchen-queue' : ''}`}>
      <section className="page-intro">
        <div>
          <p className="section-code">Order queue</p>
          <h1>{kitchen ? '厨房モニター' : '注文状況'}</h1>
        </div>
        <p>{live ? 'リアルタイム更新中' : '5 秒ごとに自動更新'}</p>
      </section>

      <OrderStorePicker {...orderStore} label="表示する店舗" emptyLabel="すべての店舗" />
      {!kitchen && <TableVisitControl />}
      <p role="status" aria-live="polite">{alerts.message}</p>
      {kitchen && <label>担当カテゴリ<select value={category} onChange={event => setCategory(event.target.value)}><option value="">すべて</option>{categories.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}</select></label>}
      {kitchen && <p>操作は注文全体に反映されます。担当分だけが完成した場合は、他の担当の完成を確認してから「できあがり」を押してください。</p>}
      <div className="queue-toolbar">
      <button type="button" aria-pressed={alerts.enabled} onClick={() => void alerts.toggle()}>{alerts.enabled ? '通知音をオフ' : '通知音をオン'}</button>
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
        <button type="button" className="retry-api" onClick={() => void loadAll()}>
          最新にする
        </button>
      </div>

      {error && (
        <p className="step-error" role="alert">
          {error}
        </p>
      )}

      {loaded && displayed.length === 0 && <p className="menu-empty">対応中の注文はありません。</p>}

      <ul className="queue-list">
        {displayed.map((order) => {
          const step = boardStep(stages, order)
          const next = step?.next ?? null
          return (
            <li key={order.orderId} className={`queue-card status-${order.status}`}>
              <header>
                {callNumber(order.orderNumber)
                  ? <span className="queue-number"><strong aria-label={`お呼び出し番号 ${callNumber(order.orderNumber)}`}>{callNumber(order.orderNumber)}</strong><small>{order.orderNumber}</small></span>
                  : <strong>{order.orderNumber || '注文番号を取得できません'}</strong>}
                <span className={`queue-status status-${order.status}`}>
                  {step?.current.label ?? STATUS_LABELS[order.status] ?? order.status}
                </span>
              </header>
              <p className="queue-meta">
                <span>{channelLabel(order.channel)}</span>
                {order.fulfillmentMethod === 'dine_in' && <span>店内</span>}
                {order.fulfillmentMethod === 'pickup' && <span>持ち帰り</span>}
                {order.tableNumber && <span>テーブル {order.tableNumber}</span>}
                {order.customerName && <span>注文時のお名前: {order.customerName} 様</span>}
                {order.customerId && <span>紐付け顧客: {order.customerId}</span>}
                <span>{formatYen(order.totalAmount)}</span><span>{Math.max(0, Math.floor((now - Date.parse(order.placedAt)) / 60_000))}分経過</span>
                <span>会計: {paymentLabel(order.paymentStatus)}</span>
              </p>
              {!kitchen && <button type="button" onClick={() => setCustomerOrder(order)}>顧客を確認・変更</button>}
              <button type="button" onClick={() => printOrder(order, 'kitchen', store?.name ?? '')}>厨房伝票を印刷</button>
              {!kitchen && <button type="button" onClick={() => printOrder(order, 'receipt', store?.name ?? '')}>会計明細を印刷</button>}
              {customerOrder?.orderId === order.orderId && <OrderCustomerEditor key={`${store?.id ?? ''}:${order.orderId}`} orderId={order.orderId} orderNumber={order.orderNumber || order.orderId} onClose={() => setCustomerOrder(null)} onChanged={() => void loadAll()} />}
              {!kitchen && <button onClick={() => setCounterOrder(order)}>会計・数量変更</button>}
              {counterOrder?.orderId === order.orderId && <CounterOrderEditor key={order.orderId} id={order.orderId} onClose={() => setCounterOrder(null)} onChanged={() => void loadAll()} />}
              {groupOrderItems(order.items.filter(item => !productIds || productIds.has(item.productId)), itemGroups, categoryByProduct).map(section => (
              <div key={section.label ?? ''} className="queue-item-group">
              {section.label && <h3 className="queue-item-group-label">{section.label}</h3>}
              <ul className="queue-items">
                {section.items.map((item, index) => {
                  const choices = [item.variantName, ...(item.options ?? [])].filter(Boolean).join(' / ')
                  const served = !!item.itemId && (order.servedItemIds ?? []).includes(item.itemId)
                  return (
                    <li key={`${item.productId}-${index}`} className={served ? 'is-served' : undefined}>
                      <span>
                        {item.name}
                        {choices && <small className="queue-line-choices">{choices}</small>}
                        {item.note && <small className="queue-line-note">備考: {item.note}</small>}
                      </span>
                      <span>× {item.quantity} · {formatYen(item.amount)}</span>
                      {item.itemId && !isClosed(order) && !(order.status === 'picked_up' && served) && (
                        <button
                          type="button"
                          className="queue-serve"
                          aria-pressed={served}
                          aria-label={`${item.name}を${served ? '出していないに戻す' : '出した'}`}
                          disabled={servingItem === item.itemId}
                          onClick={() => item.itemId && void toggleServed(order, item.itemId, !served)}
                        >
                          {served ? '✓ 出した' : '出した'}
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
              </div>
              ))}
              <footer>
                {next ? (
                  <button
                    type="button"
                    className="primary-button"
                    disabled={busyId === order.orderId}
                    onClick={() => step && void advance(order, { fromStageId: step.current.id })}
                  >
                    「{next.label}」にする
                  </button>
                ) : (
                  <span className="queue-closed">{isClosed(order) ? '対応済み' : order.status === 'picked_up' ? 'お渡しのあとに追加あり' : '支払いの確認待ち'}</span>
                )}
                {!isClosed(order) && order.status !== 'picked_up' && (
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

/** Where the order came in, as Field recorded it (`order_entry_mode`). */
function channelLabel(channel: Order['channel']): string {
  switch (channel) {
    case 'staff':
      return 'スタッフ入力'
    case 'kiosk':
      return '店頭端末'
    default:
      return 'モバイルオーダー'
  }
}

function paymentLabel(status: string): string {
  switch (status) {
    case 'paid': return '支払済み'
    case 'unpaid': return '未確認'
    case 'refunded': return '返金済み'
    case 'partially_refunded': return '一部返金'
    default: return '状態を確認してください'
  }
}
