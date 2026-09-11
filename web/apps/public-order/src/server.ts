import handler from '@tanstack/react-start/server-entry'
import { orderSyncEnabled } from './server/order-sync-config'
import { proxyOrderRequest } from './server/bff-proxy'
import { handleOrderStaff } from './server/order-staff'

export default {
  async fetch(request: Request) {
    if (new URL(request.url).pathname.startsWith('/api/order-staff/')) return handleOrderStaff(request)
    if (new URL(request.url).pathname.startsWith('/api/order/')) {
      if (!orderSyncEnabled()) return Response.json({ message: '注文サービスが準備中です。' }, { status: 503 })
      return proxyOrderRequest(request)
    }
    return handler.fetch(request)
  },
}
