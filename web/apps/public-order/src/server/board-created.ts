import { normalizeFieldOrder } from '../public-order/field-contract'

// Construct an allowlisted staff card from the committed Field response only.
// Never forward the checkout URL, session, raw request or payment credentials.
export function createdCard(header: string | null, result: unknown, body: BodyInit | null | undefined): string | undefined {
  const match = /^(\d{13})\.(qr|kiosk)\.([a-f0-9]{64}|)$/u.exec(header ?? '')
  if (!match || !result || typeof result !== 'object') return
  const raw = result as Record<string, unknown>
  if (raw.status !== 'placed' || raw.payment_status !== 'unpaid' || raw.checkout_url ||
      !Number.isSafeInteger(raw.total_nanodollar) || !Array.isArray(raw.items) || !raw.items.length ||
      !raw.items.every(line => line?.id && line.product_id && line.product_name &&
        Number.isSafeInteger(line.quantity) && line.quantity > 0 && Number.isSafeInteger(line.subtotal_nanodollar))) return
  const customer = typeof body === 'string' ? JSON.parse(body)?.customer_name : null
  const normalized = normalizeFieldOrder(raw, typeof customer === 'string' ? customer : null)
  const lines = raw.items
  if (!normalized.orderId || !normalized.orderNumber || !normalized.placedAt || normalized.items.length !== lines.length) return
  const message = JSON.stringify({
    type: 'created', checkedOutMs: Number(match[1]), storeKey: match[3],
    order: {
      orderId: normalized.orderId, orderNumber: normalized.orderNumber,
      status: normalized.status, paymentStatus: normalized.paymentStatus,
      channel: match[2] === 'qr' ? 'self' : 'kiosk',
      fulfillmentMethod: raw.fulfillment_method, tableNumber: raw.table_number ?? null,
      customerName: normalized.customerName, totalAmount: normalized.totalAmount,
      placedAt: normalized.placedAt, updatedAt: normalized.placedAt, servedItemIds: [],
      items: normalized.items.map((item, i) => ({ ...item, itemId: lines[i].id })),
    },
  })
  return new TextEncoder().encode(message).length <= 64 * 1024 ? message : undefined
}
