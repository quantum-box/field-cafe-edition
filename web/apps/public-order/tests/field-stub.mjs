// Local browser verification only. No production orders or credentials.
import { createServer } from 'node:http'
const sessions = new Map()
let serial = 0
let rejectNext = false
const entry = { store_name: '検証用カフェ', table_name: 'テスト席 1', entry_mode: 'qr', session_ttl_secs: 43200 }
createServer(async (req, res) => {
  const path = new URL(req.url, 'http://localhost').pathname
  let raw = ''
  for await (const chunk of req) raw += chunk
  const body = raw ? JSON.parse(raw) : {}
  const send = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)) }
  if (path === '/test/reject-next') { rejectNext = true; return send(200, { ok: true }) }
  if (path === '/test/ready') { for (const session of sessions.values()) if (session.order) session.order.status = 'ready'; return send(200, { ok: true }) }
  if (path === '/test/counts') return send(200, { sessions: serial, orders: [...sessions.values()].filter(s => s.order).length })
  if (path === '/v1/field/order-entry-points/resolve') {
    if (req.headers.authorization !== 'Bearer fixture-staff-user' || req.headers['x-operator-id'] !== 'tn_fixture') return send(403, { message: 'Fixture staff access denied' })
    return send(200, { ...entry, mode: 'qr', enabled: true })
  }
  if (path.startsWith('/v1/public/order-entry-points/')) return send(200, entry)
  if (path === '/v1/public/order-sessions') {
    const token = `test-session-${++serial}`
    sessions.set(token, {})
    return send(200, { session_token: token, entry_point: entry, expires_at: new Date(Date.now() + 43200000).toISOString() })
  }
  const session = sessions.get(req.headers.authorization?.replace('OrderSession ', ''))
  if (!session) return send(401, { message: 'No test session' })
  if (path.endsWith('/reset')) return send(200, { ok: true })
  if (path.endsWith('/menu')) return send(200, { categories: [{ id: 'drinks', name: 'ドリンク' }], products: { items: [{ id: 'test-latte', name: 'テスト用カフェラテ', description: 'ブラウザ検証専用の架空メニュー', list_price: 500, category_id: 'drinks' }] } })
  if (path.endsWith('/selections')) return send(200, { variants: [], option_groups: [] })
  if (path.endsWith('/orders')) {
    if (rejectNext) {
      rejectNext = false
      session.rejectedKey = req.headers['idempotency-key']
      return send(409, { message: 'テスト用の売切れです。' })
    }
    if (session.rejectedKey) return send(409, { message: 'このセッションでは注文できません。' })
    session.order ??= { id: `test-order-${serial.toString().padStart(8, '0')}`, status: 'placed', payment_status: 'unpaid', total_nanodollar: body.items[0].quantity * 500000000, created_at: new Date().toISOString(), items: [{ product_id: 'test-latte', product_name: 'テスト用カフェラテ', quantity: body.items[0].quantity, subtotal_nanodollar: body.items[0].quantity * 500000000, options: [] }] }
    return send(200, session.order)
  }
  if (path.endsWith('/order-attempt')) return send(200, { state: session.rejectedKey && session.rejectedKey === req.headers['idempotency-key'] ? 'not_created' : 'unresolved' })
  if (path.endsWith('/order')) return session.order ? send(200, session.order) : send(404, { message: 'No order' })
  send(404, { message: 'Unknown test route' })
}).listen(18744, '127.0.0.1', () => console.log('Test Field API: http://127.0.0.1:18744'))
