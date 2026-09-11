// Local-only fictional Field API for manual two-browser acceptance checks.
import { createServer } from 'node:http'
const orders = new Map()
const entry = { store_name: 'テスト喫茶', table_name: 'テーブル1', entry_mode: 'qr', session_ttl_secs: 3600 }
createServer(async (req, res) => {
  const reply = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
  const token = req.headers.authorization
  if (req.url.startsWith('/v1/public/order-entry-points/')) return reply(200, entry)
  if (req.url === '/v1/public/order-sessions') return reply(201, { session_token: crypto.randomUUID(), expires_at: new Date(Date.now() + 3600_000).toISOString(), entry_point: entry })
  if (req.url.endsWith('/selections')) return reply(200, { variants: [], option_groups: [] })
  if (req.url.endsWith('/menu')) return reply(200, { categories: [], products: { items: [{ id: 'coffee', name: 'テストコーヒー', list_price: 400 }] } })
  if (req.url.endsWith('/current/order')) return reply(orders.has(token) ? 200 : 404, orders.get(token) ?? { message: 'No order' })
  if (req.url.endsWith('/current/orders')) {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    if (!orders.has(token)) orders.set(token, { id: crypto.randomUUID(), status: 'placed', payment_status: 'unpaid', created_at: new Date().toISOString(), total_nanodollar: body.items.reduce((n, i) => n + i.quantity * 400_000_000, 0), items: body.items.map(i => ({ ...i, product_name: 'テストコーヒー', subtotal_nanodollar: i.quantity * 400_000_000 })) })
    return reply(200, orders.get(token))
  }
  reply(404, {})
}).listen(8790, '127.0.0.1', () => console.log('Local fictional Field fixture on 8790'))
