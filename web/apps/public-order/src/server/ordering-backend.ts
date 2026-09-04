/**
 * The port the public order screens are written against.
 *
 * There are two implementations. `cafe` is the original: the Field Cafe Axum
 * API owns the entry points, the guest session and the idempotency record, and
 * reaches Field with the store's own bearer. `field` is where this is going:
 * the Field API owns all three, this Worker holds the session token it hands
 * back, and no store bearer exists to be stolen.
 *
 * Both throw `PublicOrderApiError` and let the server functions decide what a
 * status means for the screen, so a 404 on a retired QR looks the same to the
 * router no matter which backend answered. That is what makes the switch in
 * `orderingBackend` safe to flip and, for a while, to flip back.
 *
 * See `docs/src/tasks/in-progress/public-order-field-migration/design.md`.
 */
import { env } from 'cloudflare:workers'

import type {
  Menu,
  Order,
  OrderEntryPoint,
  PlaceOrderInput,
  ProductSelections,
} from '../public-order/api-contract'
import { parseOrderBackend, type OrderBackendName } from '../public-order/field-contract'
import { cafeOrderingBackend } from './cafe-backend'
import { fieldOrderingBackend } from './field-backend'

export interface StartedSession {
  entry: OrderEntryPoint
  /** RFC 3339, as the upstream reported it. */
  expiresAt: string
}

export interface OrderingBackend {
  readonly name: OrderBackendName
  /** Display values for a printed token. Never returns an identifier. */
  entryPoint(publicToken: string): Promise<OrderEntryPoint>
  /** Starts a guest session and puts the browser cookie on the response. */
  startSession(publicToken: string): Promise<StartedSession>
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
  return parseOrderBackend(env.FIELD_CAFE_ORDER_BACKEND) === 'field'
    ? fieldOrderingBackend()
    : cafeOrderingBackend()
}
