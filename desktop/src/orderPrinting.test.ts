import { expect, it } from 'vitest'
import { orderPrintDocument } from './orderPrinting'
import type { Order } from './api'
const order = {
  orderId: 'co_one',
  orderNumber: 'SK-001',
  status: 'placed',
  paymentStatus: 'unpaid',
  tableNumber: '12',
  customerName: '<script>alert(1)</script>',
  totalAmount: 500,
  placedAt: '2026-11-05T00:00:00Z',
  items: [
    {
      productId: 'p',
      name: '<img src=x>',
      quantity: 1,
      amount: 500,
      variantName: null,
      options: ['大きめ'],
      note: '氷なし',
    },
  ],
} as Order
it('prints selections and notes as escaped text, without executable customer markup', () => {
  const html = orderPrintDocument(order, 'kitchen', 'Cafe')
  expect(html).toContain('&lt;script&gt;')
  expect(html).not.toContain('<script>')
  expect(html).toContain('&lt;img')
  expect(html).toContain('氷なし')
  expect(html).toContain('大きめ')
})
it('does not claim an unpaid order was paid', () => {
  expect(orderPrintDocument(order, 'receipt', 'Cafe')).toContain('未精算')
  expect(
    orderPrintDocument({ ...order, paymentStatus: 'paid' }, 'receipt', 'Cafe'),
  ).toContain('支払済み')
})
it('prints a named adjustment only on the receipt', () => {
  const discounted = {
    ...order,
    totalAmount: 400,
    discountAmount: 100,
    counterDiscountName: '<ランチ割>',
  }
  const receipt = orderPrintDocument(discounted, 'receipt', 'Cafe')
  expect(receipt).toContain('小計 500円')
  expect(receipt).toContain('&lt;ランチ割&gt; −100円')
  expect(receipt).toContain('合計 400円')
  expect(orderPrintDocument(discounted, 'kitchen', 'Cafe')).not.toContain('ランチ割')
})
