import type { Order } from './api'

const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]!,
  )
const yen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

/** Values from orders are text, never markup. Printing never records a payment. */
export function orderPrintDocument(
  order: Order,
  kind: 'kitchen' | 'receipt',
  storeName: string,
): string {
  const title =
    kind === 'kitchen'
      ? '厨房伝票'
      : order.paymentStatus === 'paid'
        ? 'お会計明細（支払済み）'
        : 'お会計明細（未精算）'
  const lines = order.items
    .map(
      (item) =>
        `<tr><td>${escape(item.name)}${[
          item.variantName,
          ...(item.options ?? []),
          item.note,
        ]
          .filter(Boolean)
          .map((value) => `<small>${escape(value!)}</small>`)
          .join(
            '',
          )}</td><td>${item.quantity}</td>${kind === 'receipt' ? `<td>${yen(item.amount)}</td>` : ''}</tr>`,
    )
    .join('')
  const discount = order.discountAmount ?? 0
  const adjustment =
    kind === 'receipt' && discount > 0
      ? `<p>小計 ${yen(order.totalAmount + discount)}<br>${escape(order.counterDiscountName || '値引き')} −${yen(discount)}</p>`
      : ''
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title><style>@page{size:80mm auto;margin:4mm}body{font:14px sans-serif;color:#000;width:72mm;margin:0 auto}h1{font-size:20px}small{display:block}table{width:100%;border-collapse:collapse}td{padding:8px 0;border-bottom:1px dashed #777;vertical-align:top}td:last-child{text-align:right}.total{font-size:20px;text-align:right}</style></head><body><h1>${title}</h1><p>${escape(storeName)}</p><p>注文番号 ${escape(order.orderNumber || order.orderId)}<br>卓 ${escape(order.tableNumber || '指定なし')}<br>${escape(order.customerName || '')}<br>${escape(new Date(order.placedAt).toLocaleString('ja-JP'))}</p><table>${lines}</table>${adjustment}${kind === 'receipt' ? `<p class="total">合計 ${yen(order.totalAmount)}</p><p>会計状態: ${escape(order.paymentStatus)}</p>` : ''}</body></html>`
}

export function printOrder(
  order: Order,
  kind: 'kitchen' | 'receipt',
  storeName: string,
): void {
  const frame = document.createElement('iframe')
  frame.title = kind === 'kitchen' ? '厨房伝票の印刷' : 'お会計明細の印刷'
  frame.style.cssText =
    'position:fixed;width:1px;height:1px;left:-10000px;border:0'
  frame.onload = () => {
    const target = frame.contentWindow
    if (!target) {
      frame.remove()
      return
    }
    target.addEventListener('afterprint', () => frame.remove(), { once: true })
    target.focus()
    target.print()
    window.setTimeout(() => frame.remove(), 60_000)
  }
  frame.srcdoc = orderPrintDocument(order, kind, storeName)
  document.body.append(frame)
}
