import { useEffect, useRef, useState } from 'react'
import { advanceBoardStage, advanceOrder, fetchOrderBoard, fetchOrderChanges, fetchOrders, type Order, type OrderTransition, type ServingStatus } from './api'
import { currentStore } from './auth/session'
import { watchBoard } from './boardEvents'
import { DEFAULT_BOARD_STAGES, type BoardSettings } from './boardStages'
import { mergeOrderChanges, nextCursor, type QueueScope } from './queuePolling'
import { useServingChecks } from './useServingChecks'

type Read = 'full' | 'delta' | 'settings'
type Saved = Order | ServingStatus

interface Board {
  tenant: string | undefined
  orders: Order[]
  refresh: (...requests: Read[]) => void
  saved: (orderAtWriteStart: Order | undefined, result: Saved) => void | Promise<void>
}

export function useOrderBoard(tenant: string | undefined, scope: QueueScope) {
  const [orders, setOrders] = useState<Order[]>([])
  const [settings, setSettings] = useState<BoardSettings | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [live, setLive] = useState(false)
  const active = useRef<Board | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const current = () => !signal.aborted && currentStore()?.id === tenant
    const queued = new Set<Read>()
    const waitingForFull = new Set<() => void>()
    let reading = true
    let cursor: string | null = null
    let needsFull = false
    let revision: number | undefined
    let version = 0
    const board: Board = { tenant, orders: [], refresh, saved }
    active.current = board
    setOrders(board.orders)
    setSettings(null)
    setError(null)
    setLoaded(false)
    setLive(false)

    function publish(next: Order[]) {
      board.orders = next
      setOrders(next)
    }

    function releaseChecks() {
      for (const done of waitingForFull) done()
      waitingForFull.clear()
    }

    function receiveNew(order: Order) {
      if (board.orders.some(current => current.orderId === order.orderId)) return
      version++
      // 新規注文の通知にはセットの内訳がない。取得前に押すと明細全体が提供済みになる。
      publish(mergeOrderChanges(board.orders, [{ ...order, servingUnavailable: true }], scope))
    }

    function saved(orderAtWriteStart: Order | undefined, result: Saved) {
      version++
      if (!orderAtWriteStart || !board.orders.includes(orderAtWriteStart)) {
        return new Promise<void>(done => {
          waitingForFull.add(done)
          refresh('full')
        })
      }
      const updated = 'orderId' in result ? result : { ...orderAtWriteStart, ...result }
      if (updated.servingUnavailable) needsFull = true
      publish(mergeOrderChanges(board.orders, [updated], scope))
    }

    async function readOrders(since: string | null) {
      const started = version
      try {
        const next = since ? await fetchOrderChanges(since, signal) : await fetchOrders(scope, signal)
        if (!current()) return
        if (version !== started) {
          queued.add(since ? 'delta' : 'full')
          return
        }
        cursor = nextCursor(next, since)
        const orders = since ? mergeOrderChanges(board.orders, next, scope) : next
        if (since && cursor && orders.some(order => order.servingUnavailable)) queued.add('full')
        publish(orders)
        if (!since) {
          needsFull = false
          releaseChecks()
        }
        setError(null)
      } catch (cause) {
        if (!current()) return
        if (!since) needsFull = true
        setError(cause instanceof Error ? cause.message : '注文を取得できませんでした')
      }
      setLoaded(true)
    }

    async function readSettings(reloadOrdersOnChange: boolean) {
      const next = await fetchOrderBoard(signal).catch(() => null)
      if (!current() || !next || (revision !== undefined && next.revision <= revision)) return
      revision = next.revision
      setSettings(next)
      if (reloadOrdersOnChange) queued.add('full')
    }

    async function drain() {
      while (queued.size && current()) {
        if (queued.delete('settings')) await readSettings(true)
        if (!current()) break
        const full = queued.delete('full')
        const delta = queued.delete('delta')
        if (full || delta) await readOrders(full || needsFull ? null : cursor)
      }
      reading = false
    }

    function refresh(...requests: Read[]) {
      for (const request of requests) queued.add(request)
      if (reading) return
      reading = true
      void drain()
    }

    void Promise.all([readOrders(null), readSettings(false)]).then(drain)
    const poll = setInterval(() => refresh('delta'), 5_000)
    const probe = () => refresh('settings')
    const settingsPoll = setInterval(probe, 60_000)
    window.addEventListener('focus', probe)
    if (tenant) watchBoard(tenant, signal, full => full ? refresh('full', 'settings') : refresh('delta'), setLive, receiveNew)
    return () => {
      active.current = null
      controller.abort()
      releaseChecks()
      clearInterval(poll)
      clearInterval(settingsPoll)
      window.removeEventListener('focus', probe)
    }
  }, [tenant, scope])

  function currentBoard() {
    return currentStore()?.id === tenant && active.current?.tenant === tenant ? active.current : null
  }

  async function saveOrder(orderId: string, write: () => Promise<Saved>) {
    const board = currentBoard()
    if (!board) return
    const orderAtWriteStart = board.orders.find(order => order.orderId === orderId)
    try {
      const result = await write()
      await currentBoard()?.saved(orderAtWriteStart, result)
    } catch (cause) {
      const current = currentBoard()
      if (!current) return
      current.refresh('full', 'settings')
      throw cause
    }
  }

  const checks = useServingChecks(tenant, saveOrder)
  const loadAll = () => currentBoard()?.refresh('full')
  const advance = async (order: Order, transition: OrderTransition | { fromStageId: string }) => {
    setBusyId(order.orderId)
    setError(null)
    try {
      await saveOrder(order.orderId, () => typeof transition === 'string'
        ? advanceOrder(order.orderId, transition)
        : advanceBoardStage(order.orderId, transition.fromStageId))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '注文を更新できませんでした')
    } finally {
      setBusyId(id => id === order.orderId ? null : id)
    }
  }

  return {
    orders, stages: settings?.stages ?? DEFAULT_BOARD_STAGES, itemGroups: settings?.groups ?? [],
    loaded, live, error, loadAll, checks, busyId, advance,
  }
}
