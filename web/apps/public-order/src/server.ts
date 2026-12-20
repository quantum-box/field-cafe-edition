import handler from '@tanstack/react-start/server-entry'
import { orderSyncEnabled } from './server/order-sync-config'
import { proxyOrderRequest } from './server/bff-proxy'
import { handleOrderStaff } from './server/order-staff'
import { handleBoard } from './server/board-events'

export { OrderBoard } from './server/order-board'

export default {
  async fetch(request: Request) {
    const { pathname } = new URL(request.url)
    if (pathname.startsWith('/api/order-staff/board/')) return handleBoard(request)
    if (pathname.startsWith('/api/order-staff/')) return handleOrderStaff(request)
    if (pathname.startsWith('/api/order/')) {
      if (!orderSyncEnabled()) return Response.json({ message: '注文サービスが準備中です。' }, { status: 503 })
      return proxyOrderRequest(request)
    }
    return handler.fetch(request)
  },
}
