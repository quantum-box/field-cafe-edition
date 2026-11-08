import { useCallback, useEffect, useRef, useState } from 'react'
import type { Cart } from '@field-cafe/ordering'
import { normalizeFieldOrder } from './field-contract'

export interface GroupSnapshot {
  revision: number
  cart: Cart
  pending: boolean
  order: unknown | null
  members: number
  closed: boolean
}

export class GroupError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

export async function groupApi<T>(path = '', body?: unknown): Promise<T> {
  const response = await fetch(`/api/order/group${path}`, {
    method: body === undefined ? 'GET' : 'POST', credentials: 'same-origin', cache: 'no-store',
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const data = await response.json()
  if (!response.ok) throw new GroupError((data && typeof data === 'object' && 'message' in data && typeof data.message === 'string' ? data.message : '注文グループを更新できません。'), response.status)
  return data as T
}

export function useSharedOrder(enabled: boolean, publicToken: string) {
  const [snapshot, setSnapshot] = useState<GroupSnapshot | null>(null)
  const latest = useRef<GroupSnapshot | null>(null)
  const [connected, setConnected] = useState(false)
  const [terminated, setTerminated] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const sending = useRef(false)
  const retryOperation = useRef<unknown | null>(null)
  const accept = useCallback((next: GroupSnapshot) => {
    if (!active.current || !Number.isSafeInteger(next.revision) || !next.cart) return
    if (latest.current && next.revision < latest.current.revision) return
    latest.current = next
    setSnapshot(next)
  }, [])

  useEffect(() => {
    if (!enabled) return
    active.current = true
    setTerminated(false)
    retryOperation.current = null
    sending.current = false
    setBusy(false)
    latest.current = null
    setSnapshot(null)
    let socket: WebSocket | null = null
    let timer: ReturnType<typeof setTimeout> | undefined
    let cancelled = false
    let ended = false
    let delay = 500
    let connecting = false
    const connect = async () => {
      if (cancelled || ended || connecting || document.visibilityState === 'hidden') return
      connecting = true
      try {
        const next = await groupApi<GroupSnapshot>()
        if (cancelled) return
        accept(next)
        const url = new URL('/api/order/group/events', window.location.origin)
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        socket = new WebSocket(url)
        socket.onopen = () => { if (!cancelled) { setConnected(true); setError(null); delay = 500 } }
        socket.onmessage = event => {
          if (cancelled) return
          try {
            const message = JSON.parse(event.data)
            if (message.type === 'session-ended') {
              ended = true; active.current = false; setTerminated(true); latest.current = null
              retryOperation.current = null; setSnapshot(null); setConnected(false)
              setError('この卓の利用が終了しました。QRコードから開き直してください。')
              socket?.close()
              return
            }
            accept(message)
          } catch { setError('同期データを読み取れません。') }
        }
        socket.onclose = event => {
          if (cancelled || ended) return
          setConnected(false)
          if (event.code === 1008) { ended = true; active.current = false; setTerminated(true); latest.current = null; setSnapshot(null); setError('この卓の利用が終了しました。QRコードから開き直してください。'); return }
          timer = setTimeout(() => void connect(), delay)
          delay = Math.min(delay * 2, 15_000)
        }
        socket.onerror = () => socket?.close()
      } catch (cause) {
        if (cancelled) return
        setError(cause instanceof Error ? cause.message : '同期できません。再接続します。')
        if (cause instanceof GroupError && [401, 403].includes(cause.status)) {
          ended = true; active.current = false; setTerminated(true); latest.current = null; setSnapshot(null)
        } else {
          timer = setTimeout(() => void connect(), delay)
          delay = Math.min(delay * 2, 15_000)
        }
      } finally { connecting = false }
    }
    void connect()
    const refresh = () => {
      if (ended || document.visibilityState === 'hidden') return
      if (socket?.readyState === WebSocket.OPEN) socket.send('snapshot')
      else if (!socket || socket.readyState === WebSocket.CLOSED) { clearTimeout(timer); void connect() }
    }
    const heartbeat = setInterval(refresh, 20_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      cancelled = true; active.current = false; clearTimeout(timer); clearInterval(heartbeat)
      socket?.close(); document.removeEventListener('visibilitychange', refresh)
    }
  }, [enabled, publicToken, accept])

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    let running = false
    const refresh = async () => {
      const current = latest.current
      if (!active.current || running || document.visibilityState === 'hidden' ||
          (!current?.pending && !current?.order)) return
      running = true
      try {
        const next = await groupApi<GroupSnapshot>('/status')
        if (!cancelled) accept(next)
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '注文状況を確認できません。')
      } finally { running = false }
    }
    const timer = setInterval(() => void refresh(), 15_000)
    document.addEventListener('visibilitychange', refresh)
    return () => { cancelled = true; clearInterval(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [enabled, publicToken, accept])

  const sendOperation = useCallback(async (operation: unknown) => {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    retryOperation.current = operation
    try {
      accept(await groupApi<GroupSnapshot>('/cart', operation))
      retryOperation.current = null; setError(null)
    } catch (cause) {
      if (cause instanceof GroupError && cause.status < 500) {
        retryOperation.current = null
        try { accept(await groupApi<GroupSnapshot>()) } catch { /* Preserve the last snapshot. */ }
      }
      setError(cause instanceof Error ? cause.message : '更新結果を確認できません。同じ操作を再試行してください。')
    } finally { sending.current = false; setBusy(false) }
  }, [accept])

  const changeCart = useCallback((change: (cart: Cart) => Cart) => {
    const current = latest.current
    if (!current || sending.current || retryOperation.current || current.pending || current.order) return
    const next = change(current.cart)
    for (const key of new Set([...Object.keys(current.cart), ...Object.keys(next)])) {
      const old = current.cart[key], line = next[key] ?? old
      const delta = (next[key]?.quantity ?? 0) - (old?.quantity ?? 0)
      const note = old && next[key] && old.note !== next[key].note ? next[key].note : null
      if (delta || note !== null) {
        void sendOperation({ operationId: crypto.randomUUID(), revision: current.revision, line, delta, note })
        return
      }
    }
  }, [busy, sendOperation])

  const checkout = async (customerName: string, expectedRevision?: number, paymentMethod: 'in_store' | 'online' = 'in_store') => {
    const current = latest.current
    if (!current || sending.current || retryOperation.current) throw new Error('カートの同期が完了するまでお待ちください。')
    if (expectedRevision !== undefined && current.revision !== expectedRevision) throw new Error('カートが変更されました。内容を確認してから注文してください。')
    sending.current = true
    setBusy(true)
    try {
      const order = await groupApi<unknown>('/checkout', { revision: current.revision, customerName: customerName.trim() || undefined, paymentMethod })
      accept(await groupApi<GroupSnapshot>())
      return normalizeFieldOrder(order, customerName || null)
    } finally { sending.current = false; setBusy(false) }
  }
  const nextOrder = async () => {
    const current = latest.current
    if (!current || sending.current) throw new Error('最新の注文状況を確認してください。')
    sending.current = true
    setBusy(true)
    try { accept(await groupApi<GroupSnapshot>('/next', { revision: current.revision })) }
    finally { sending.current = false; setBusy(false) }
  }
  return { snapshot, connected, terminated, error, busy, changeCart, checkout,
    nextOrder,
    retry: retryOperation.current ? () => void sendOperation(retryOperation.current) : null,
  }
}
