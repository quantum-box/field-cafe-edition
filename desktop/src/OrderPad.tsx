import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { matchesSearch } from './searchText'
import MenuProductImage from './MenuProductImage'
import { selectedOrderDesign, useOrderAppearance } from './orderAppearance'
import './orderAppearance.css'
import { describeOrderError } from './orderErrors'
import { GUEST_AGE_BANDS, GUEST_GENDERS, changeGuest, describeGuests, guestTotal, tallyKey, toGuestCounts, type GuestTally } from './guestCounts'
import {
  HttpApiError,
  fetchMenu,
  fetchMenuItems,
  getProductAvailability,
  fetchReceptionPage,
  type ReceptionRecord,
  type VisitType,
  fetchProductSelections,
  placeOrder,
  type Menu,
  type MenuEntry,
  type Order,
  type OrderChannel,
  type ProductSelections,
} from './api'

const VISIT_TYPES: { id: VisitType; label: string }[] = [
  { id: 'new', label: '新規' },
  { id: 'repeat', label: '既存（来店あり）' },
]
import {
  cartCount,
  cartLines,
  changeLineQuantity,
  changeQuantity,
  describeChoices,
  formatDelta,
  hasChoices,
  orderLines,
  productQuantity,
  removeOneOfProduct,
  selectionError,
  setLineNote,
  toggleOption,
  MAX_NOTE_LENGTH,
  type Cart,
  type SelectionsByProduct,
} from './cart'
import { currentSessionId, restoreSession, startNewSession } from './session'
import { clearOrderDraft, hasDraftContent, loadOrderDraft, saveOrderDraft } from './orderDraft'
import { useCurrentStore } from './auth/useCurrentStore'

const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

interface OrderPadProps {
  /** `self` is a guest on their own phone; `staff` is the counter keying it in. */
  channel: OrderChannel
}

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
  const store = useCurrentStore()
  // リロードやタブを閉じても入力中の注文が消えないよう、端末に下書きを残す。
  const [restored] = useState(() => {
    const draft = loadOrderDraft(store?.id, channel)
    if (!draft || !hasDraftContent(draft)) return null
    restoreSession(draft.sessionId)
    return draft
  })
  const [restoredNotice, setRestoredNotice] = useState(restored !== null)
  const [cart, setCart] = useState<Cart>(restored?.cart ?? {})
  const cartRef = useRef(cart)
  cartRef.current = cart
  // 戻した下書きの選択肢（サイズ・トッピングの差額）は表示用の控えでしかない。
  // メニュー管理で差額が変わっていることがあるので、読み直すまで注文させない。
  const [selectionsChecked, setSelectionsChecked] = useState(restored === null)
  const [tableNumber, setTableNumber] = useState(restored?.tableNumber ?? '')
  const [fulfillmentMethod, setFulfillmentMethod] = useState<'dine_in' | 'pickup'>(restored?.fulfillmentMethod ?? 'dine_in')
  const [customerName, setCustomerName] = useState(restored?.customerName ?? '')
  const [guests, setGuests] = useState<GuestTally>(restored?.guests ?? {})
  const [visitType, setVisitType] = useState<VisitType | null>(restored?.visitType ?? null)
  const [receptions, setReceptions] = useState<ReceptionRecord[]>(restored?.reception ? [restored.reception] : [])
  const [selectedReceptionId, setSelectedReceptionId] = useState<number | null>(restored?.reception?.receptionId ?? null)
  const [applyMealVoucher, setApplyMealVoucher] = useState(restored?.applyMealVoucher ?? true)
  const [receptionsLoaded, setReceptionsLoaded] = useState(restored?.reception != null)
  const [receptionQuery, setReceptionQuery] = useState('')
  const [receptionsHaveMore, setReceptionsHaveMore] = useState(false)
  const [receptionsError, setReceptionsError] = useState<string | null>(null)
  const [receptionsLoading, setReceptionsLoading] = useState(false)
  const receptionVersion = useRef(0)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [placed, setPlaced] = useState<Order | null>(null)
  // Choices are read the first time an item is tapped and kept: the menu is
  // one request, and most items have nothing to ask.
  const [selections, setSelections] = useState<SelectionsByProduct>(restored?.selections ?? {})
  const [choosing, setChoosing] = useState<MenuEntry | null>(null)
  const [loadingChoices, setLoadingChoices] = useState<string | null>(null)
  const [soldOutIds, setSoldOutIds] = useState<Set<string>>(new Set())
  const menuVersion = useRef(0)
  const productNames = useRef<Record<string, string>>({})
  // Field の注文用カタログはカテゴリを持たないことがある。メニュー管理のカテゴリを
  // 商品ごとに引いておき、見出しに使う。
  const [imageUrlsByProduct, setImageUrlsByProduct] = useState<Record<string, string[]>>({})
  const [categoryByProduct, setCategoryByProduct] = useState<Record<string, string>>({})
  const [query, setQuery] = useState('')
  const [appearance] = useOrderAppearance()
  const [category, setCategory] = useState<string | null>(null)
  const [activeGroup, setActiveGroup] = useState<string | null>(null)
  const summaryRef = useRef<HTMLElement>(null)
  // スタッフの入力は「席・お客さま → メニュー → 確認」の3段階に分ける。
  // お客さまの画面は「メニュー → 確認」の2段階。
  const stepped = channel === 'staff'
  const [step, setStep] = useState<'guest' | 'menu' | 'confirm'>(() =>
    channel === 'staff' ? restored?.step ?? 'guest' : restored?.step === 'confirm' ? 'confirm' : 'menu',
  )

  useEffect(() => {
    if (placed) return
    const draft = {
      sessionId: currentSessionId(),
      cart,
      selections: Object.fromEntries(
        Object.values(cart).map((line) => [line.productId, selections[line.productId]]),
      ),
      step,
      fulfillmentMethod,
      tableNumber,
      customerName,
      reception: receptions.find((entry) => entry.receptionId === selectedReceptionId) ?? null,
      applyMealVoucher,
      guests,
      visitType,
    }
    if (hasDraftContent(draft)) saveOrderDraft(store?.id, channel, draft)
    else clearOrderDraft(store?.id, channel)
  }, [cart, selections, step, fulfillmentMethod, tableNumber, customerName, receptions, selectedReceptionId, applyMealVoucher, guests, visitType, placed, store?.id, channel])

  const discardDraft = () => {
    clearOrderDraft(store?.id, channel)
    setCart({})
    setTableNumber('')
    setCustomerName('')
    setFulfillmentMethod('dine_in')
    setGuests({})
    setVisitType(null)
    setSelectedReceptionId(null); setReceptions([]); setReceptionsLoaded(false); setApplyMealVoucher(true)
    setSelections({})
    setSelectionsChecked(true)
    setStep(channel === 'staff' ? 'guest' : 'menu')
    setRestoredNotice(false)
    startNewSession()
  }
  const goTo = (next: 'guest' | 'menu' | 'confirm') => {
    setStep(next)
    window.scrollTo?.({ top: 0 })
  }

  useEffect(() => {
    if (step === 'confirm') summaryRef.current?.focus({ preventScroll: true })
  }, [step])

  const loadMenu = useCallback(async (signal?: AbortSignal) => {
    const version = ++menuVersion.current
    setMenuError(null)
    try {
      const next = await fetchMenu(signal)
      const states: { id: string; soldOut: boolean }[] = []
      for (let start = 0; start < next.items.length; start += 8) {
        const batch = next.items.slice(start, start + 8)
        states.push(...await Promise.all(batch.map(async item => ({ id: item.id, ...(await getProductAvailability(item.id)) }))))
        if (signal?.aborted || version !== menuVersion.current) return
      }
      if (signal?.aborted || version !== menuVersion.current) return
      for (const item of next.items) productNames.current[item.id] = item.name
      // スタッフが付けた「売切れ」と、Field が在庫0と言う「在庫切れ」のどちらも選べなくする。
      setSoldOutIds(new Set([
        ...states.filter(item => item.soldOut).map(item => item.id),
        ...next.items.filter(item => item.orderable === false).map(item => item.id),
      ]))
      setMenu(next)
      const inCart = [...new Set(Object.values(cartRef.current).map((line) => line.productId))]
      if (inCart.length > 0) {
        try {
          const fresh = await Promise.all(inCart.map(async (id) => [id, await fetchProductSelections(id)] as const))
          if (signal?.aborted || version !== menuVersion.current) return
          setSelections((current) => ({ ...current, ...Object.fromEntries(fresh) }))
          setSelectionsChecked(true)
        } catch {
          if (signal?.aborted || version !== menuVersion.current) return
          setMenuError('選んだ商品の最新の価格を確認できませんでした。メニューを再読み込みしてから注文してください。')
        }
      } else {
        setSelectionsChecked(true)
      }
      try {
        const admin = await fetchMenuItems(signal)
        if (signal?.aborted || version !== menuVersion.current) return
        const byProduct: Record<string, string> = {}
        const images: Record<string, string[]> = {}
        for (const entry of admin) {
          if (entry.storefrontProductId && entry.imageUrls?.length) images[entry.storefrontProductId] = entry.imageUrls
          const name = entry.category?.trim()
          if (entry.storefrontProductId && name) byProduct[entry.storefrontProductId] = name
        }
        setCategoryByProduct(byProduct)
        setImageUrlsByProduct(images)
      } catch {
        // カテゴリが引けなくても注文はできる。見出しが「その他」にまとまるだけ。
      }
    } catch (error) {
      if (signal?.aborted || version !== menuVersion.current) return
      setMenu(null)
      setMenuError(error instanceof Error ? error.message : 'メニューを取得できませんでした')
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void loadMenu(controller.signal)
    return () => { controller.abort(); menuVersion.current++ }
  }, [loadMenu])

  // 別の画面から戻ったときに読み直す。メニュー管理で公開・売切れを変えても、
  // 「メニューを更新」を押さずに反映される。
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') void loadMenu()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [loadMenu])

  // 店舗や入口が変わったら受付の選択を捨てる。最初の描画では、下書きから
  // 戻した受付を消さないよう何もしない。
  const receptionScope = useRef(`${store?.id}:${channel}`)
  useEffect(() => {
    const scope = `${store?.id}:${channel}`
    if (scope === receptionScope.current) return
    receptionScope.current = scope
    receptionVersion.current++
    setReceptions([]); setSelectedReceptionId(null); setReceptionsLoaded(false); setReceptionsHaveMore(false); setReceptionQuery(''); setReceptionsError(null); setReceptionsLoading(false)
  }, [store?.id, channel])

  const loadReceptions = async (more = false) => {
    const version = ++receptionVersion.current
    setReceptionsLoading(true); setReceptionsError(null)
    if (!more) setSelectedReceptionId(null)
    const last = more ? receptions.at(-1) : undefined
    try {
      const result = await fetchReceptionPage({ limit: 50, query: receptionQuery.trim() || undefined, ...(last ? { beforeReceivedAt: last.receivedAt, beforeId: last.receptionId } : {}) })
      if (version === receptionVersion.current) { setReceptions(current => more ? [...current, ...result.receptions.filter(item => !current.some(existing => existing.receptionId === item.receptionId))] : result.receptions); setReceptionsHaveMore(result.hasMore); setReceptionsLoaded(true) }
    } catch (error) {
      if (version === receptionVersion.current) setReceptionsError(error instanceof Error ? error.message : '受付を読み込めませんでした')
    } finally { if (version === receptionVersion.current) setReceptionsLoading(false) }
  }

  const items = menu?.items ?? []
  const menuGroups = useMemo(() => groupByCategory(menu, categoryByProduct), [menu, categoryByProduct])
  const grouped = useMemo(() => {
    const terms = query.trim().split(/\s+/).filter(Boolean)
    return menuGroups
      .map(group => ({
        ...group,
        items: group.items.filter(item => terms.every(term => matchesSearch(term, item.name, item.description, group.name))),
      }))
      .filter(group => group.items.length > 0)
  }, [menuGroups, query])

  // スクロール位置に合わせて、いま見ているカテゴリのチップを光らせる。見出しが
  // 貼り付いた帯（約130px）の下を越えた最後のカテゴリを「いま見ている」とする。
  useEffect(() => {
    const update = () => {
      const sections = [...document.querySelectorAll<HTMLElement>('[data-order-group]')]
      const passed = sections.filter((section) => section.getBoundingClientRect().top <= 140)
      const current = passed.at(-1) ?? sections[0]
      if (current) setActiveGroup(current.getAttribute('data-order-group'))
    }
    update()
    window.addEventListener('scroll', update, { passive: true })
    return () => window.removeEventListener('scroll', update)
  }, [grouped])

  const jumpTo = (id: string) => {
    setActiveGroup(id)
    document.querySelector<HTMLElement>(`[data-order-group="${CSS.escape(id)}"]`)?.scrollIntoView?.({ block: 'start' })
  }
  const visibleGroups = channel === 'self' && category !== null
    ? grouped.filter(group => group.id === category) : grouped
  const resultCount = visibleGroups.reduce((sum, group) => sum + group.items.length, 0)
  const clearFilters = () => { setQuery(''); setCategory(null) }
  const lines = useMemo(() => cartLines(cart, items, selections), [cart, items, selections])
  // カートに入れたあとで在庫切れ・売切れになった商品。注文前に外してもらう。
  const unavailableLines = lines.filter((line) => soldOutIds.has(line.line.productId))
  const missingLines = menu ? Object.entries(cart).filter(([, line]) => !items.some(item => item.id === line.productId)) : []
  const selectedReception = receptions.find(reception => reception.receptionId === selectedReceptionId)
  const total = lines.reduce((sum, line) => sum + line.amount, 0)
  const count = cartCount(cart)

  const updateCart = (change: (current: Cart) => Cart) => {
    setCart(change)
    setSubmitError(null)
  }

  /** "+" on the list: an item with choices opens the sheet, a plain one goes straight in. */
  const addProduct = async (item: MenuEntry) => {
    if (soldOutIds.has(item.id)) return
    setLoadingChoices(item.id)
    try {
      const availability = await getProductAvailability(item.id)
      if (availability.soldOut) {
        setSoldOutIds(current => new Set(current).add(item.id))
        setSubmitError(`${item.name}は売切れになりました。`)
        return
      }
      let choices = selections[item.id]
      if (!choices) {
        choices = await fetchProductSelections(item.id)
        setSelections((current) => ({ ...current, [item.id]: choices }))
      }
      if (hasChoices(choices)) {
        setChoosing(item)
        return
      }
      updateCart((current) => changeLineQuantity(current, item.id, 1))
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : '商品の販売状況を確認できませんでした')
    } finally {
      setLoadingChoices(null)
    }
  }

  const submit = async () => {
    if (submitting) return
    if (missingLines.length > 0) {
      setSubmitError('販売が終了した商品を注文内容から削除してください。')
      return
    }
    if (lines.length === 0) {
      setSubmitError('商品を選んでください。')
      return
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      try {
        const checks = await Promise.all([...new Set(lines.map(line => line.line.productId))].map(getProductAvailability))
        if (checks.some(item => item.soldOut)) {
          setSubmitError('売切れになった商品があります。メニューを更新して注文内容を確認してください。')
          await loadMenu()
          return
        }
      } catch {
        setSubmitError('商品の販売状況を確認できません。メニューを更新してからお試しください。')
        return
      }
      const order = await placeOrder({
        sessionId: currentSessionId(),
        channel,
        fulfillmentMethod: channel === 'staff' ? fulfillmentMethod : 'pickup',
        tableNumber: channel === 'staff' && fulfillmentMethod === 'pickup' ? undefined : tableNumber.trim() || undefined,
        customerName: customerName.trim() || undefined,
        ...(channel === 'staff' && selectedReceptionId !== null ? { confirmedReceptionId: selectedReceptionId, applyMealVoucher } : {}),
        items: orderLines(cart),
        ...(channel === 'staff' && guestTotal(guests) > 0 ? { guestCounts: toGuestCounts(guests) } : {}),
        ...(channel === 'staff' && visitType ? { visitType } : {}),
      })
      setPlaced(order)
      setCart({})
      clearOrderDraft(store?.id, channel)
      setRestoredNotice(false)
    } catch (error) {
      // The selection stays put so the guest can retry without rebuilding it.
      setSubmitError(describeOrderError(error, productNames.current))
      // 在庫0の商品は、その場で売切れとして扱い、＋を押せなくする。
      if (error instanceof HttpApiError && error.code === 'out_of_stock' && error.stock?.productId && error.stock.available <= 0) {
        const productId = error.stock.productId
        setSoldOutIds((current) => new Set(current).add(productId))
      }
    } finally {
      setSubmitting(false)
    }
  }

  const startNextOrder = () => {
    clearFilters()
    startNewSession()
    setPlaced(null)
    setStep(channel === 'staff' ? 'guest' : 'menu')
    setTableNumber('')
    setCustomerName('')
    setGuests({})
    setVisitType(null)
    setSelectedReceptionId(null); setReceptions([]); setReceptionsLoaded(false); setReceptionsHaveMore(false); setReceptionQuery(''); setReceptionsError(null)
    setSubmitError(null)
    void loadMenu()
  }

  const guestFields = (
        <div className="field-grid order-fields">
            {channel === 'staff' && <label className="field"><span>受け渡し方法</span>
              <select value={fulfillmentMethod} onChange={(event) => setFulfillmentMethod(event.target.value === 'pickup' ? 'pickup' : 'dine_in')}>
                <option value="dine_in">店内</option><option value="pickup">持ち帰り</option>
              </select>
            </label>}
            {(channel !== 'staff' || fulfillmentMethod === 'dine_in') && <label className="field">
              <span>
                テーブル番号 <em>任意</em>
              </span>
              <input
                inputMode="numeric"
                value={tableNumber}
                onChange={(event) => setTableNumber(event.target.value)}
                placeholder="12"
              />
            </label>}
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
  )

  // 来店区分: はじめてか、来たことがあるか。もう一度押すと「入力なし」に戻る。
  const visitPicker = (
    <fieldset className="guest-counts visit-type">
      <legend>
        来店区分 <em>任意</em>
      </legend>
      {VISIT_TYPES.map((entry) => (
        <button
          key={entry.id}
          type="button"
          aria-pressed={visitType === entry.id}
          className={visitType === entry.id ? 'is-selected' : ''}
          onClick={() => setVisitType((current) => (current === entry.id ? null : entry.id))}
        >
          {entry.label}
        </button>
      ))}
    </fieldset>
  )

  // 客層: 年齢層ごとに男性・女性の人数を＋−で入れる。すべて任意。
  const guestPicker = (
    <fieldset className="guest-counts">
      <legend>
        客層 <em>任意</em>
        {guestTotal(guests) > 0 && <strong>{describeGuests(guests)}</strong>}
      </legend>
      <table>
        <thead>
          <tr>
            <th scope="col">年齢層</th>
            {GUEST_GENDERS.map((gender) => <th key={gender.id} scope="col">{gender.label}</th>)}
          </tr>
        </thead>
        <tbody>
          {GUEST_AGE_BANDS.map((band) => (
            <tr key={band.id}>
              <th scope="row">{band.label}</th>
              {GUEST_GENDERS.map((gender) => {
                const count = guests[tallyKey(gender.id, band.id)] ?? 0
                const label = `${band.label}の${gender.label}`
                return (
                  <td key={gender.id}>
                    <span className="guest-stepper">
                      <button type="button" aria-label={`${label}を1人減らす`} disabled={count === 0} onClick={() => setGuests((current) => changeGuest(current, gender.id, band.id, -1))}>−</button>
                      <span aria-label={`${label}の人数`}>{count}</span>
                      <button type="button" aria-label={`${label}を1人増やす`} onClick={() => setGuests((current) => changeGuest(current, gender.id, band.id, 1))}>＋</button>
                    </span>
                  </td>
                )
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </fieldset>
  )

  const receptionPicker = (
  <section aria-label="受付顧客の確認">
            <label>受付の名前・電話番号・受付番号で検索<input value={receptionQuery} maxLength={100} onChange={event => { receptionVersion.current++; setReceptionQuery(event.target.value); setReceptions([]); setSelectedReceptionId(null); setReceptionsLoaded(false); setReceptionsHaveMore(false); setReceptionsError(null); setReceptionsLoading(false) }} /></label>
            <button type="button" onClick={() => void loadReceptions()} disabled={receptionsLoading}>{receptionsLoading ? '受付を確認しています…' : '受付済みのお客さまを選ぶ'}</button>
            {receptionsError && <p role="alert">{receptionsError}</p>}
            {receptionsLoaded && <label>受付を確認して選択（任意）<select value={selectedReceptionId ?? ''} onChange={event => { setSelectedReceptionId(event.target.value ? Number(event.target.value) : null); setApplyMealVoucher(true) }}>
              <option value="">顧客を紐付けない</option>
              {receptions.map(reception => <option key={reception.receptionId} value={reception.receptionId}>{reception.receptionNumber} · {reception.businessDate} · {reception.customer.name} · {reception.customer.phone} · {reception.dogs.map(dog => dog.name).join('、')}</option>)}
            </select></label>}
            {selectedReception && (selectedReception.mealVoucherUsed
              ? <p role="status">この受付の飲食割引券は使用済みです。</p>
              : <label><input type="checkbox" checked={applyMealVoucher} onChange={event => setApplyMealVoucher(event.target.checked)} /> 飲食割引券を使う（注文額まで値引き）</label>)}
            {receptionsLoaded && receptions.length === 0 && <p>該当する受付がありません。</p>}
            {receptionsHaveMore && <button type="button" disabled={receptionsLoading} onClick={() => void loadReceptions(true)}>さらに受付を表示</button>}
          </section>
  )

  const guestSummary = [
    fulfillmentMethod === 'pickup' ? '持ち帰り' : '店内',
    fulfillmentMethod === 'dine_in' && tableNumber.trim() ? `テーブル ${tableNumber.trim()}` : null,
    customerName.trim() ? `${customerName.trim()} さま` : null,
    describeGuests(guests) || null,
    visitType === 'new' ? '新規' : visitType === 'repeat' ? '既存' : null,
    selectedReception ? `受付 ${selectedReception.receptionNumber}` : null,
  ].filter(Boolean).join(' · ')

  if (placed) {
    return (
      <section className="order-done" aria-live="polite">
        <span className="complete-stamp">受付済</span>
        <p>Order number</p>
        <strong>{placed.orderNumber || '注文番号を取得できません'}</strong>
        <p className="complete-message">
          ご注文を受け付けました。お会計はカウンターでお願いします。
          <br />
          できあがりましたらお呼びします。
        </p>
        {placed.customerLinkStatus === 'unconfirmed' && <p role="alert">注文は受け付けましたが、顧客との紐付けを確認できませんでした。再注文せず、Field で注文を確認してください。</p>}
        {placed.mealVoucherStatus === 'used' && <p role="status">この受付の飲食割引券は使用済みのため、値引きしていません。</p>}
        {placed.mealVoucherStatus === 'expired' && <p role="status">飲食割引券は受付当日のみ使えるため、値引きしていません。</p>}
        <dl>
          <div>
            <dt>点数</dt>
            <dd>{placed.items.reduce((sum, item) => sum + item.quantity, 0)}点</dd>
          </div>
          {(placed.discountAmount ?? 0) > 0 && (
            <div>
              <dt>飲食割引券</dt>
              <dd>−{formatYen(placed.discountAmount ?? 0)}</dd>
            </div>
          )}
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
    <div className={`order-pad${stepped ? '' : ' mobile-order'}${!stepped && step === 'confirm' ? ' is-confirming' : ''}`} data-layout={appearance.layout} data-palette={appearance.palette} data-design={selectedOrderDesign(appearance) ?? 'custom'}>
      <section className="page-intro">
        <div>
          <p className="section-code">{channel === 'staff' ? 'Staff order entry' : 'Mobile order'}</p>
          <h1>{channel === 'staff' ? '注文を入力する' : step === 'confirm' ? '注文内容の確認' : 'ご注文'}</h1>
        </div>
        <p>
          {channel === 'staff'
            ? 'お客さまから伺った内容を入力します。お会計はカウンターです。'
            : 'お会計はカウンターでお願いします。'}
        </p>

      </section>

      {restoredNotice && (
        <p className="order-restored" role="status">
          前回の入力途中の注文を戻しました。
          <button type="button" onClick={() => setRestoredNotice(false)}>このまま続ける</button>
          <button type="button" onClick={discardDraft}>破棄して最初から</button>
        </p>
      )}

      {stepped && (
        <ol className="order-steps" aria-label="注文の手順">
          {([['guest', '席・お客さま'], ['menu', 'メニュー'], ['confirm', '確認']] as const).map(([key, label], index) => (
            <li key={key} aria-current={step === key ? 'step' : undefined}>
              <button type="button" onClick={() => goTo(key)} disabled={key === 'confirm' && lines.length === 0}>
                {index + 1}. {label}
              </button>
            </li>
          ))}
        </ol>
      )}

      {stepped && step === 'guest' && (
        <section className="order-guest-step" aria-labelledby="order-guest-title">
          <h2 id="order-guest-title">席・お客さま <em>すべて任意</em></h2>
          {guestFields}
          {visitPicker}
          {guestPicker}
          {receptionPicker}
          <footer className="order-actions">
            <span />
            <button type="button" className="primary-button" onClick={() => goTo('menu')}>
              メニューを選ぶ <span aria-hidden="true">→</span>
            </button>
          </footer>
        </section>
      )}

      <div className="order-catalog">
      {menu && items.length > 0 && step === 'menu' && (
        <div className="order-browse">
          <div className="order-search-field">
          {!stepped && <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 5 5" /></svg>}
          <input
            type="search"
            className="menu-search"
            placeholder="商品名・キーワードで検索"
            aria-label="注文するメニューを検索"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query && <button type="button" className="order-search-clear" aria-label="検索をクリア" onClick={() => setQuery('')}>×</button>}
          </div>
          {menuGroups.length > 1 && (
            <nav className="order-category-nav" aria-label="カテゴリへ移動">
              {!stepped && <button type="button" aria-pressed={category === null} onClick={() => setCategory(null)}>すべて</button>}
              {menuGroups.map((group) => (
                <button
                  key={group.id}
                  type="button"
                  aria-current={stepped && activeGroup === group.id ? 'true' : undefined}
                  aria-pressed={!stepped ? category === group.id : undefined}
                  onClick={() => stepped ? jumpTo(group.id) : setCategory(group.id)}
                >
                  {group.name} <small>{group.items.length}</small>
                </button>
              ))}
            </nav>
          )}
        </div>
      )}
      {step === 'menu' && (<div className="order-products">
      {stepped && (
        <p className="order-guest-chip">
          {guestSummary} <button type="button" onClick={() => goTo('guest')}>変更</button>
        </p>
      )}

      {/* 商品を足すときの失敗（売切れ確認・選択肢の取得）も submitError に入る。
          確認画面だけに出すと、＋を押しても何も起きないように見える。 */}
      {submitError && (
        <div className={stepped ? 'step-error' : 'step-error order-feedback'} role="alert">
          {submitError}
          {!stepped && <button type="button" aria-label="エラーメッセージを閉じる" onClick={() => setSubmitError(null)}>×</button>}
        </div>
      )}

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

      {!stepped && (query.trim() || category) && <p className="order-result-count" role="status">{resultCount}品{query.trim() && ` · 「${query.trim()}」の検索結果`}{category && <button type="button" onClick={clearFilters}>条件をクリア</button>}</p>}
      {visibleGroups.map((group) => (
        <section className="menu-group" key={group.id} aria-labelledby={`group-${group.id}`} data-order-group={group.id}>
          <h2 id={`group-${group.id}`}>{group.name}</h2>
          <ul className="menu-list">
            {group.items.map((item) => {
              const quantity = productQuantity(cart, item.id)
              return (
                <li key={item.id} className={[quantity > 0 ? 'is-chosen' : '', soldOutIds.has(item.id) ? 'is-unavailable' : ''].join(' ').trim()}>
                  {stepped
                    ? item.imageUrls?.[0] && <img className="menu-product-image" src={item.imageUrls[0]} alt={item.name} loading="lazy" />
                    : <MenuProductImage src={item.imageUrls?.[0] ?? imageUrlsByProduct[item.id]?.[0]} name={item.name} />}

                  <div className="menu-item-body">
                    <strong>{item.name}</strong>
                    {item.description && <small>{item.description}</small>}
                    <em>{formatYen(item.price)}</em>
                    {soldOutIds.has(item.id) && <small role="status" className="menu-item-unavailable">{item.orderable === false ? '在庫切れ' : '売切れ'}</small>}
                  </div>
                  <div className={`menu-item-actions${quantity === 0 ? ' is-empty' : ''}`}>
                    {(stepped || quantity > 0) && <button
                      type="button"
                      aria-label={`${item.name} を1つ減らす`}
                      disabled={quantity === 0}
                      onClick={() => updateCart((current) => removeOneOfProduct(current, item.id))}
                    >
                      −
                    </button>}
                    <span className={!stepped && quantity === 0 ? 'sr-only' : undefined} aria-live="polite" aria-label={`${item.name} の数量`}>
                      {quantity}
                    </span>
                    <button
                      type="button"
                      aria-label={`${item.name} を1つ追加`}
                      disabled={soldOutIds.has(item.id) || loadingChoices === item.id}
                      onClick={() => void addProduct(item)}
                    >
                      {loadingChoices === item.id ? '…' : !stepped && quantity === 0 ? '＋ 追加' : '＋'}
                    </button>
                  </div>
                </li>
              )
            })}
          </ul>
        </section>
      ))}

      {menu && items.length > 0 && resultCount === 0 && (
        <div className="order-no-results">
          <strong>該当する商品がありません</strong>
          <p>キーワードを短くするか、カテゴリを変更してお探しください。</p>
          <button type="button" onClick={clearFilters}>すべてのメニューを見る</button>
        </div>
      )}

      {count > 0 && (
        <button
          type="button"
          className={`order-jump-bar${stepped ? ' is-stepped' : ''}`}
          onClick={() => goTo('confirm')}
        >
          <strong>{`${count}点 · ${formatYen(total)}`}</strong>
          <span>{stepped ? '確認へ →' : 'カートを確認 →'}</span>
        </button>
      )}
      </div>)}
      </div>

      {step === 'confirm' && (
      <section className="order-summary" aria-labelledby="order-summary-title" ref={summaryRef} tabIndex={-1}>
        {!stepped && <button type="button" className="back-button confirmation-back" onClick={() => goTo('menu')} disabled={submitting}>← メニューに戻る</button>}
        <div className="confirmation-heading">
          <h2 id="order-summary-title">ご注文内容</h2>
          {!stepped && <span>{count}点</span>}
        </div>
        {stepped && (
          <p className="order-guest-chip">
            {guestSummary} <button type="button" onClick={() => goTo('guest')}>変更</button>
          </p>
        )}
        {/* 戻した下書きの価格を確かめられなかったときも、確認画面で理由と再読み込みを出す。 */}
        {menuError && (
          <p className="step-error" role="alert">
            {menuError}{' '}
            <button type="button" className="retry-api" onClick={() => void loadMenu()}>
              メニューを再読み込み
            </button>
          </p>
        )}
        {unavailableLines.length > 0 && (
          <p className="step-error" role="alert">
            {unavailableLines.map((line) => `「${line.item.name}」`).join('')}は在庫切れ・売切れです。数量を0にしてから注文してください。
          </p>
        )}
        {missingLines.length > 0 && <div role="alert"><p>販売が終了した商品があります。削除してから注文してください。</p>
          {missingLines.map(([key, line]) => <p key={key}>{productNames.current[line.productId] ?? '販売終了した商品'} × {line.quantity} <button type="button" onClick={() => updateCart(current => { const next = { ...current }; delete next[key]; return next })}>この商品を削除</button></p>)}
        </div>}
        {lines.length === 0 && missingLines.length === 0 ? (
          <p className="order-empty">まだ選ばれていません。</p>
        ) : (
          <ul className="order-lines">
            {lines.map((line) => {
              const choices = describeChoices(line)
              const label = choices ? `${line.item.name}（${choices}）` : line.item.name
              const noteField = (
                  <input
                    className="order-line-note"
                    aria-label={`${label} の備考`}
                    maxLength={MAX_NOTE_LENGTH}
                    value={line.line.note}
                    placeholder="備考（例: 氷少なめ）"
                    onChange={(event) =>
                      updateCart((current) => setLineNote(current, line.key, event.target.value))
                    }
                  />
              )
              return (
                <li key={line.key}>
                  {!stepped && <MenuProductImage src={line.item.imageUrls?.[0] ?? imageUrlsByProduct[line.item.id]?.[0]} name={line.item.name} />}
                  <span className="order-line-title">
                    {line.item.name}
                    {choices && <small>{choices}</small>}
                    {!stepped && <small className="order-unit-price">{formatYen(line.unitPrice)} / 点</small>}
                  </span>
                  <span className="order-line-quantity">
                    <button
                      type="button"
                      aria-label={`ご注文内容の${label} を1つ減らす`}
                      onClick={() => updateCart((current) => changeQuantity(current, line.key, -1))}
                    >
                      −
                    </button>
                    <span aria-label="数量">{stepped ? '× ' : ''}{line.line.quantity}</span>
                    <button
                      type="button"
                      aria-label={`ご注文内容の${label} を1つ追加`}
                      disabled={soldOutIds.has(line.line.productId)}
                      onClick={() => updateCart((current) => changeQuantity(current, line.key, 1))}
                    >
                      ＋
                    </button>
                  </span>
                  <strong>{formatYen(line.amount)}</strong>
                  {stepped ? noteField : (
                    <details className="order-line-note-details">
                      <summary>{line.line.note ? `備考：${line.line.note}` : '備考を追加（任意）'}</summary>
                      {noteField}
                    </details>
                  )}
                </li>
              )
            })}
          </ul>
        )}

        {!stepped && <section className="confirmation-details" aria-labelledby="confirmation-details-title">
          <h2 id="confirmation-details-title">お受け取り情報</h2>
          {guestFields}
        </section>}


        {submitError && (
          <p className="step-error" role="alert">
            {submitError}
          </p>
        )}

        <footer className="order-actions">
          <div className="order-total">
            <span>{stepped ? `${count}点` : 'お支払い合計'}</span>
            <strong>{formatYen(total)}</strong>
          </div>
          <button
            type="button"
            className="primary-button"
            onClick={() => void submit()}
            disabled={submitting || !selectionsChecked || lines.length === 0 || missingLines.length > 0 || unavailableLines.length > 0}
          >
            {submitting ? '送信中…' : 'この内容で注文する'}
            <span aria-hidden="true">→</span>
          </button>
        </footer>
        {stepped && <button type="button" className="back-button" onClick={() => goTo('menu')} disabled={submitting}>
          ← メニューに戻る
        </button>}
      </section>
      )}

      {choosing && selections[choosing.id] && (
        <ChoiceSheet
          item={choosing}
          selections={selections[choosing.id] as ProductSelections}
          onCancel={() => setChoosing(null)}
          onAdd={(choice) => {
            updateCart((current) => changeLineQuantity(current, choosing.id, 1, choice))
            setChoosing(null)
          }}
        />
      )}
    </div>
  )
}

interface ChoiceSheetProps {
  item: MenuEntry
  selections: ProductSelections
  onCancel: () => void
  onAdd: (choice: { variantId: string | null; optionIds: string[] }) => void
}

/**
 * Sizes and toppings for one item. Field enforces the same rules again at
 * checkout; asking here spares the counter a rejected order.
 */
function ChoiceSheet({ item, selections, onCancel, onAdd }: ChoiceSheetProps) {
  const [variantId, setVariantId] = useState<string | null>(
    selections.variants.length === 1 ? selections.variants[0].id : null,
  )
  const [optionIds, setOptionIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)

  const variant = selections.variants.find((entry) => entry.id === variantId) ?? null
  const options = selections.optionGroups
    .flatMap((group) => group.options)
    .filter((option) => optionIds.includes(option.id))
  const unitPrice = Math.max(
    0,
    item.price + (variant?.priceDelta ?? 0) + options.reduce((sum, option) => sum + option.priceDelta, 0),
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
    <div className="choice-backdrop" role="presentation" onClick={onCancel}>
      <section
        className="choice-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="choice-title"
        onClick={(event) => event.stopPropagation()}
      >
        <header>
          <p className="section-code">Choose</p>
          <h2 id="choice-title">{item.name}</h2>
        </header>

        {error && (
          <p className="step-error" role="alert">
            {error}
          </p>
        )}

        {selections.variants.length > 0 && (
          <div className="choice-group" role="radiogroup" aria-labelledby={`variant-${item.id}`}>
            <h3 id={`variant-${item.id}`}>
              サイズ・種類 <small>必須</small>
            </h3>
            <ul className="choice-list">
              {selections.variants.map((entry) => (
                <li key={entry.id}>
                  <label className={variantId === entry.id ? 'is-chosen' : ''}>
                    <input
                      type="radio"
                      name={`variant-${item.id}`}
                      checked={variantId === entry.id}
                      onChange={() => {
                        setVariantId(entry.id)
                        setError(null)
                      }}
                    />
                    <span>{entry.name}</span>
                    <strong>{formatDelta(entry.priceDelta)}</strong>
                  </label>
                </li>
              ))}
            </ul>
          </div>
        )}

        {selections.optionGroups.map((group) => (
          <div className="choice-group" key={group.id} role="group" aria-labelledby={`group-${group.id}`}>
            <h3 id={`group-${group.id}`}>
              {group.name}{' '}
              <small>
                {group.required ? '必須' : '任意'}
                {group.selectionType === 'multiple' && group.maxSelect > 0 ? ` · ${group.maxSelect}つまで` : ''}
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

        <footer className="choice-actions">
          <button type="button" className="back-button" onClick={onCancel}>
            やめる
          </button>
          <button type="button" className="primary-button" onClick={confirm}>
            {formatYen(unitPrice)} で追加する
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
function groupByCategory(menu: Menu | null, categoryByProduct: Record<string, string> = {}): MenuGroup[] {
  if (!menu) return []

  const groups = menu.categories.map((category) => ({
    id: category.id,
    name: category.name,
    items: menu.items.filter((item) => item.categoryId === category.id),
  }))
  const known = new Set(menu.categories.map((category) => category.id))
  const uncategorised = menu.items.filter((item) => !item.categoryId || !known.has(item.categoryId))
  // Field にカテゴリが無い商品は、メニュー管理のカテゴリ名でまとめる（出てきた順）。
  const byName = new Map<string, MenuEntry[]>()
  const rest: MenuEntry[] = []
  for (const item of uncategorised) {
    const name = categoryByProduct[item.id]
    if (name) byName.set(name, [...(byName.get(name) ?? []), item])
    else rest.push(item)
  }
  for (const [name, entries] of byName) groups.push({ id: `admin:${name}`, name, items: entries })
  if (rest.length > 0) groups.push({ id: 'other', name: 'その他', items: rest })

  return groups.filter((group) => group.items.length > 0)
}

