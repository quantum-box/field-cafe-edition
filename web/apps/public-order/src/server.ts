import handler from '@tanstack/react-start/server-entry'
import { env } from 'cloudflare:workers'
import { proxyOrderRequest } from './server/bff-proxy'

export default {
  async fetch(request: Request) {
    if (new URL(request.url).pathname.startsWith('/api/order/')) {
      if (!env.ORDER_BFF_BASE_URL) return Response.json({ message: '注文サービスが準備中です。' }, { status: 503 })
      return proxyOrderRequest(request, env.ORDER_BFF_BASE_URL)
    }
    return handler.fetch(request)
  },
}
