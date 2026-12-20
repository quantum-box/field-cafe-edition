import type { Meta, StoryObj } from '@storybook/react-vite'
import { expect } from 'storybook/test'
import OrderQueue from './OrderQueue'
import { selectStore, setTokens } from './auth/session'
import styles from './styles.css?inline'
import admin from './admin.css?inline'

const meta = {
  title: '注文/厨房モニター', id: 'cafe-order-board', component: OrderQueue,
  args: { kitchen: true },
  parameters: { layout: 'fullscreen' },
  decorators: [Story => <>
    <style>{styles + admin}</style>
    <div className="app-shell admin-shell"><main className="app-main"><Story /></main></div>
  </>],
  beforeEach: ({ id }) => {
    const fetch = window.fetch
    const Socket = window.WebSocket
    const live = id.endsWith('--live')
    const orders = [{
      orderId: 'first', orderNumber: '021', status: 'preparing', tableNumber: '3',
      placedAt: new Date(Date.now() - 120_000).toISOString(), paymentStatus: 'paid', channel: 'staff',
      totalAmount: 980, items: [{ itemId: 'latte', name: 'カフェラテ', quantity: 2, amount: 980 }],
    }]
    setTokens({ accessToken: 'story', idToken: 'story', expiresAt: Date.now() + 3600_000 })
    selectStore({ id: 'tn_story', name: 'サンプル店舗' })
    window.fetch = async input => {
      const path = new URL(String(input), location.href).pathname
      if (path.endsWith('/board/ticket-v2')) return live ? Response.json({ ticket: 'story' }) : new Response(null, { status: 503 })
      if (path.endsWith('/v1/orders')) return Response.json({ orders })
      if (path.endsWith('/order-board')) return Response.json({})
      return Response.json([])
    }
    class StorySocket {
      onmessage?: (event: MessageEvent) => void
      ready = setTimeout(() => this.onmessage?.(new MessageEvent('message', { data: 'ready' })), 50)
      changed = setTimeout(() => {
        orders.unshift({ ...orders[0], orderId: 'new', orderNumber: '022', status: 'placed', tableNumber: '5',
          placedAt: new Date().toISOString(), paymentStatus: 'unpaid', channel: 'self', totalAmount: 550,
          items: [{ itemId: 'cake', name: 'チーズケーキ', quantity: 1, amount: 550 }] })
        this.onmessage?.(new MessageEvent('message', { data: JSON.stringify({ type: 'created', storeKey: '', order: orders[0] }) }))
      }, 800)
      close() { clearTimeout(this.ready); clearTimeout(this.changed) }
    }
    window.WebSocket = StorySocket as unknown as typeof WebSocket
    return () => { window.fetch = fetch; window.WebSocket = Socket; setTokens(null) }
  },
} satisfies Meta<typeof OrderQueue>
export default meta
type Story = StoryObj<typeof meta>
export const Live: Story = {
  name: '新しい注文を受信',
  play: async ({ canvas }) => {
    await expect(await canvas.findByText('リアルタイム更新中')).toBeVisible()
    await expect(await canvas.findByText('チーズケーキ', {}, { timeout: 3000 })).toBeVisible()
  },
}
export const Polling: Story = { name: '切断中の自動更新' }
