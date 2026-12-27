import type { Meta, StoryObj } from '@storybook/react-vite'
import OrderQueue from './OrderQueue'
import MenuAdmin from './MenuAdmin'
import OrderBoardStages from './OrderBoardStages'
import type { Order } from './api'
import { DEFAULT_BOARD_STAGES, type BoardSettings } from './boardStages'
import styles from './styles.css?inline'
import admin from './admin.css?inline'

const menu = {
  categories: [{ id: 'meal', name: 'お食事' }],
  items: [
    { id: 'pd_pasta', name: 'ボロネーゼ', price: 1280, categoryId: 'meal' },
    { id: 'pd_risotto', name: 'きのこのリゾット', price: 1180, categoryId: 'meal' },
  ],
}

// ストーリー内だけで印を保持する。5 秒ごとの取り直しも同じ注文を返す。
function serveExample() {
  const original = window.fetch
  let settings: BoardSettings = {
    revision: 1, stages: DEFAULT_BOARD_STAGES, groups: [],
    servingChecklists: { pd_pasta: { includedItems: ['前菜', 'パン'], checkOptions: false } },
  }
  const parts = [
    { id: 'main', name: 'ボロネーゼ', served: false },
    { id: 'included:前菜', name: '前菜', served: true },
    { id: 'included:パン', name: 'パン', served: false },
  ]
  const order: Order = {
    orderId: 'co_example', orderNumber: 'SK-000004D2', tableNumber: '3',
    placedAt: new Date(Date.now() - 5 * 60_000).toISOString(), updatedAt: new Date().toISOString(),
    status: 'ready', channel: 'staff', fulfillmentMethod: 'dine_in', customerName: null,
    paymentStatus: 'unpaid', totalAmount: 1280, servedItemIds: [],
    items: [{ itemId: 'oi_pasta', productId: 'pd_pasta', name: 'ボロネーゼ', quantity: 1,
      amount: 1280, variantName: null, options: [], note: 'チーズ抜き' }],
    servingParts: { oi_pasta: parts },
  }
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href)
    const path = url.pathname
    if (path.includes('/api/order-staff/board/')) return new Response(null, { status: 204 })
    if (path.endsWith('/v1/menu')) return Response.json(menu)
    if (path.endsWith('/v1/menu/items')) return Response.json({ items: [{
      id: 'prod_pasta', name: 'ボロネーゼ', description: null, price: 1280, category: 'お食事',
      published: true, orderable: true, storefrontProductId: 'pd_pasta',
    }] })
    if (path.endsWith('/variants') || path.endsWith('/selections')) return Response.json([])
    if (path.endsWith('/v1/order-stores')) return Response.json([])
    if (path.endsWith('/v1/order-board')) {
      if (init?.method === 'PUT') settings = { ...JSON.parse(String(init.body)), revision: settings.revision + 1 }
      return Response.json(settings)
    }
    if (path.endsWith('/v1/orders')) {
      const hidden = url.searchParams.get('scope') === 'open' && order.status !== 'ready'
      return Response.json({ orders: hidden ? [] : [order] })
    }
    if (path.endsWith('/board-served')) {
      const { partId, served } = JSON.parse(String(init?.body))
      const part = parts.find(part => part.id === partId)
      if (part) part.served = served
      order.servedItemIds = parts.every(part => part.served) ? ['oi_pasta'] : []
      return Response.json({ servingParts: order.servingParts, servedItemIds: order.servedItemIds })
    }
    if (path.endsWith('/board-advance') || path.endsWith('/cancel')) {
      order.status = path.endsWith('/cancel') ? 'cancelled' : 'picked_up'
      return Response.json(order)
    }
    if (path.includes('/v1/')) return Response.json({})
    return original(input, init)
  }
  return () => { window.fetch = original }
}

const meta = {
  title: '注文ボード/提供チェック',
  id: 'cafe-serving',
  component: OrderQueue,
  parameters: { layout: 'fullscreen' },
  decorators: [Story => <>
    <style>{styles}{admin}</style>
    <div className="app-shell admin-shell"><main className="app-main"><Story /></main></div>
  </>],
  beforeEach: serveExample,
} satisfies Meta<typeof OrderQueue>

export default meta
type Story = StoryObj<typeof meta>

export const Bolognese: Story = {
  name: '厨房モニター・前菜を提供済み',
  args: { kitchen: true },
}

export const Counter: Story = { name: '注文状況' }

export const IncludedItems: Story = {
  name: 'いつも付く品の設定',
  render: () => <OrderBoardStages />,
}

export const MenuEditing: Story = {
  name: 'メニュー編集でいつも付く品を登録',
  render: () => <MenuAdmin />,
  beforeEach: () => {
    const url = window.location.href
    window.history.replaceState(null, '', '/menu/prod_pasta/edit')
    return () => window.history.replaceState(null, '', url)
  },
}
