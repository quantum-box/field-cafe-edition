import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  fetchMenu,
  placeOrder,
  type Menu,
  type MenuEntry,
  type Order,
  type OrderChannel,
} from './api'
import { currentSessionId, startNewSession } from './session'

const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

interface OrderPadProps {
  /** `self` is a guest on their own phone; `staff` is the counter keying it in. */
  channel: OrderChannel
}

type Cart = Record<string, number>

/**
 * One ordering screen for both entry points.
 *
 * A guest and a staff member place the same TACHYON Field order, so they get
 * the same list, the same running total and the same confirmation. Only the
 * wording and the table field differ, which keeps prices and rules from
 * drifting between the two ways an order can arrive.
 */
export default function OrderPad({ channel }: OrderPadProps) {
  const [menu, setMenu] = useState<Menu | null>(null)
  const [menuError, setMenuError] = useState<string | null>(null)
  const [cart, setCart] = useState<Cart>({})
  const [tableNumber, setTableNumber] = useState('')
  const [customerName, setCustomerName] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [placed, setPlaced] = useState<Order | null>(null)

  const loadMenu = useCallback(async (signal?: AbortSignal) => {
    setMenuError(null)
    try {
      setMenu(await fetchMenu(signal))
    } catch (error) {
      if (signal?.aborted) return
      setMenuError(error instanceof Error ? error.message : 'メニューを取得できませんでした')
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void loadMenu(controller.signal)
    return () => controller.abort()
  }, [loadMenu])

  const items = menu?.items ?? []
  const grouped = useMemo(() => groupByCategory(menu), [menu])
  const lines = useMemo(
    () =>
      items
        .filter((item) => (cart[item.id] ?? 0) > 0)
        .map((item) => ({ item, quantity: cart[item.id] })),
    [cart, items],
  )
  const total = lines.reduce((sum, line) => sum + line.item.price * line.quantity, 0)
  const count = lines.reduce((sum, line) => sum + line.quantity, 0)

  const changeQuantity = (item: MenuEntry, delta: number) => {
    setCart((current) => {
      const next = Math.max(0, (current[item.id] ?? 0) + delta)
      const updated = { ...current }
      if (next === 0) delete updated[item.id]
      else updated[item.id] = next
      return updated
    })
    setSubmitError(null)
  }

  const submit = async () => {
    if (lines.length === 0) {
      setSubmitError('商品を選んでください。')
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      const order = await placeOrder({
        sessionId: currentSessionId(),
        channel,
        tableNumber: tableNumber.trim() || undefined,
        customerName: customerName.trim() || undefined,
        items: lines.map((line) => ({ productId: line.item.id, quantity: line.quantity })),
      })
      setPlaced(order)
      setCart({})
    } catch (error) {
      // The selection stays put so the guest can retry without rebuilding it.
      setSubmitError(error instanceof Error ? error.message : '注文を送信できませんでした')
    } finally {
      setSubmitting(false)
    }
  }

  const startNextOrder = () => {
    startNewSession()
    setPlaced(null)
    setTableNumber('')
    setCustomerName('')
    setSubmitError(null)
  }

  if (placed) {
    return (
      <section className="order-done" aria-live="polite">
        <span className="complete-stamp">受付済</span>
        <p>Order number</p>
        <strong>{orderNumber(placed.orderId)}</strong>
        <p className="complete-message">
          ご注文を受け付けました。お会計はカウンターでお願いします。
          <br />
          できあがりましたらお呼びします。
        </p>
        <dl>
          <div>
            <dt>点数</dt>
            <dd>{placed.items.reduce((sum, item) => sum + item.quantity, 0)}点</dd>
          </div>
          <div>
            <dt>合計</dt>
            <dd>{formatYen(placed.totalAmount)}</dd>
          </div>
          {placed.tableNumber && (
            <div>
              <dt>テーブル</dt>
              <dd>{placed.tableNumber}</dd>
            </div>
          )}
        </dl>
        <button type="button" className="next-button" onClick={startNextOrder}>
          {channel === 'staff' ? '次の注文を入力する' : 'はじめの画面へ戻る'}
        </button>
      </section>
    )
  }

  return (
    <div className="order-pad">
      <section className="page-intro">
        <div>
          <p className="section-code">{channel === 'staff' ? 'Staff order entry' : 'Mobile order'}</p>
          <h1>{channel === 'staff' ? '注文を入力する' : 'ご注文'}</h1>
        </div>
        <p>
          {channel === 'staff'
            ? 'お客さまから伺った内容を入力します。お会計はカウンターです。'
            : 'メニューを選んで注文すると、カウンターでお会計いただけます。'}
        </p>
      </section>

      {menuError && (
        <p className="step-error" role="alert">
          {menuError}{' '}
          <button type="button" className="retry-api" onClick={() => void loadMenu()}>
            メニューを再読み込み
          </button>
        </p>
      )}

      {!menu && !menuError && <p className="menu-loading">メニューを読み込んでいます…</p>}

      {menu && items.length === 0 && (
        <p className="menu-empty">
          公開中のメニューがありません。メニュー管理から公開してください。
        </p>
      )}

      {grouped.map((group) => (
        <section className="menu-group" key={group.id} aria-labelledby={`group-${group.id}`}>
          <h2 id={`group-${group.id}`}>{group.name}</h2>
          <ul className="menu-list">
            {group.items.map((item) => (
              <li key={item.id} className={cart[item.id] ? 'is-chosen' : ''}>
                <div className="menu-item-body">
                  <strong>{item.name}</strong>
                  {item.description && <small>{item.description}</small>}
                  <em>{formatYen(item.price)}</em>
                </div>
                <div className="menu-item-actions">
                  <button
                    type="button"
                    aria-label={`${item.name} を1つ減らす`}
                    disabled={!cart[item.id]}
                    onClick={() => changeQuantity(item, -1)}
                  >
                    −
                  </button>
                  <span aria-live="polite" aria-label={`${item.name} の数量`}>
                    {cart[item.id] ?? 0}
                  </span>
                  <button
                    type="button"
                    aria-label={`${item.name} を1つ追加`}
                    onClick={() => changeQuantity(item, 1)}
                  >
                    ＋
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ))}

      <section className="order-summary" aria-labelledby="order-summary-title">
        <h2 id="order-summary-title">ご注文内容</h2>
        {lines.length === 0 ? (
          <p className="order-empty">まだ選ばれていません。</p>
        ) : (
          <ul className="order-lines">
            {lines.map((line) => (
              <li key={line.item.id}>
                <span>{line.item.name}</span>
                <span>× {line.quantity}</span>
                <strong>{formatYen(line.item.price * line.quantity)}</strong>
              </li>
            ))}
          </ul>
        )}

        <div className="field-grid order-fields">
          <label className="field">
            <span>
              テーブル番号 <em>任意</em>
            </span>
            <input
              inputMode="numeric"
              value={tableNumber}
              onChange={(event) => setTableNumber(event.target.value)}
              placeholder="12"
            />
          </label>
          <label className="field">
            <span>
              お名前 <em>任意</em>
            </span>
            <input
              value={customerName}
              onChange={(event) => setCustomerName(event.target.value)}
              placeholder="山田"
            />
          </label>
        </div>

        {submitError && (
          <p className="step-error" role="alert">
            {submitError}
          </p>
        )}

        <footer className="order-actions">
          <div className="order-total">
            <span>{count}点</span>
            <strong>{formatYen(total)}</strong>
          </div>
          <button
            type="button"
            className="primary-button"
            onClick={() => void submit()}
            disabled={submitting || lines.length === 0}
          >
            {submitting ? '送信中…' : 'この内容で注文する'}
            <span aria-hidden="true">→</span>
          </button>
        </footer>
      </section>
    </div>
  )
}

interface MenuGroup {
  id: string
  name: string
  items: MenuEntry[]
}

/**
 * Groups the menu the way Field ordered its categories, with anything
 * uncategorised kept at the end rather than dropped.
 */
function groupByCategory(menu: Menu | null): MenuGroup[] {
  if (!menu) return []

  const groups = menu.categories.map((category) => ({
    id: category.id,
    name: category.name,
    items: menu.items.filter((item) => item.categoryId === category.id),
  }))
  const known = new Set(menu.categories.map((category) => category.id))
  const rest = menu.items.filter((item) => !item.categoryId || !known.has(item.categoryId))
  if (rest.length > 0) groups.push({ id: 'other', name: 'その他', items: rest })

  return groups.filter((group) => group.items.length > 0)
}

/** Field order ids are opaque (`co_…`); the counter calls out the tail. */
function orderNumber(orderId: string): string {
  return orderId.replace(/^co_/, '').slice(-6).toUpperCase()
}
