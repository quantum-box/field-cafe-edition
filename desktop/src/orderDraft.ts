import type { ReceptionRecord, VisitType } from './api'
import type { Cart, SelectionsByProduct } from './cart'
import { sanitizeTally, type GuestTally } from './guestCounts'

/**
 * The order being keyed in, kept on this device so an accidental reload or a
 * closed tab does not throw it away. It is cleared once the order is placed
 * (or the staff member starts the next one) and expires after a few hours,
 * so a forgotten draft never turns up under the next day's guest.
 *
 * The Field order session id is kept with it: resending after a reload then
 * reuses the same session rather than looking like a new guest.
 */
export interface OrderDraft {
  sessionId: string
  cart: Cart
  /** Choices of the products in the cart, so prices show before they are refetched. */
  selections: SelectionsByProduct
  step: 'guest' | 'menu' | 'confirm'
  fulfillmentMethod: 'dine_in' | 'pickup'
  tableNumber: string
  customerName: string
  /**
   * The dog-run reception picked on step 1 and whether to use its meal
   * voucher. Without them a restored order would go out with no customer
   * link and no discount. The API checks the reception again on submit.
   */
  reception: ReceptionRecord | null
  applyMealVoucher: boolean
  /** 客層の人数（guestCounts.ts の GuestTally）。 */
  guests: GuestTally
  /** 来店区分（新規／既存）。聞いていなければ null。 */
  visitType: VisitType | null
}

interface StoredDraft extends OrderDraft {
  version: 1
  savedAt: number
}

const DRAFT_TTL_MS = 6 * 60 * 60 * 1000

function key(storeId: string | undefined, channel: string): string {
  return `field-cafe.order-draft.${storeId ?? 'none'}.${channel}`
}

export function loadOrderDraft(storeId: string | undefined, channel: string, now = Date.now()): OrderDraft | null {
  try {
    const raw = localStorage.getItem(key(storeId, channel))
    if (!raw) return null
    const stored = JSON.parse(raw) as Partial<StoredDraft>
    if (stored.version !== 1 || typeof stored.savedAt !== 'number' || now - stored.savedAt > DRAFT_TTL_MS) {
      localStorage.removeItem(key(storeId, channel))
      return null
    }
    if (!stored.cart || typeof stored.cart !== 'object' || typeof stored.sessionId !== 'string') return null
    return {
      sessionId: stored.sessionId,
      cart: stored.cart,
      selections: stored.selections ?? {},
      step: stored.step === 'menu' || stored.step === 'confirm' ? stored.step : 'guest',
      fulfillmentMethod: stored.fulfillmentMethod === 'pickup' ? 'pickup' : 'dine_in',
      tableNumber: typeof stored.tableNumber === 'string' ? stored.tableNumber : '',
      customerName: typeof stored.customerName === 'string' ? stored.customerName : '',
      reception: stored.reception && typeof stored.reception.receptionId === 'number' ? stored.reception : null,
      applyMealVoucher: stored.applyMealVoucher !== false,
      guests: sanitizeTally(stored.guests),
      visitType: stored.visitType === 'new' || stored.visitType === 'repeat' ? stored.visitType : null,
    }
  } catch {
    return null
  }
}

export function saveOrderDraft(storeId: string | undefined, channel: string, draft: OrderDraft, now = Date.now()): void {
  try {
    const stored: StoredDraft = { ...draft, version: 1, savedAt: now }
    localStorage.setItem(key(storeId, channel), JSON.stringify(stored))
  } catch {
    // Private mode or a full quota: the order still works, it just is not kept.
  }
}

export function clearOrderDraft(storeId: string | undefined, channel: string): void {
  try {
    localStorage.removeItem(key(storeId, channel))
  } catch {
    // Nothing to clear.
  }
}

/** Whether a draft holds anything worth restoring. */
export function hasDraftContent(draft: OrderDraft): boolean {
  return (
    Object.values(draft.cart).some((line) => line.quantity > 0) ||
    draft.tableNumber.trim() !== '' ||
    draft.customerName.trim() !== '' ||
    draft.reception !== null ||
    Object.keys(draft.guests).length > 0 ||
    draft.visitType !== null
  )
}
