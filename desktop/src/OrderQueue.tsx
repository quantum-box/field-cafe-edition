import { useEffect, useState } from 'react'
import { fetchMenu, fetchMenuItems, type Order } from './api'
import { boardStep, groupOrderItems } from './boardStages'
import { categoryNamesByProduct, groupByCategory, type MenuGroup } from './menuGroups'
import { hasLateItems, isClosed, remainingForHandover, type QueueScope } from './queuePolling'
import TableVisitControl from './TableVisitControl'
import CounterOrderEditor from './CounterOrderEditor'
import { printOrder } from './orderPrinting'
import { useOrderAlerts } from './useOrderAlerts'
import ServingChecklist from './ServingChecklist'
import { useOrderBoard } from './useOrderBoard'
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

export default function OrderQueue({ kitchen = false }: { kitchen?: boolean }) {
  const [scope, setScope] = useState<QueueScope>('open')
  const store = useCurrentStore()
  const { orders, stages, itemGroups, loaded, live, error, loadAll, checks, busyId, advance } = useOrderBoard(store?.id, scope)
  const [counterOrder, setCounterOrder] = useState<Order | null>(null)
  const [customerOrder, setCustomerOrder] = useState<Order | null>(null)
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

      {(checks.error || error) && (
        <p className="step-error" role="alert">
          {checks.error || error}
        </p>
      )}

      {loaded && displayed.length === 0 && <p className="menu-empty">対応中の注文はありません。</p>}

      <ul className="queue-list">
        {displayed.map((order) => {
          const step = boardStep(stages, order)
          const next = step?.next ?? null
          const remaining = remainingForHandover(order)
          const waiting = next?.status === 'picked_up' && (remaining > 0 || order.servingUnavailable)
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
              {order.servingUnavailable && <p className="queue-meta" role="status">提供状況を読み直しています。チェックは読み込み後にできます。</p>}
              {groupOrderItems(order.items.filter(item => !productIds || productIds.has(item.productId)), itemGroups, categoryByProduct).map(section => (
              <div key={section.label ?? ''} className="queue-item-group">
              {section.label && <h3 className="queue-item-group-label">{section.label}</h3>}
              <ul className="queue-items">
                {section.items.map((item, index) => {
                  const choices = [item.variantName, ...(item.options ?? [])].filter(Boolean).join(' / ')
                  const itemId = item.itemId
                  const served = !!itemId && (order.servedItemIds ?? []).includes(itemId)
                  const parts = itemId ? checks.partsFor(order, itemId) : undefined
                  if (itemId && parts?.length) {
                    return <ServingChecklist key={itemId} item={item} parts={parts}
                      readOnly={!!order.servingUnavailable || isClosed(order) || (order.status === 'picked_up' && (served || parts.every(part => part.served))) || busyId === order.orderId}
                      onChange={(partId, checked) => checks.toggle(order, itemId, checked, partId)} />
                  }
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
                          disabled={order.servingUnavailable || checks.saving(order.orderId, item.itemId) || busyId === order.orderId}
                          onClick={() => itemId && checks.toggle(order, itemId, !served)}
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
                    disabled={busyId === order.orderId || checks.saving(order.orderId) || waiting}
                    onClick={() => step && void advance(order, { fromStageId: step.current.id })}
                  >
                    {waiting && order.servingUnavailable ? '提供状況を確認中' : waiting ? `未提供 あと${remaining}品` : `「${next.label}」にする`}
                  </button>
                ) : (
                  <span className="queue-closed">{isClosed(order) ? '対応済み' : order.status === 'picked_up' ? 'お渡しのあとに追加あり' : '支払いの確認待ち'}</span>
                )}
                {!isClosed(order) && order.status !== 'picked_up' && (
                  <button
                    type="button"
                    className="back-button"
                    disabled={busyId === order.orderId || checks.saving(order.orderId)}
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
