import { currentStore } from './auth/session'
import { rememberedOrderStore } from './OrderStorePicker'
import { readPending, savePending, clearPending } from './pendingOperation'
import { useEffect, useRef, useState } from 'react'
import {
  closeCounterDay,
  listPhysicalOrderStores,
  type PhysicalOrderStore,
  getCounterDay,
  HttpApiError,
  fetchCounterOrders,
  type Order,
  type CounterDay,
} from './api'
import CounterOrderEditor from './CounterOrderEditor'
const yen = (n: number) => `${(n / 1_000_000).toLocaleString('ja-JP')}円`
const today = () =>
  new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(
    new Date(),
  )
export default function Cashier() {
  const [date, setDate] = useState(today),
    [day, setDay] = useState<CounterDay | null>(null),
    [error, setError] = useState(''),
    [orderId, setOrderId] = useState(''),
    [selected, setSelected] = useState(''),
    [counted, setCounted] = useState(''),
    [reason, setReason] = useState(''),
    [busy, setBusy] = useState(false)
  // 最初は、この端末で注文入力・注文状況に選んでいる店舗の集計を出す。
  const [storeId, setStoreId] = useState(() => rememberedOrderStore(currentStore()?.id))
  const [stores, setStores] = useState<PhysicalOrderStore[]>([])
  useEffect(() => {
    void listPhysicalOrderStores()
      .then(setStores)
      .catch((e) => setError(e.message))
  }, [])
  const [allOrders, setOrders] = useState<Order[]>([])
  // 集計と同じ店舗の注文だけを並べる。「店舗未指定の注文」は店舗の無い注文だけ。
  const orders = allOrders.filter((order) => (order.storeId ?? '') === storeId)
  useEffect(() => {
    let active = true
    void fetchCounterOrders()
      .then((body) => {
        if (active)
          setOrders(
            body.orders.filter(
              (order) =>
                order.paymentStatus === 'unpaid' &&
                order.status !== 'cancelled',
            ),
          )
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
    }
  }, [])
  const pending = useRef<Parameters<typeof closeCounterDay>[0] | null>(null)
  const pendingKey = `cafe:close:${currentStore()?.id ?? ''}:${storeId}:${date}`
  useEffect(() => {
    pending.current = readPending(pendingKey)
    if (pending.current) {
      setCounted(String(pending.current.countedCash / 1_000_000))
      setReason(pending.current.reason)
    }
  }, [pendingKey])
  const load = async () => {
    try {
      const [summary, listing] = await Promise.all([
        getCounterDay(date, storeId),
        fetchCounterOrders(),
      ])
      setDay(summary)
      setOrders(
        listing.orders.filter(
          (order) =>
            order.paymentStatus === 'unpaid' && order.status !== 'cancelled',
        ),
      )
      setError('')
    } catch (error) {
      setError(error instanceof Error ? error.message : '更新できませんでした')
    }
  }
  useEffect(() => {
    let active = true
    setDay(null)
    void getCounterDay(date, storeId)
      .then((value) => {
        if (active) setDay(value)
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
    }
  }, [date, storeId])
  const close = async () => {
    if (!pending.current) {
      if (
        !window.confirm(
          'この営業日を締めると追加の会計記録はできません。締めますか？',
        )
      )
        return
      const value = Number(counted)
      if (
        !Number.isSafeInteger(value) ||
        !Number.isSafeInteger(value * 1_000_000) ||
        value < 0 ||
        !reason.trim()
      ) {
        setError('実際の売上現金と締め理由を入力してください')
        return
      }
      pending.current = {
        date,
        storeId,
        requestKey: crypto.randomUUID(),
        countedCash: value * 1_000_000,
        reason: reason.trim(),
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
      setDay(await closeCounterDay(pending.current))
      pending.current = null
      clearPending(pendingKey)
    } catch (e) {
      if (e instanceof HttpApiError && e.status >= 400 && e.status < 500) {
        pending.current = null
        clearPending(pendingKey)
      }
      setError(e instanceof Error ? e.message : '締め結果を確認できません')
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="cashier-admin">
      <h1>会計・締め</h1>
      <p>
        営業日は日本時間です。この画面の集計は店頭で記録した入金・返金が対象です。オンライン決済の入金や売上計上はFieldの決済・会計画面で確認してください。
      </p>
      <div className="cashier-filters">
        <label>
          店舗
          <select
            value={storeId}
            disabled={busy || !!pending.current}
            onChange={(e) => setStoreId(e.target.value)}
          >
            <option value="">店舗未指定の注文</option>
            {stores.map((store) => (
              <option key={store.id} value={store.id}>
                {store.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          営業日
          <input
            type="date"
            value={date}
            disabled={busy || !!pending.current}
            onChange={(e) => setDate(e.target.value)}
          />
        </label>
        <button disabled={busy} onClick={() => void load()}>
          集計を更新
        </button>
      </div>
      {error && <p role="alert">{error}</p>}
      {day?.closed && pending.current && (
        <button disabled={busy} onClick={() => void close()}>
          保存済みの締め結果を照合
        </button>
      )}
      {day && (
        <>
          <dl className="cashier-summary">
            <dt>店頭入金</dt>
            <dd>
              {yen(day.cash + day.other)}（{day.paymentCount}件）
            </dd>
            <dt>店頭返金</dt>
            <dd>{yen(day.refundCash + day.refundOther)}</dd>
            <dt>差引入金</dt>
            <dd>{yen(day.netTotal)}</dd>
            <dt>売上現金</dt>
            <dd>{yen(day.netCash)}</dd>
          </dl>
          {day.closed ? (
            <p>
              締め済み ／ 実際の売上現金 {yen(day.countedCash ?? 0)} ／ 差額{' '}
              {yen((day.countedCash ?? 0) - day.netCash)}
            </p>
          ) : (
            <>
              <p>
                締めると、その営業日の追加記録はできません。釣銭準備金を除いた売上現金を数えてください。
              </p>
              <div className="cashier-close-fields">
                <label>
                  実際の売上現金（円）
                  <input
                    type="number"
                    min="0"
                    value={counted}
                    disabled={busy || !!pending.current}
                    onChange={(e) => setCounted(e.target.value)}
                  />
                </label>
                <label>
                  締め理由・差額の説明
                  <input
                    maxLength={500}
                    value={reason}
                    disabled={busy || !!pending.current}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </label>
                <button disabled={busy} onClick={() => void close()}>
                  {pending.current
                    ? '同じ締め操作を再試行'
                    : 'この営業日を締める'}
                </button>
              </div>
            </>
          )}
        </>
      )}
      <h2>未入金の注文</h2>
      <ul className="cashier-order-list">
        {orders.map((order) => (
          <li key={order.orderId}>
            <button onClick={() => setSelected(order.orderId)}>
              {order.orderNumber || order.orderId}{' '}
              {order.tableNumber ? `卓 ${order.tableNumber}` : ''}{' '}
              {order.totalAmount.toLocaleString('ja-JP')}円
            </button>
          </li>
        ))}
      </ul>
      <h2>注文を指定して会計する</h2>
      <div className="cashier-lookup">
        <label>
          注文ID
          <input value={orderId} onChange={(e) => setOrderId(e.target.value)} />
        </label>
        <button onClick={() => setSelected(orderId.trim())}>注文を開く</button>
      </div>
      {selected && (
        <CounterOrderEditor
          key={selected}
          id={selected}
          onChanged={() => void load()}
          onClose={() => setSelected('')}
        />
      )}
    </section>
  )
}
