import { reconcileMenu } from '../public-order/menu-availability'
import { useCartSelections } from '../public-order/use-cart-selections'
import { MenuStep } from '../public-order/menu-browser'
import { Link } from '@tanstack/react-router'
import {
  cartCount,
  cartLines,
  cartTotal,
  changeLineQuantity,
  changeQuantity,
  describeChoices,
  groupMenuItems,
  hasChoices,
  initialOrderFlowState,
  orderLines,
  removeOneOfProduct,
  resetOrderFlow,
  selectionError,
  setLineNote,
  toggleOption,
  transitionToComplete,
  transitionToConfirm,
  MAX_NOTE_LENGTH,
  type Cart,
  type OrderFlowState,
  type PricedLine,
  type ProductSelections,
  type SelectionsByProduct,
} from '@field-cafe/ordering'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { OrderNumber } from '../public-order/order-number'

import {
  createGuestSession,
  entryLabel,
  getCurrentPublicOrder,
  getProductSelections,
  getPublicMenu,
  placePublicOrder,
  resetPublicSession,
} from '../server/public-order.functions'
import {
  formatYen,
  type Menu,
  type MenuItem,
  type Order,
  type OrderEntryPoint,
} from '../public-order/api-contract'
import { useSharedOrder } from '../public-order/use-shared-order'
import { VisitEnded } from '../public-order/VisitEnded'
import { normalizeFieldOrder } from '../public-order/field-contract'
import { useKioskIdleReset } from '../public-order/kiosk-idle'

interface OrderFlowProps {
  realtime?: boolean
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


/** `+80円` / `−50円` / nothing for a free choice. */
function formatDelta(delta: number): string {
  if (delta === 0) return ''
  return delta > 0 ? `+${formatYen(delta)}` : `−${formatYen(-delta)}`
}

export function OrderFlow({ publicToken, entry, realtime = false }: OrderFlowProps) {
  const isKiosk = entry.entryMode === 'kiosk'
  const shared = useSharedOrder(realtime && !isKiosk, publicToken)
  const [menu, setMenu] = useState<Menu | null>(null)
  const [state, setState] = useState<OrderFlowState>(() =>
    initialOrderFlowState(isKiosk ? 'idle' : 'loading'),
  )
  const page = useRef<HTMLElement>(null)
  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'instant' })
    const heading = page.current?.querySelector('h1')
    heading?.setAttribute('tabindex', '-1')
    heading?.focus({ preventScroll: true })
  }, [state.step])
  const [sessionActive, setSessionActive] = useState(!isKiosk)
  const [busy, setBusy] = useState(false)
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('in_store')
  const [menuError, setMenuError] = useState<string | null>(null)
  const idempotencyKey = useRef<string | null>(null)
  // Choices are read the first time an item is tapped and kept for the
  // session: the board is one request, and most items have nothing to ask.
  const [selections, setSelections] = useState<SelectionsByProduct>({})
  const choiceTrigger = useRef<HTMLButtonElement | null>(null)
  const [choosing, setChoosing] = useState<MenuItem | null>(null)
  const [loadingChoices, setLoadingChoices] = useState<string | null>(null)
  const cartSelections = useCartSelections(realtime && !isKiosk ? shared.snapshot?.cart ?? state.cart : state.cart, selections, setSelections)

  useEffect(() => {
    const group = shared.snapshot
    if (!realtime || isKiosk || !group) return
    setState(current => group.order
      ? transitionToComplete(current, normalizeFieldOrder(group.order))
      : current.step === 'complete' ? { ...initialOrderFlowState('menu'), cart: group.cart }
      : { ...current, cart: group.cart })
  }, [shared.snapshot, realtime, isKiosk, menu])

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
        // The shared snapshot owns the order. Load the menu even when an order
        // already exists, so another diner can start the next cart after reload.
        if (realtime) {
          await loadMenu()
          return
        }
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
  }, [isKiosk, loadMenu, realtime])

  useEffect(() => {
    if (!sessionActive || !menu) return
    let cancelled = false
    let refreshing = false
    const refreshAppearance = async () => {
      if (refreshing) return
      refreshing = true
      try {
        const latest = await getPublicMenu()
        if (!cancelled) setMenu(current => current ? { ...current, appearance: latest.appearance } : current)
      } catch {
        // Keep the last server settings while temporarily offline.
      } finally {
        refreshing = false
      }
    }
    window.addEventListener('focus', refreshAppearance)
    const timer = window.setInterval(refreshAppearance, 30_000)
    return () => { cancelled = true; window.removeEventListener('focus', refreshAppearance); window.clearInterval(timer) }
  }, [sessionActive, !!menu])

  const clearLocalSession = useCallback((step: 'idle' | 'menu' = 'idle') => {
    setMenu(null)
    setState(resetOrderFlow(step))
    setSelections({})
    setChoosing(null)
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
      if (realtime && !isKiosk) {
        await shared.nextOrder()
        return
      }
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
    if (!cartSelections.ready) return
    if (!menu || cartCount(state.cart) === 0) {
      setState((current) => ({ ...current, error: '商品を1つ以上選んでください。' }))
      return
    }
    const checkoutRevision = shared.snapshot?.revision
    setBusy(true)
    setState((current) => ({ ...current, error: null }))
    try {
      // A prior attempt with an unknown result must remain retryable even if
      // availability has changed; only a new checkout refreshes the menu.
      if (!idempotencyKey.current && !shared.snapshot?.pending) {
        const latest = await getPublicMenu()
        const refreshed = reconcileMenu(menu, latest, state.cart)
        setMenu(refreshed.menu)
        if (refreshed.unavailable) {
          setState(current => ({ ...current, error: '売切れまたは販売終了の商品があります。カートから削除してください。' }))
          return
        }
      }
      const key = idempotencyKey.current ?? newIdempotencyKey()
      idempotencyKey.current = key
      const order = realtime && !isKiosk ? await shared.checkout(state.customerName, checkoutRevision, paymentMethod) : await placePublicOrder({
        data: {
          idempotencyKey: key,
          ...(state.customerName.trim() ? { customerName: state.customerName.trim() } : {}),
          items: orderLines(state.cart),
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
    () => (menu ? cartLines(state.cart, menu.items, selections) : []),
    [menu, state.cart, selections],
  )
  const count = cartCount(state.cart)
  const total = menu ? cartTotal(state.cart, menu.items, selections) : 0

  const updateCart = (change: (cart: Cart) => Cart) => {
    if (realtime && !isKiosk) { shared.changeCart(change); return }
    setState((current) => ({ ...current, cart: change(current.cart), error: null }))
  }

  /**
   * "+" on the board: an item with choices opens the sheet, a plain one goes
   * straight in. The first tap on an item is the only one that waits.
   */
  const addProduct = async (item: MenuItem) => {
    if (item.orderable === false) return
    markActivity()
    let choices = selections[item.id]
    if (!choices) {
      setLoadingChoices(item.id)
      try {
        choices = await getProductSelections({ data: { productId: item.id } })
        setSelections((current) => ({ ...current, [item.id]: choices }))
      } catch (error) {
        const message = error instanceof Error ? error.message : '選択肢を取得できませんでした。'
        setState((current) => ({ ...current, error: message }))
        return
      } finally {
        setLoadingChoices(null)
      }
    }
    if (hasChoices(choices)) {
      setChoosing(item)
      return
    }
    updateCart((cart) => changeLineQuantity(cart, item.id, 1))
  }

  const goToConfirm = () => {
    if (!cartSelections.ready) return
    setState((current) => transitionToConfirm(current))
  }

  if (shared.terminated) return <VisitEnded publicToken={publicToken} />

  return (
    <main ref={page} className={`public-page order-page ${isKiosk ? 'is-kiosk' : 'is-qr'}`}>
      <header className="order-header">
        <div>
          <p className="eyebrow">Field Cafe</p>
          <p className="location-label">{entryLabel(entry)}</p>
          {entry.orderingStatus && !['open', 'unmanaged'].includes(entry.orderingStatus) && <p role="status">{entry.orderingStatus === 'outside_hours' ? '画面を開いた時点では注文受付時間外です。' : '画面を開いた時点では注文を受け付けていません。'} 最新の状況はスタッフにご確認ください。</p>}
        </div>
        <span className="mode-badge">{isKiosk ? '店頭端末' : 'スマホ注文'}</span>
      </header>

      {realtime && !isKiosk && <section className="shared-order-panel" aria-label="みんなで注文">
        <p className="shared-status" data-connected={shared.connected} role="status">{shared.connected ? `${shared.snapshot?.members ?? 1}人で注文中` : 'この卓のカートに接続中…'}{shared.connected && <span className="sr-only">・変更を同期しています</span>}</p>
        {shared.error && <p role="alert">{shared.error}</p>}
        {shared.retry && <button className="button" disabled={shared.busy} onClick={shared.retry}>変更を再試行</button>}
        {shared.snapshot?.pending && <p role="status">注文結果を確認しています。商品を変更せず、確定ボタンから再確認できます。</p>}
        <p className="shared-table-help">この卓のカートを共有しています。同席の方も卓上のQRから参加できます。</p>
      </section>}
      <div className="order-content">
        {!cartSelections.ready && <div className="cart-loading" role={cartSelections.error ? 'alert' : 'status'}>
          <p>{cartSelections.error ? '商品の選択内容と金額を取得できません。再読み込みしてから注文してください。' : '商品の選択内容と金額を確認しています…'}</p>
          {cartSelections.error && <button type="button" className="button button-secondary" onClick={cartSelections.retry}>選択内容を再読み込み</button>}
        </div>}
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
            appearance={menu?.appearance}
            groups={groups}
            cart={state.cart}
            error={state.error}
            loadingChoices={loadingChoices}
            disabled={busy || loadingChoices !== null || (realtime && !isKiosk && (!shared.snapshot || shared.busy || Boolean(shared.retry) || Boolean(shared.snapshot.pending)))}
            onEditCart={goToConfirm}
            onAdd={(item, trigger) => { choiceTrigger.current = trigger; void addProduct(item) }}
            onRemove={(item) => {
              markActivity()
              updateCart((cart) => removeOneOfProduct(cart, item.id))
            }}
          />
        )}

        {state.step === 'confirm' && menu && (
          <ConfirmStep
            paymentMethod={paymentMethod}
            paymentDisabled={busy || shared.busy || Boolean(shared.snapshot?.pending)}
            onPaymentMethodChange={setPaymentMethod}
            lines={lines}
            total={total}
            pricingReady={cartSelections.ready}
            allowPendingRetry={Boolean(shared.snapshot?.pending)}
            customerName={state.customerName}
            busy={busy || shared.busy || (realtime && !isKiosk && !shared.snapshot)}
            editsDisabled={!cartSelections.ready || Boolean(shared.snapshot?.pending) || Boolean(shared.retry)}
            error={state.error}
            onCustomerNameChange={(customerName) =>
              setState((current) => ({ ...current, customerName, error: null }))
            }
            onQuantityChange={(key, delta) => updateCart((cart) => changeQuantity(cart, key, delta))}
            onRemove={(key) => updateCart(cart => { const next = { ...cart }; delete next[key]; return next })}
            onNoteChange={(key, note) => updateCart((cart) => setLineNote(cart, key, note))}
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

      {state.step === 'menu' && choosing && selections[choosing.id] && (
        <ChoiceSheet
          disabled={busy || (realtime && !isKiosk && (!shared.snapshot || shared.busy || Boolean(shared.retry) || Boolean(shared.snapshot.pending)))}
          returnFocusTo={choiceTrigger.current}
          item={choosing}
          selections={selections[choosing.id] as ProductSelections}
          onCancel={() => setChoosing(null)}
          onAdd={(choice) => {
            updateCart((cart) => changeLineQuantity(cart, choosing.id, 1, choice))
            setChoosing(null)
            markActivity()
          }}
        />
      )}

      {state.step === 'menu' && menu && (
        <footer className="order-footer">
          <div className="cart-summary"><span>{count > 0 ? `${count}点の商品` : '商品を選んでください'}</span><strong>{cartSelections.ready ? formatYen(total) : '金額を確認中'}</strong></div>
          <button type="button" className="button button-primary" disabled={count === 0 || !cartSelections.ready} onClick={goToConfirm}>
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

interface ChoiceSheetProps {
  returnFocusTo: HTMLButtonElement | null
  disabled: boolean
  item: MenuItem
  selections: ProductSelections
  onCancel: () => void
  onAdd: (choice: { variantId: string | null; optionIds: string[] }) => void
}

/**
 * Sizes and toppings for one item. Field enforces the same rules again on
 * checkout; asking here just keeps a guest from finding out at the end.
 */
function ChoiceSheet({ item, selections, onCancel, onAdd, disabled, returnFocusTo }: ChoiceSheetProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current
    element?.showModal()
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { element?.close(); document.body.style.overflow = overflow; requestAnimationFrame(() => returnFocusTo?.focus()) }
  }, [])
  const [variantId, setVariantId] = useState<string | null>(
    selections.variants.length === 1 ? selections.variants[0].id : null,
  )
  const [optionIds, setOptionIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)

  const chosenVariant = selections.variants.find((variant) => variant.id === variantId) ?? null
  const chosenOptions = selections.optionGroups
    .flatMap((group) => group.options)
    .filter((option) => optionIds.includes(option.id))
  const unitPrice = Math.max(
    0,
    item.price +
      (chosenVariant?.priceDelta ?? 0) +
      chosenOptions.reduce((sum, option) => sum + option.priceDelta, 0),
  )

  const confirm = () => {
    const problem = selectionError(selections, { variantId, optionIds })
    if (problem) {
      setError(problem)
      return
    }
    onAdd({ variantId, optionIds })
  }

  return (
    <dialog ref={dialog} className="choice-dialog" aria-labelledby="choice-title" onCancel={event => { event.preventDefault(); onCancel() }} onClick={event => { if (event.target === event.currentTarget) onCancel() }}>
      <section
        className="choice-sheet"
        onClick={(event) => event.stopPropagation()}
      >
        <header>
          <button type="button" className="choice-close" aria-label="選択を閉じる" onClick={onCancel}>×</button>
          <h2 id="choice-title">{item.name}</h2>
          {item.description && <p>{item.description}</p>}
        </header>

        {error && <p className="form-error" role="alert">{error}</p>}

        {selections.variants.length > 0 && (
          <div className="choice-group" role="radiogroup" aria-labelledby={`choice-variant-${item.id}`}>
            <h3 id={`choice-variant-${item.id}`}>
              サイズ・種類 <small>必須</small>
            </h3>
            <ul className="choice-list">
              {selections.variants.map((variant) => (
                <li key={variant.id}>
                  <label className={variantId === variant.id ? 'is-chosen' : ''}>
                    <input
                      type="radio"
                      name={`variant-${item.id}`}
                      checked={variantId === variant.id}
                      onChange={() => {
                        setVariantId(variant.id)
                        setError(null)
                      }}
                    />
                    <span>{variant.name}</span>
                    <strong>{formatDelta(variant.priceDelta)}</strong>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        )}

        {selections.optionGroups.map((group) => (
          <div className="choice-group" key={group.id} role="group" aria-labelledby={`choice-group-${group.id}`}>
            <h3 id={`choice-group-${group.id}`}>
              {group.name}{' '}
              <small>
                {group.required ? '必須' : '任意'}
                {group.selectionType === 'multiple' && group.maxSelect > 0
                  ? ` · ${group.maxSelect}つまで`
                  : ''}
              </small>
            </h3>
            <ul className="choice-list">
              {group.options.map((option) => {
                const chosen = optionIds.includes(option.id)
                return (
                  <li key={option.id}>
                    <label className={chosen ? 'is-chosen' : ''}>
                      <input
                        type={group.selectionType === 'single' ? 'radio' : 'checkbox'}
                        name={`group-${group.id}`}
                        checked={chosen}
                        onChange={() => {
                          setOptionIds((current) => toggleOption(selections, current, option.id))
                          setError(null)
                        }}
                      />
                      <span>{option.name}</span>
                      <strong>{formatDelta(option.priceDelta)}</strong>
                    </label>
                  </li>
                )
              })}
            </ul>
          </div>
        ))}

        <div className="choice-actions">
          <button type="button" className="button button-secondary" onClick={onCancel}>
            やめる
          </button>
          <button type="button" className="button button-primary" disabled={disabled} onClick={confirm}>
            {formatYen(unitPrice)} で追加する
          </button>
        </div>
      </section>
    </dialog>
  )
}

type PaymentMethod = 'in_store' | 'online'

interface ConfirmStepProps {
  paymentMethod: PaymentMethod
  paymentDisabled: boolean
  onPaymentMethodChange: (method: PaymentMethod) => void
  pricingReady: boolean
  allowPendingRetry: boolean
  editsDisabled: boolean
  lines: PricedLine[]
  total: number
  customerName: string
  busy: boolean
  error: string | null
  onCustomerNameChange: (value: string) => void
  onQuantityChange: (key: string, delta: number) => void
  onRemove: (key: string) => void
  onNoteChange: (key: string, note: string) => void
  onBack: () => void
  onSubmit: () => void
}

function ConfirmStep({
  paymentMethod,
  paymentDisabled,
  onPaymentMethodChange,
  pricingReady,
  allowPendingRetry,
  editsDisabled,
  lines,
  total,
  customerName,
  busy,
  error,
  onCustomerNameChange,
  onQuantityChange,
  onNoteChange,
  onRemove,
  onBack,
  onSubmit,
}: ConfirmStepProps) {
  if (lines.length === 0) return <section className="empty-cart" aria-labelledby="empty-cart-title">
    <h1 id="empty-cart-title">カートは空です</h1>
    <p>メニューに戻って、お好きな商品を選んでください。</p>
    <button type="button" className="button button-primary" disabled={busy} onClick={onBack}>メニューに戻る</button>
  </section>
  return (
    <section aria-labelledby="confirm-title">
      <div className="step-heading">
        <div>
          <p className="eyebrow">Confirm</p>
          <h1 id="confirm-title">注文内容を確認</h1>
        </div>
        <p className="step-hint">{paymentMethod === 'online' ? '注文のあとにオンライン決済へ進みます' : 'お会計はカウンターでお願いします'}</p>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <ul className="confirm-list">
        {lines.map((line) => {
          const choices = describeChoices(line)
          const label = choices ? `${line.item.name}（${choices}）` : line.item.name
          return (
            <li key={line.key}>
              <span className="line-title">
                {line.item.name}
                {line.item.orderable === false && <small role="status">売切れです。カートから削除してください。</small>}
                {choices && <small className="line-choices">{choices}</small>}
              </span>
              <div className="quantity-control" aria-label={`${label}の数量`}>
                <button
                  type="button"
                  aria-label={`${label}を1つ減らす`}
                  disabled={busy || editsDisabled}
                  onClick={() => onQuantityChange(line.key, -1)}
                >
                  −
                </button>
                <output aria-live="polite">{line.line.quantity}</output>
                <button
                  type="button"
                  aria-label={`${label}を1つ追加`}
                  disabled={busy || editsDisabled || line.item.orderable === false || line.line.quantity >= 99}
                  onClick={() => onQuantityChange(line.key, 1)}
                >
                  ＋
                </button>
              </div>
              <strong>{line.item.orderable === false ? '販売不可' : pricingReady ? formatYen(line.amount) : '確認中'}</strong>
              <button className="remove-line" type="button" disabled={busy || editsDisabled} aria-label={`${label}をカートから削除`} onClick={() => onRemove(line.key)}>削除</button>
              <label className="confirm-note">
                <SharedNote
                  label={`${label}の備考`}
                  value={line.line.note}
                  disabled={busy || editsDisabled}
                  onSave={note => onNoteChange(line.key, note)}
                />
              </label>
            </li>
          )
        })}
      </ul>
      <div className="total-row"><span>合計</span><strong>{lines.some(line => line.item.orderable === false) ? '確認できません' : pricingReady ? formatYen(total) : '確認中'}</strong></div>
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
      <label className="field-label" htmlFor="payment-method">
        お支払い方法
        <select
          id="payment-method"
          value={paymentMethod}
          disabled={paymentDisabled}
          onChange={(event) => onPaymentMethodChange(event.currentTarget.value as PaymentMethod)}
        >
          <option value="in_store">店頭でお支払い</option>
          <option value="online">オンライン決済</option>
        </select>
      </label>
      <div className="form-actions">
        <button type="button" className="button button-secondary" disabled={busy} onClick={onBack}>
          メニューに戻る
        </button>
        <button
          type="button"
          className="button button-primary button-large"
          disabled={busy || !pricingReady || lines.length === 0 || (!allowPendingRetry && lines.some(line => line.item.orderable === false))}
          onClick={onSubmit}
        >
          {busy ? '送信しています…' : 'この内容で注文する'}
        </button>
      </div>
    </section>
  )
}

function SharedNote({ label, value, disabled, onSave }: { label: string; value: string; disabled: boolean; onSave: (value: string) => void }) {
  const [draft, setDraft] = useState(value)
  const focused = useRef(false)
  const original = useRef(value)
  const [conflict, setConflict] = useState(false)
  useEffect(() => { if (!focused.current) setDraft(value) }, [value])
  return <><textarea aria-label={label} maxLength={MAX_NOTE_LENGTH} rows={1}
    value={draft} disabled={disabled} placeholder="備考（例: 氷少なめ）"
    onFocus={() => { focused.current = true; original.current = value; setConflict(false) }}
    onChange={event => setDraft(event.currentTarget.value)}
    onBlur={() => {
      focused.current = false
      if (value !== original.current && draft !== value) { setConflict(true); setDraft(value); return }
      if (draft !== value) onSave(draft)
    }} />{conflict && <small role="alert">他の方が備考を変更しました。最新の内容を確認して入力し直してください。</small>}</>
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
  const pieces = order.items.reduce((sum, item) => sum + item.quantity, 0)
  return (
    <section className="complete-card" aria-labelledby="complete-title" aria-live="polite">
      <span className="complete-mark" aria-hidden="true">✓</span>
      <p className="eyebrow">Order received</p>
      <h1 id="complete-title">ご注文を受け付けました</h1>
      <OrderNumber orderNumber={order.orderNumber} />
      {order.checkoutUrl && order.paymentStatus !== 'paid' && <a className="button button-primary" href={order.checkoutUrl} rel="noreferrer">オンライン決済に進む</a>}
      {order.status === 'pending' && !order.checkoutUrl && <p role="alert">決済の準備が完了していません。再注文せず、スタッフに注文番号をお伝えください。</p>}
      <p className="complete-copy">{order.paymentStatus === 'paid' ? 'お支払いを確認しました。' : order.checkoutUrl || order.status === 'pending' ? 'オンライン決済の完了後に調理を開始します。' : 'お会計はカウンターでお願いします。'}できあがりましたらお呼びします。</p>
      <ul className="confirm-list">
        {order.items.map((item, index) => {
          const choices = [item.variantName, ...item.options].filter(Boolean).join(' / ')
          return (
            <li key={`${item.productId}-${index}`}>
              <span>
                {item.name} × {item.quantity}
                {choices && <small className="line-choices">{choices}</small>}
                {item.note && <small className="line-note">備考: {item.note}</small>}
              </span>
              <strong>{formatYen(item.amount)}</strong>
            </li>
          )
        })}
      </ul>
      <dl className="order-total-details">
        <div><dt>点数</dt><dd>{pieces}点</dd></div>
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
