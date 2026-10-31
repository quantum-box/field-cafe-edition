import { normalizeFieldOrder } from '../public-order/field-contract'
import { fieldOrderingBackend } from './field-backend'
import type { OrderingBackend } from './ordering-backend'
import { joinTable, refreshSharedOrder, syncRequest } from './order-sync'
import { PublicOrderApiError } from './upstream'

/** Field credentials remain in this Worker; Rust only coordinates the shared visit. */
export function bffOrderingBackend(): OrderingBackend {
  const field = fieldOrderingBackend(async (context) => { await joinTable(context) })
  return {
    ...field,
    async sharedSession() {
      try { return !!(await field.context()).stored.sync }
      catch (error) {
        if (error instanceof PublicOrderApiError && error.status === 401) return false
        throw error
      }
    },
    async resumeSession(publicToken) {
      if (!await field.resumeSession(publicToken)) return false
      const context = await field.context()
      // Existing individual sessions stay individual until the guest starts again.
      if (!context.stored.sync) return true
      try { await syncRequest(context, 'snapshot'); return true }
      catch (error) {
        if (error instanceof PublicOrderApiError && [401, 403].includes(error.status)) {
          throw new PublicOrderApiError(409, 'visit_ended', 'この卓の利用が終了しました。')
        }
        throw error
      }
    },
    async currentOrder() {
      const context = await field.context()
      if (!context.stored.sync) return field.currentOrder()
      const snapshot = await refreshSharedOrder(context)
      if (!snapshot.order) throw new PublicOrderApiError(404, 'no_order', 'まだ注文されていません。')
      return normalizeFieldOrder(snapshot.order)
    },
    async placeOrder(input) {
      if ((await field.context()).stored.sync) {
        throw new PublicOrderApiError(409, 'shared_checkout_required', 'この卓の共有カートから注文を確定してください。')
      }
      return field.placeOrder(input)
    },
    async endSession() {
      try {
        const context = await field.context()
        if (context.stored.sync) await syncRequest(context, 'leave', {})
      } catch (error) {
        if (!(error instanceof PublicOrderApiError) || ![401, 404, 410].includes(error.status)) throw error
      }
      await field.endSession()
    },
  }
}
