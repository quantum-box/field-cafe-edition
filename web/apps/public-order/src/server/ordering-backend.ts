/**
 * The port the public order screens are written against.
 *
 * One implementation is left: the Field API owns the entry points, the guest
 * session and the idempotency record, this Worker holds the session token it
 * hands back, and no store bearer exists to be stolen. The original `cafe`
 * backend — the Field Cafe Axum API reaching Field with the store's own
 * bearer — was retired on 2026-09-05 once the Field path had carried live
 * orders; the Cafe API no longer serves `/v1/public/order-*` at all.
 *
 * The port stays because the server functions are written against it: they
 * decide what a status means for the screen, so a 404 on a retired QR looks
 * the same to the router whatever answered.
 *
 * See `docs/src/tasks/in-progress/public-order-field-migration/design.md`.
 */
import type {
  Menu,
  Order,
  OrderEntryPoint,
  PlaceOrderInput,
  ProductSelections,
} from '../public-order/api-contract'
import { fieldOrderingBackend } from './field-backend'
import { bffOrderingBackend } from './bff-backend'
import { orderSyncEnabled } from './order-sync-config'

export interface StartedSession {
  entry: OrderEntryPoint
  /** RFC 3339, as the upstream reported it. */
  expiresAt: string
}

export interface OrderingBackend {
  sharedSession?(): Promise<boolean>
  /** Display values for a printed token. Never returns an identifier. */
  entryPoint(publicToken: string): Promise<OrderEntryPoint>
  /** Starts a guest session and puts the browser cookie on the response. */
  startSession(publicToken: string): Promise<StartedSession>
  /** Reuses only an unexpired session bound to this exact QR. */
  resumeSession(publicToken: string): Promise<boolean>
  menu(): Promise<Menu>
  /** Sizes and toppings behind one menu item; empty when it has none. */
  productSelections(productId: string): Promise<ProductSelections>
  placeOrder(input: PlaceOrderInput): Promise<Order>
  /** Throws 401/404/410 when this session has no order to show. */
  currentOrder(): Promise<Order>
  /** Idempotent: clears the browser cookie whether or not a session existed. */
  endSession(): Promise<void>
}

/**
 * One backend for one request.
 *
 * A fresh instance per call is deliberate. The Field backend remembers the
 * session token it just minted so that starting a session and reading the menu
 * in the same request does not have to go back to KV, and a Worker isolate
 * serves many customers — that memory must not outlive the request that filled
 * it.
 */
export function orderingBackend(): OrderingBackend {
  return orderSyncEnabled() ? bffOrderingBackend() : fieldOrderingBackend()
}
