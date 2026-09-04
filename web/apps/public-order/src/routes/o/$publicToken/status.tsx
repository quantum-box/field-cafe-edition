import { Link, createFileRoute } from '@tanstack/react-router'

import { getCurrentPublicOrder } from '../../../server/public-order.functions'
import { formatYen } from '../../../public-order/api-contract'
import { Route as PublicOrderRoute } from '../$publicToken'

export const Route = createFileRoute('/o/$publicToken/status')({
  loader: () => getCurrentPublicOrder(),
  component: OrderStatusPage,
})

function OrderStatusPage() {
  const { publicToken } = Route.useParams()
  const { entry } = PublicOrderRoute.useLoaderData()
  const order = Route.useLoaderData()

  return (
    <main className="public-page status-page" aria-labelledby="status-title">
      <header className="order-header">
        <div>
          <p className="eyebrow">Field Cafe</p>
          <p className="location-label">
            {entry.storeName}{entry.tableName ? ` · ${entry.tableName}` : ''}
          </p>
        </div>
        <span className="mode-badge">注文状況</span>
      </header>
      {!order ? (
        <section className="message-card">
          <p className="eyebrow">No active order</p>
          <h1 id="status-title">注文はまだありません</h1>
          <p>注文画面から商品を選んでください。</p>
          <Link className="button button-primary" to="/o/$publicToken" params={{ publicToken }}>
            注文画面へ戻る
          </Link>
        </section>
      ) : (
        <section className="status-card" aria-live="polite">
          <p className="eyebrow">Order status</p>
          <h1 id="status-title">注文状況</h1>
          <p className="order-number-label">注文番号</p>
          <strong className="order-number">{order.orderId.slice(-8).toUpperCase()}</strong>
          <p className="status-pill">{statusLabel(order.status)}</p>
          <ul className="confirm-list">
            {order.items.map((item, index) => (
              <li key={`${item.productId}-${index}`}>
                <span>
                  {item.name} × {item.quantity}
                  {(item.variantName || item.options.length > 0) && (
                    <small className="line-choices">
                      {[item.variantName, ...item.options].filter(Boolean).join(' / ')}
                    </small>
                  )}
                  {item.note && <small className="line-note">備考: {item.note}</small>}
                </span>
                <strong>{formatYen(item.amount)}</strong>
              </li>
            ))}
          </ul>
          <div className="total-row"><span>合計</span><strong>{formatYen(order.totalAmount)}</strong></div>
          <Link className="button button-primary" reloadDocument to="/o/$publicToken" params={{ publicToken }}>
            追加で注文する
          </Link>
        </section>
      )}
    </main>
  )
}

function statusLabel(status: string): string {
  switch (status) {
    case 'placed':
      return '受付済み'
    case 'confirmed':
      return '確認済み'
    case 'preparing':
      return '調理中'
    case 'ready':
      return 'お渡し準備完了'
    case 'picked_up':
      return 'お渡し済み'
    case 'cancelled':
      return 'キャンセル'
    default:
      return '受付済み'
  }
}
