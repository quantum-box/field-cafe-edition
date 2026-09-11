// Local-only fictional Field API for manual two-browser acceptance checks.
import { createServer } from 'node:http'
const orders = new Map()
const products = [
  { id: 'coffee', name: 'テストコーヒー', description: '香ばしい深煎りのブレンド', list_price: 400, category_id: 'drinks' },
  { id: 'latte', name: 'テストカフェラテ', description: 'エスプレッソとなめらかなミルク', list_price: 500, category_id: 'drinks' },
  { id: 'cake', name: 'テストチーズケーキ', description: 'しっとり焼き上げた一切れ', list_price: 600, category_id: 'sweets' },
]

const entry = { store_name: 'テスト喫茶', table_name: 'テーブル1', entry_mode: 'qr', session_ttl_secs: 3600 }
createServer(async (req, res) => {
  const reply = (code, value) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
  const token = req.headers.authorization
  if (req.url.startsWith('/v1/public/order-entry-points/')) return reply(200, entry)
  if (req.url === '/v1/public/order-sessions') return reply(201, { session_token: crypto.randomUUID(), expires_at: new Date(Date.now() + 3600_000).toISOString(), entry_point: entry })
  if (req.url.endsWith('/selections')) return reply(200, { variants: req.url.includes('/latte/') ? [{ id: 'regular', name: 'レギュラー', price_delta_nanodollar: 0 }, { id: 'large', name: 'ラージ', price_delta_nanodollar: 100_000_000 }] : [], option_groups: [] })
  if (req.url.endsWith('/menu')) return reply(200, { categories: [{ id: 'drinks', name: 'ドリンク' }, { id: 'sweets', name: 'スイーツ' }], products: { items: products } })
  if (req.url.endsWith('/current/order')) return reply(orders.has(token) ? 200 : 404, orders.get(token) ?? { message: 'No order' })
  if (req.url.endsWith('/current/orders')) {
    let raw = ''; for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const price = i => (products.find(p => p.id === i.product_id)?.list_price ?? 400) + (i.variant_id === 'large' ? 100 : 0)
    if (!orders.has(token)) orders.set(token, { id: crypto.randomUUID(), status: 'placed', payment_status: 'unpaid', created_at: new Date().toISOString(), total_nanodollar: body.items.reduce((n, i) => n + i.quantity * price(i) * 1_000_000, 0), items: body.items.map(i => ({ ...i, product_name: products.find(p => p.id === i.product_id)?.name ?? 'テストコーヒー', variant_name: i.variant_id === 'large' ? 'ラージ' : i.variant_id === 'regular' ? 'レギュラー' : null, subtotal_nanodollar: i.quantity * price(i) * 1_000_000 })) })
    return reply(200, orders.get(token))
  }
  reply(404, {})
}).listen(8790, '127.0.0.1', () => console.log('Local fictional Field fixture on 8790'))
