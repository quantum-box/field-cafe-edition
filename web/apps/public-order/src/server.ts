import { env } from 'cloudflare:workers'
import { fetchUpstream } from './server/upstream'
import handler from '@tanstack/react-start/server-entry'
import { orderSyncEnabled } from './server/order-sync-config'
import { proxyOrderRequest } from './server/bff-proxy'
import { handleOrderStaff } from './server/order-staff'

export default {
  async fetch(request: Request) {
    // Temporary, tenant-authorized production routing diagnostic for PLT-4552.
    if (new URL(request.url).pathname === '/api/cafe-verification-probe') {
      const authorization = request.headers.get('Authorization') ?? ''
      const operator = request.headers.get('x-operator-id') ?? ''
      if (request.method !== 'POST' || operator !== 'tn_01m167tsq19ahrck76410d213n' || !/^Bearer [^\s]+$/u.test(authorization)) {
        return new Response(null, { status: 404 })
      }
      const fieldUrl = 'https://tachyon-field-api.txcloud.app/v1/field/order-entry-points/poe_01m27rdg5advhp7xxeq8zvz3vr/sync-context'
      const field = await fetchUpstream(fieldUrl, { method: 'POST', headers: { Authorization: authorization, 'x-operator-id': operator }, signal: AbortSignal.timeout(15000) })
      if (!field.ok) return Response.json({ fieldStatus: field.status })
      const data = await field.json() as { sync_key?: string }
      if (!/^[a-f0-9]{64}$/u.test(data.sync_key ?? '')) return Response.json({ fieldStatus: field.status, invalidContext: true })
      const secret = (env as unknown as Record<string, unknown>).ORDER_SYNC_SECRET
      if (typeof secret !== 'string' || secret.length < 32) return Response.json({ fieldStatus: field.status, secretConfigured: false })
      const bff = await fetchUpstream(`https://fieldcafe-order-bff.txcloud.app/internal/tables/${data.sync_key}/inspect`, {
        headers: { Authorization: `Bearer ${secret}` }, signal: AbortSignal.timeout(15000),
      })
      const body = bff.status === 404 ? await bff.text() : ''
      const missingRoute = body.includes('No route for:')
      const edgeErrorCode = /error code:\s*(\d{3,5})/iu.exec(body)?.[1] ?? null
      const isNotFound = body.trim() === 'Not Found'
      const path = `/internal/tables/${data.sync_key}/inspect`
      const headers = { Authorization: `Bearer ${secret}` }
      const publicBff = await fetch(`https://fieldcafe-order-bff.txcloud.app${path}`, { headers, signal: AbortSignal.timeout(15000) }).catch(() => null)
      const workersBff = await fetch(`https://fieldcafe-order-bff.quantum-box.workers.dev${path}`, { headers, signal: AbortSignal.timeout(15000) }).catch(() => null)
      return Response.json({ fieldStatus: field.status, bffStatus: bff.status, bffContentType: bff.headers.get('content-type'), missingRoute, edgeErrorCode, isNotFound, publicBffStatus: publicBff?.status ?? 0, workersBffStatus: workersBff?.status ?? 0 })
    }
    if (new URL(request.url).pathname.startsWith('/api/order-staff/')) return handleOrderStaff(request)
    if (new URL(request.url).pathname.startsWith('/api/order/')) {
      if (!orderSyncEnabled()) return Response.json({ message: '注文サービスが準備中です。' }, { status: 503 })
      return proxyOrderRequest(request)
    }
    return handler.fetch(request)
  },
}
