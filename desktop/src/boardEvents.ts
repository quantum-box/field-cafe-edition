import type { Order } from './api'
import { accessToken, currentStore } from './auth/session'

const endpoint = (import.meta.env.VITE_FIELD_CAFE_PUBLIC_APP_URL ?? 'https://fieldcafe.txcloud.app')
  .replace(/\/$/, '') + '/api/order-staff/board/'

export function signalBoard(path: string, method: string | undefined, tenant: string, authorization: string) {
  if (!method || !['POST', 'PUT', 'DELETE'].includes(method)) return
  const action = path === '/v1/order-board' ? 'settings'
    : path === '/v1/orders' || path.startsWith('/v1/orders/') ? 'changed' : null
  if (!action) return
  // Only the hint is best-effort. Do not delay the response or retry a successful sale.
  void fetch(endpoint + action, {
    method: 'POST', headers: { Authorization: authorization, 'x-operator-id': tenant },
    redirect: 'error', keepalive: true,
  }).catch(() => {})
}

export function watchBoard(tenant: string, signal: AbortSignal, refresh: (full: boolean) => void, status: (live: boolean) => void, insert: (order: Order) => void) {
  let socket: WebSocket | undefined
  let timer: ReturnType<typeof setTimeout>
  let delay = 1000
  const current = () => !signal.aborted && currentStore()?.id === tenant
  function retry() {
    if (!current()) return
    status(false)
    timer = setTimeout(connect, delay)
    delay = Math.min(delay * 2, 30_000)
  }
  async function connect() {
    try {
      const token = await accessToken()
      if (!current() || !token) return
      const response = await fetch(endpoint + 'ticket-v2', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'x-operator-id': tenant },
        signal, redirect: 'error',
      })
      if (!response.ok) return retry()
      const { ticket, stores } = await response.json()
      if (!current() || !ticket) return
      socket = new WebSocket(endpoint.replace(/^http/, 'ws') + 'events', ticket)
      socket.onmessage = ({ data }) => {
        if (!current()) return
        if (typeof data === 'string' && data.startsWith('{')) {
          try {
            const { type, order, storeKey } = JSON.parse(data)
            const storeId = storeKey === '' ? null : stores?.[storeKey]
            if (type === 'created' && order?.status === 'placed' && order.orderId && order.items?.length &&
                (storeKey === '' || typeof storeId === 'string')) {
              insert({ ...order, storeId })
            }
          } catch { /* Reconcile from Field below. */ }
          refresh(false)
          return
        }
        if (data === 'ready') {
          delay = 1000
          status(true)
        }
        if (data === 'ready' || data === 'changed' || data === 'settings') refresh(data !== 'changed')
      }
      socket.onclose = retry
    } catch { retry() }
  }
  signal.addEventListener('abort', () => {
    clearTimeout(timer)
    socket?.close()
  }, { once: true })
  void connect()
}
