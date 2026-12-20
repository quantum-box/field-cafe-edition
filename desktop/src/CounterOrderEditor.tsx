import { currentStore } from './auth/session'
import { readPending, savePending, clearPending } from './pendingOperation'
import { useEffect, useRef, useState } from 'react'
import {
  commandCounterOrder,
  getCounterOrder,
  HttpApiError,
  advanceOrder,
  listPhysicalOrderStores,
  type CounterAction,
  type CounterCommand,
  type CounterOrder,
  type PhysicalOrderStore,
} from './api'
/** Field の操作履歴に残す、理由を書かなかった訂正の理由。 */
const AMEND_REASON = '注文内容の訂正'
/** 値引きの理由を書かなかったときに送る理由。Field は理由を必ず求める。 */
const DISCOUNT_REASON = '値引き'
const yen = (n: number) => `${(n / 1_000_000).toLocaleString('ja-JP')}円`
/** Field が値引きを断ったときの英語の文を、店頭で分かる言葉にする。知らない文はそのまま出す。 */
const DISCOUNT_ERRORS: [string, string][] = [
  ['Give either discountYen or discountPercent', '円か % のどちらか一方で入れてください'],
  ['Discount must be a positive whole-yen amount', '値引きは 1 円単位の金額で入れてください'],
  ['Discount cannot exceed the order total', '値引きが合計より大きくなっています'],
  ['Discount percent must be between 1 and 100', '% は 1〜100 で入れてください'],
  ['Discount rounds to zero yen', 'この % だと値引きが 0 円になります'],
  ['Only an unpaid counter order can be discounted', '会計前の注文だけ値引きできます'],
  ["Today's counter is closed", '今日のレジは締めたあとなので、値引きできません'],
  ['Order changed; reload before retrying', 'ほかの端末で注文が変わりました。「最新の注文を読み込む」を押してからやり直してください'],
]
export function discountErrorMessage(raw: string): string {
  return DISCOUNT_ERRORS.find(([english]) => raw.includes(english))?.[1] ?? raw
}
/** 値引き前の金額と値引き。古い Field は返さないので、そのときは値引きなし（小計 = 合計）。 */
function discountOf(order: CounterOrder) {
  const discount = order.discount ?? 0
  return { subtotal: order.subtotal ?? order.total + discount, discount, manual: order.manualDiscount ?? 0 }
}
export default function CounterOrderEditor({
  id,
  onChanged,
  onClose,
}: {
  id: string
  onChanged: () => void
  onClose: () => void
}) {
  const [order, setOrder] = useState<CounterOrder | null>(null)
  const [quantities, setQuantities] = useState<Record<string, number>>({})
  const [amount, setAmount] = useState('')
  const [method, setMethod] = useState<'cash' | 'card' | 'qr' | 'other'>('cash')
  const [reason, setReason] = useState('')
  const [discountUnit, setDiscountUnit] = useState<'yen' | 'percent'>('yen')
  const [discountValue, setDiscountValue] = useState('')
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [stores, setStores] = useState<PhysicalOrderStore[] | null>(null)
  useEffect(() => {
    let active = true
    // 店舗名が引けなくても会計はできる。そのときは「店舗名を確認できません」と出す。
    void listPhysicalOrderStores()
      .then((value) => {
        if (active) setStores(value)
      })
      .catch(() => {
        if (active) setStores([])
      })
    return () => {
      active = false
    }
  }, [])
  const pendingKey = `cafe:counter:${currentStore()?.id ?? ''}:${id}`
  type Pending = {
    action: CounterAction
    body: CounterCommand
  }
  const pending = useRef<Pending | null>(readPending<Pending>(pendingKey))
  useEffect(() => {
    let active = true
    void getCounterOrder(id)
      .then((value) => {
        if (active) {
          setOrder(value)
          if (value.counterMethod) setMethod(value.counterMethod)
          setQuantities(
            Object.fromEntries(
              value.items.map((item) => [item.itemId, item.quantity]),
            ),
          )
          setAmount(
            String((pending.current?.body.amount ?? value.total) / 1_000_000),
          )
          if (pending.current) {
            setReason(pending.current.body.reason)
            if (pending.current.body.method)
              setMethod(pending.current.body.method)
          }
        }
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
    }
  }, [id])
  const send = async (action: CounterAction, removeDiscount = false) => {
    if (!order) return
    if (!pending.current && action === 'counter-discount') {
      let discount: Pick<CounterCommand, 'discountYen' | 'discountPercent'> = {}
      if (!removeDiscount) {
        const value = Number(discountValue)
        if (!Number.isSafeInteger(value) || value <= 0) {
          setError('値引きは 1 以上の整数で入力してください')
          return
        }
        if (discountUnit === 'percent' && value > 100) {
          setError('% は 1〜100 で入力してください')
          return
        }
        discount = discountUnit === 'percent' ? { discountPercent: value } : { discountYen: value }
      }
      pending.current = {
        action,
        body: {
          requestKey: crypto.randomUUID(),
          expectedVersion: order.version,
          reason: reason.trim() || DISCOUNT_REASON,
          ...discount,
        },
      }
    }
    if (!pending.current) {
      const value = Number(amount)
      // 入れ間違いの訂正は理由を書かなくても記録できる。お金が動く操作は理由を必ず書く。
      if (
        action !== 'amend' &&
        (!reason.trim() ||
          !Number.isSafeInteger(value) ||
          !Number.isSafeInteger(value * 1_000_000) ||
          value < 0)
      ) {
        setError('理由と整数の金額を入力してください')
        return
      }
      pending.current = {
        action,
        body: {
          requestKey: crypto.randomUUID(),
          expectedVersion: order.version,
          reason: reason.trim() || AMEND_REASON,
          amount: action === 'amend' ? 0 : value * 1_000_000,
          ...(action === 'amend'
            ? {
                items: order.items.map((item) => ({
                  itemId: item.itemId,
                  quantity: quantities[item.itemId],
                })),
              }
            : { method }),
        },
      }
    }
    try {
      savePending(pendingKey, pending.current)
    } catch (error) {
      pending.current = null
      setError((error as Error).message)
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await commandCounterOrder(
        id,
        pending.current.action,
        pending.current.body,
      )
      setOrder(result)
      setQuantities(
        Object.fromEntries(
          result.items.map((item) => [item.itemId, item.quantity]),
        ),
      )
      if (pending.current.action === 'counter-discount') {
        // 受取額は、値引きのあとの合計で入れ直す。
        setAmount(String(result.total / 1_000_000))
        setDiscountValue('')
        setMessage(`値引きを記録しました。合計 ${yen(result.total)}`)
      } else {
        setMessage(
          `記録しました${result.change ? `。お釣り ${yen(result.change)}` : ''}`,
        )
      }
      pending.current = null
      clearPending(pendingKey)
      onChanged()
    } catch (e) {
      const discounting = pending.current?.action === 'counter-discount'
      if (e instanceof HttpApiError && e.status >= 400 && e.status < 500) {
        pending.current = null
        clearPending(pendingKey)
      }
      setError(
        e instanceof Error
          ? discounting
            ? discountErrorMessage(e.message)
            : e.message
          : '記録できませんでした。同じ操作を再試行できます。',
      )
    } finally {
      setBusy(false)
    }
  }
  const locked = busy || pending.current !== null
  return (
    <section aria-label="注文の会計・変更" className="counter-editor">
      <h2>注文の会計・変更</h2>
      <button
        disabled={locked}
        onClick={() =>
          void getCounterOrder(id)
            .then((value) => {
              setOrder(value)
              // 別の端末で値引きされていれば合計が変わるので、受取額も入れ直す。
              setAmount(String(value.total / 1_000_000))
              if (value.counterMethod) setMethod(value.counterMethod)
              setQuantities(
                Object.fromEntries(
                  value.items.map((item) => [item.itemId, item.quantity]),
                ),
              )
            })
            .catch((e) => setError(e.message))
        }
      >
        最新の注文を読み込む
      </button>
      <button onClick={onClose} disabled={locked}>
        閉じる
      </button>
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
      {pending.current && (
        <p>
          結果が不明な間は入力を変更できません。同じ操作を再試行してください。
        </p>
      )}
      {order && (
        <>
          <p>
            店舗: {storeLabel(order.storeId, stores)}
            。返金の記録だけでは注文の取消や在庫の返品は行いません。
          </p>
          <p>
            {discountOf(order).discount > 0 &&
              `小計 ${yen(discountOf(order).subtotal)} − ${order.registeredDiscount?.rule.name ?? '値引き'} ${yen(discountOf(order).discount)} ／ `}
            合計 {yen(order.total)} ／ 返金済み {yen(order.refunded)} ／{' '}
            {order.paymentStatus === 'paid'
              ? '入金済み'
              : order.paymentStatus === 'refunded'
                ? '返金済み'
                : '未入金'}
          </p>
          {order.registeredDiscount && order.paymentStatus === 'unpaid' && (
            <p>登録割引が適用されています。数量の変更はスタッフアプリで金額を確認して行ってください。</p>
          )}
          <fieldset disabled={locked || !!order.registeredDiscount}>
            <legend>数量変更・一部取消</legend>
            {order.items.map((item) => {
              const quantity = quantities[item.itemId] ?? item.quantity
              return (
                <div key={item.itemId} className="counter-line">
                  <label>
                    {item.name}
                    <input
                      aria-label={`${item.name}の変更後数量`}
                      type="number"
                      min="0"
                      max="99"
                      value={quantity}
                      onChange={(e) =>
                        setQuantities({
                          ...quantities,
                          [item.itemId]: Number(e.target.value),
                        })
                      }
                    />
                  </label>
                  <button
                    type="button"
                    aria-label={
                      quantity === 0
                        ? `${item.name}を元に戻す`
                        : `${item.name}を削除`
                    }
                    onClick={() =>
                      setQuantities({
                        ...quantities,
                        [item.itemId]: quantity === 0 ? item.quantity : 0,
                      })
                    }
                  >
                    {quantity === 0 ? '元に戻す' : '削除'}
                  </button>
                  {quantity === 0 && <span>保存すると削除されます</span>}
                </div>
              )
            })}
            <p>
              すべての商品を削除する場合は、注文の「取り消す」を使ってください。別の商品への入れ替えは、この注文を取り消して入れ直します。
            </p>
          </fieldset>
          <label>
            操作理由（入金・返金の記録では必須）
            <input
              placeholder="例: 現金で受け取り"
              aria-describedby="counter-reason-help"
              value={reason}
              maxLength={500}
              disabled={locked}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <small id="counter-reason-help">
            入金と返金を記録するときは必ず入力してください。数量変更だけなら空のままで記録できます。
          </small>
          <button
            disabled={
              locked ||
              !!order.registeredDiscount ||
              order.paymentStatus !== 'unpaid' ||
              !['placed', 'confirmed', 'preparing', 'ready', 'picked_up'].includes(order.status)
            }
            onClick={() => void send('amend')}
          >
            数量変更を記録
          </button>
          <fieldset
            disabled={locked || !!order.registeredDiscount || order.paymentStatus !== 'unpaid' || order.status === 'cancelled'}
          >
            <legend>値引き（注文全体）</legend>
            <label>
              <input
                type="radio"
                name="counter-discount-unit"
                checked={discountUnit === 'yen'}
                onChange={() => setDiscountUnit('yen')}
              />
              円
            </label>
            <label>
              <input
                type="radio"
                name="counter-discount-unit"
                checked={discountUnit === 'percent'}
                onChange={() => setDiscountUnit('percent')}
              />
              %
            </label>
            <label>
              {discountUnit === 'percent' ? '値引き率（%）' : '値引き額（円）'}
              <input
                type="number"
                min="1"
                max={discountUnit === 'percent' ? 100 : undefined}
                step="1"
                value={discountValue}
                onChange={(e) => setDiscountValue(e.target.value)}
              />
            </label>
            <button type="button" onClick={() => void send('counter-discount')}>
              値引きを記録
            </button>
            {discountOf(order).manual > 0 && (
              <button type="button" onClick={() => void send('counter-discount', true)}>
                値引きを外す
              </button>
            )}
            <p>
              入れ直すと前の値引きと置き換わります（重ねがけはしません）。理由は上の「操作理由」に書けます。空なら「値引き」と記録します。
            </p>
          </fieldset>
          <p>
            会計記録は、実際に現金を受け取った後、または店頭端末で決済が完了した後に行ってください。
          </p>
          <label>
            店頭の支払方法
            <select
              value={method}
              disabled={locked}
              onChange={(e) => setMethod(e.target.value as typeof method)}
            >
              <option value="cash">現金</option>
              <option value="card">クレジット（店頭カード端末）</option>
              <option value="qr">コード決済（QR）</option>
              <option value="other">その他の店頭決済</option>
            </select>
          </label>
          <label>
            受取額／返金額（円）
            <input
              type="number"
              min="0"
              step="1"
              value={amount}
              disabled={locked}
              onChange={(e) => setAmount(e.target.value)}
            />
          </label>
          <button
            disabled={
              locked ||
              order.paymentStatus !== 'unpaid' ||
              order.paymentMethod !== 'in_store'
            }
            onClick={() => void send('counter-payment')}
          >
            入金を記録
          </button>
          <button
            disabled={
              locked ||
              order.paymentStatus !== 'paid' ||
              order.paymentMethod !== 'in_store'
            }
            onClick={() => void send('counter-refund')}
          >
            店頭で返金した額を記録
          </button>
          {order.paymentMethod === 'online' &&
            order.paymentStatus === 'paid' && (
              <button
                disabled={busy}
                onClick={async () => {
                  if (
                    !window.confirm(
                      `この注文を全額返金します（${yen(order.total)}）。実行しますか？`,
                    )
                  )
                    return
                  setBusy(true)
                  try {
                    await advanceOrder(id, 'refund')
                    setOrder(await getCounterOrder(id))
                    onChanged()
                  } catch (e) {
                    setError(
                      e instanceof Error ? e.message : '返金できませんでした',
                    )
                  } finally {
                    setBusy(false)
                  }
                }}
              >
                オンライン決済を全額返金
              </button>
            )}
          {pending.current && (
            <button
              disabled={busy}
              onClick={() => void send(pending.current!.action)}
            >
              同じ操作を再試行
            </button>
          )}
        </>
      )}
    </section>
  )
}

/** 店舗IDは画面に出さない。一覧に無いときも番号ではなく文で伝える。 */
function storeLabel(storeId: string, stores: PhysicalOrderStore[] | null): string {
  if (!storeId) return '未指定'
  if (stores === null) return '読み込み中'
  return stores.find((store) => store.id === storeId)?.name ?? '店舗名を確認できません'
}
