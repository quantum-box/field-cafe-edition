/**
 * The short number read out at the counter.
 *
 * Field's order number (`SK-55e7a378fe4f31d0`) is 16 hex digits: right for a
 * receipt, too long to call out or to tell a member of staff. Every screen that
 * shows an order derives the same four digits from it, so the number a guest
 * sees on their phone is the one staff see on the order board. It is not
 * unique: two orders can share it, which is why the full number stays on
 * screen in small type next to it.
 */
export function callNumber(orderNumber: string | null | undefined): string | null {
  const hex = orderNumber?.trim().match(/([0-9a-f]{8,})$/i)?.[1]
  if (!hex) return null
  return String(Number.parseInt(hex.slice(-8), 16) % 10000).padStart(4, '0')
}
