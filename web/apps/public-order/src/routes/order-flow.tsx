import { Link } from '@tanstack/react-router'
import {
  cartCount,
  cartLines,
  cartTotal,
  changeQuantity,
  groupMenuItems,
  initialOrderFlowState,
  resetOrderFlow,
  transitionToComplete,
  transitionToConfirm,
  type Cart,
  type OrderFlowState,
} from '@field-cafe/ordering'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  createGuestSession,
  entryLabel,
  getCurrentPublicOrder,
  getPublicMenu,
  placePublicOrder,
  resetPublicSession,
} from '../server/public-order.functions'
import {
  formatYen,
  type Menu,
  type Order,
  type OrderEntryPoint,
} from '../public-order/api-contract'
import { useKioskIdleReset } from '../public-order/kiosk-idle'

interface OrderFlowProps {
  publicToken: string
  entry: OrderEntryPoint
}

const warningMessage = (seconds: number) =>
  `操作がないため、あと${seconds}秒でこの端末の注文情報を消去します。`

function newIdempotencyKey(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function orderNumber(orderId: string): string {
  const normalized = orderId.trim()
  return normalized.length > 8 ? normalized.slice(-8).toUpperCase() : normalized.toUpperCase()
}

export function OrderFlow({ publicToken, entry }: OrderFlowProps) {
  const isKiosk = entry.entryMode === 'kiosk'
  const [menu, setMenu] = useState<Menu | null>(null)
  const [state, setState] = useState<OrderFlowState>(() =>
    initialOrderFlowState(isKiosk ? 'idle' : 'loading'),
  )
  const [sessionActive, setSessionActive] = useState(!isKiosk)
  const [busy, setBusy] = useState(false)
  const [menuError, setMenuError] = useState<string | null>(null)
  const idempotencyKey = useRef<string | null>(null)

  const loadMenu = useCallback(async () => {
    setMenuError(null)
    setState((current) => ({ ...current, step: 'loading', error: null }))
    try {
      const nextMenu = await getPublicMenu()
      setMenu(nextMenu)
      setState((current) => ({ ...current, step: 'menu', error: null }))
    } catch (error) {
      const message = error instanceof Error ? error.message : 'メニューを取得できませんでした。'
      setMenuError(message)
      setState((current) => ({ ...current, step: 'error', error: message }))
    }
  }, [])

  useEffect(() => {
    if (isKiosk) return

    let cancelled = false
    void (async () => {
      try {
        const currentOrder = await getCurrentPublicOrder()
        if (cancelled) return
        if (currentOrder) {
          setState((current) => transitionToComplete(current, currentOrder))
          return
        }
        await loadMenu()
      } catch (error) {
        if (cancelled) return
        const message = error instanceof Error ? error.message : '注文画面を読み込めませんでした。'
        setMenuError(message)
        setState((current) => ({ ...current, step: 'error', error: message }))
      }
    })()

    return () => {
      cancelled = true
    }
  }, [isKiosk, loadMenu])

  const clearLocalSession = useCallback((step: 'idle' | 'menu' = 'idle') => {
    setMenu(null)
    setState(resetOrderFlow(step))
    idempotencyKey.current = null
    setSessionActive(step !== 'idle')
  }, [])

  const endSession = useCallback(async () => {
    setBusy(true)
    try {
      await resetPublicSession()
    } catch {
      // The session has a server-side TTL.  Clear the view immediately even
      // if the network is already gone, and ask the next customer to start a
      // fresh session rather than exposing the previous cart.
    } finally {
      clearLocalSession('idle')
      setBusy(false)
    }
  }, [clearLocalSession])

  const { warningSecondsRemaining, markActivity } = useKioskIdleReset({
    enabled: isKiosk && sessionActive && !busy,
    idleTimeoutSecs: entry.idleTimeoutSecs,
    warningSecs: entry.idleWarningSecs,
    onExpire: endSession,
  })

  const startKioskSession = async () => {
    setBusy(true)
    setMenuError(null)
    try {
      const started = await createGuestSession({ data: { publicToken } })
      setSessionActive(true)
      setMenu(started.menu)
      setState((current) => ({ ...current, step: 'menu', error: null }))
    } catch (error) {
      const message = error instanceof Error ? error.message : '注文を開始できませんでした。'
      setMenuError(message)
      setState((current) => ({ ...current, step: 'error', error: message }))
    } finally {
      setBusy(false)
    }
  }

  const startNextOrder = async () => {
    setBusy(true)
    try {
      await resetPublicSession()
      const started = await createGuestSession({ data: { publicToken } })
      idempotencyKey.current = null
      setMenu(started.menu)
      setState(initialOrderFlowState('menu'))
      setSessionActive(true)
    } catch (error) {
      const message = error instanceof Error ? error.message : '次の注文を開始できませんでした。'
      setState((current) => ({ ...current, step: 'error', error: message }))
      setMenuError(message)
    } finally {
      setBusy(false)
    }
  }

  const submitOrder = async () => {
    if (!menu || cartCount(state.cart) === 0) {
      setState((current) => ({ ...current, error: '商品を1つ以上選んでください。' }))
      return
    }
    const key = idempotencyKey.current ?? newIdempotencyKey()
    idempotencyKey.current = key
    setBusy(true)
    setState((current) => ({ ...current, error: null }))
    try {
      const order = await placePublicOrder({
        data: {
          idempotencyKey: key,
          ...(state.customerName.trim() ? { customerName: state.customerName.trim() } : {}),
          items: cartLines(state.cart, menu.items).map((line) => ({
            productId: line.item.id,
            quantity: line.quantity,
          })),
        },
      })
      setState((current) => transitionToComplete(current, order))
      idempotencyKey.current = null
    } catch (error) {
      const message = error instanceof Error ? error.message : '注文を送信できませんでした。'
      setState((current) => ({ ...current, error: message }))
    } finally {
      setBusy(false)
    }
  }

  const groups = useMemo(
    () => (menu ? groupMenuItems(menu.items, menu.categories) : []),
    [menu],
  )
  const lines = useMemo(
    () => (menu ? cartLines(state.cart, menu.items) : []),
    [menu, state.cart],
  )
  const count = cartCount(state.cart)
  const total = menu ? cartTotal(state.cart, menu.items) : 0

  const changeCart = (productId: string, delta: number) => {
    setState((current) => ({
      ...current,
      cart: changeQuantity(current.cart, productId, delta),
      error: null,
    }))
  }

  const goToConfirm = () => {
    setState((current) => transitionToConfirm(current))
  }

  return (
    <main className={`public-page order-page ${isKiosk ? 'is-kiosk' : 'is-qr'}`}>
      <header className="order-header">
        <div>
          <p className="eyebrow">Field Cafe</p>
          <p className="location-label">{entryLabel(entry)}</p>
        </div>
        <span className="mode-badge">{isKiosk ? '店頭端末' : 'スマホ注文'}</span>
      </header>

      <div className="order-content">
        {warningSecondsRemaining !== null && (
          <div className="idle-warning" role="alertdialog" aria-labelledby="idle-warning-title">
            <h2 id="idle-warning-title">注文を続けますか？</h2>
            <p>{warningMessage(warningSecondsRemaining)}</p>
            <button type="button" className="button button-primary" onClick={markActivity}>
              注文を続ける
            </button>
          </div>
        )}

        {isKiosk && state.step === 'idle' && (
          <section className="start-card" aria-labelledby="start-title">
            <p className="eyebrow">Self service</p>
            <h1 id="start-title">ご注文をどうぞ</h1>
            <p>画面を操作してメニューを選び、最後に注文を確定してください。</p>
            <button
              type="button"
              className="button button-primary button-large"
              disabled={busy}
              onClick={() => void startKioskSession()}
            >
              {busy ? '準備しています…' : '注文をはじめる'}
            </button>
          </section>
        )}

        {!isKiosk && state.step === 'loading' && <LoadingState />}
        {state.step === 'error' && (
          <section className="message-card" role="alert">
            <h1>注文画面を読み込めません</h1>
            <p>{state.error ?? menuError ?? '時間をおいて、もう一度お試しください。'}</p>
            <button type="button" className="button button-primary" disabled={busy} onClick={() => void loadMenu()}>
              メニューを再読み込み
            </button>
          </section>
        )}

        {state.step === 'menu' && menu && (
          <MenuStep
            entry={entry}
            groups={groups}
            cart={state.cart}
            error={state.error}
            onChange={changeCart}
          />
        )}

        {state.step === 'confirm' && menu && (
          <ConfirmStep
            lines={lines}
            total={total}
            customerName={state.customerName}
            busy={busy}
            error={state.error}
            onCustomerNameChange={(customerName) =>
              setState((current) => ({ ...current, customerName, error: null }))
            }
            onBack={() => setState((current) => ({ ...current, step: 'menu', error: null }))}
            onSubmit={() => void submitOrder()}
          />
        )}

        {state.step === 'complete' && state.placedOrder && (
          <CompleteStep
            order={state.placedOrder}
            isKiosk={isKiosk}
            publicToken={publicToken}
            busy={busy}
            onEnd={() => void endSession()}
            onNext={() => void startNextOrder()}
          />
        )}
      </div>

      {state.step === 'menu' && menu && (
        <footer className="order-footer">
          <span>{count}点 · {formatYen(total)}</span>
          <button type="button" className="button button-primary" disabled={count === 0} onClick={goToConfirm}>
            注文内容を確認
          </button>
        </footer>
      )}
    </main>
  )
}

function LoadingState() {
  return (
    <section className="message-card" aria-live="polite">
      <p className="eyebrow">Menu</p>
      <h1>メニューを読み込んでいます…</h1>
      <span className="loading-bar" aria-hidden="true" />
    </section>
  )
}

interface MenuStepProps {
  entry: OrderEntryPoint
  groups: Array<{ id: string; name: string; items: Menu['items'] }>
  cart: Cart
  error: string | null
  onChange: (productId: string, delta: number) => void
}

function MenuStep({ groups, cart, error, onChange }: MenuStepProps) {
  return (
    <section aria-labelledby="menu-title">
      <div className="step-heading">
        <div>
          <p className="eyebrow">Menu</p>
          <h1 id="menu-title">メニューを選ぶ</h1>
        </div>
        <p className="step-hint">数量を選んでください</p>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {groups.length === 0 ? (
        <div className="message-card"><p>現在、注文できるメニューがありません。</p></div>
      ) : (
        <div className="menu-groups">
          {groups.map((group) => (
            <section className="menu-group" key={group.id} aria-labelledby={`menu-group-${group.id}`}>
              <h2 id={`menu-group-${group.id}`}>{group.name}</h2>
              <ul className="menu-list">
                {group.items.map((item) => {
                  const quantity = cart[item.id] ?? 0
                  return (
                    <li className={`menu-card ${quantity > 0 ? 'is-selected' : ''}`} key={item.id}>
                      <div className="menu-item-copy">
                        <h3>{item.name}</h3>
                        {item.description && <p>{item.description}</p>}
                        <strong>{formatYen(item.price)}</strong>
                      </div>
                      <div className="quantity-control" aria-label={`${item.name}の数量`}>
                        <button
                          type="button"
                          aria-label={`${item.name}を1つ減らす`}
                          disabled={quantity === 0}
                          onClick={() => onChange(item.id, -1)}
                        >
                          −
                        </button>
                        <output aria-live="polite">{quantity}</output>
                        <button
                          type="button"
                          aria-label={`${item.name}を1つ追加`}
                          disabled={quantity >= 99}
                          onClick={() => onChange(item.id, 1)}
                        >
                          ＋
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
    </section>
  )
}

interface ConfirmStepProps {
  lines: Array<{ item: Menu['items'][number]; quantity: number }>
  total: number
  customerName: string
  busy: boolean
  error: string | null
  onCustomerNameChange: (value: string) => void
  onBack: () => void
  onSubmit: () => void
}

function ConfirmStep({
  lines,
  total,
  customerName,
  busy,
  error,
  onCustomerNameChange,
  onBack,
  onSubmit,
}: ConfirmStepProps) {
  return (
    <section aria-labelledby="confirm-title">
      <div className="step-heading">
        <div>
          <p className="eyebrow">Confirm</p>
          <h1 id="confirm-title">注文内容を確認</h1>
        </div>
        <p className="step-hint">お会計はカウンターでお願いします</p>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <ul className="confirm-list">
        {lines.map((line) => (
          <li key={line.item.id}>
            <span>{line.item.name} × {line.quantity}</span>
            <strong>{formatYen(line.item.price * line.quantity)}</strong>
          </li>
        ))}
      </ul>
      <div className="total-row"><span>合計</span><strong>{formatYen(total)}</strong></div>
      <label className="field-label" htmlFor="customer-name">
        お呼び出し名 <span>（任意）</span>
        <input
          id="customer-name"
          type="text"
          autoComplete="off"
          maxLength={100}
          value={customerName}
          onChange={(event) => onCustomerNameChange(event.currentTarget.value)}
          placeholder="例: やまだ"
        />
      </label>
      <div className="form-actions">
        <button type="button" className="button button-secondary" disabled={busy} onClick={onBack}>
          メニューに戻る
        </button>
        <button type="button" className="button button-primary button-large" disabled={busy} onClick={onSubmit}>
          {busy ? '送信しています…' : 'この内容で注文する'}
        </button>
      </div>
    </section>
  )
}

interface CompleteStepProps {
  order: Order
  isKiosk: boolean
  publicToken: string
  busy: boolean
  onEnd: () => void
  onNext: () => void
}

function CompleteStep({ order, isKiosk, publicToken, busy, onEnd, onNext }: CompleteStepProps) {
  return (
    <section className="complete-card" aria-labelledby="complete-title" aria-live="polite">
      <span className="complete-mark" aria-hidden="true">✓</span>
      <p className="eyebrow">Order received</p>
      <h1 id="complete-title">ご注文を受け付けました</h1>
      <p className="order-number-label">注文番号</p>
      <strong className="order-number">{orderNumber(order.orderId)}</strong>
      <p className="complete-copy">お会計はカウンターでお願いします。できあがりましたらお呼びします。</p>
      <dl className="order-total-details">
        <div><dt>点数</dt><dd>{cartCount(Object.fromEntries(order.items.map((item) => [item.productId, item.quantity])))}点</dd></div>
        <div><dt>合計</dt><dd>{formatYen(order.totalAmount)}</dd></div>
      </dl>
      <div className="form-actions complete-actions">
        {isKiosk ? (
          <button type="button" className="button button-primary button-large" disabled={busy} onClick={onEnd}>
            {busy ? '終了しています…' : '終了する'}
          </button>
        ) : (
          <>
            <Link className="button button-secondary" to="/o/$publicToken/status" params={{ publicToken }}>
              注文状況を見る
            </Link>
            <button type="button" className="button button-primary" disabled={busy} onClick={onNext}>
              追加で注文する
            </button>
          </>
        )}
      </div>
    </section>
  )
}
