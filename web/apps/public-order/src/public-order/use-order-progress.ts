import { useMemo } from 'react'
import type { Order } from './api-contract'
import { normalizeFieldOrder } from './field-contract'
import { useSharedOrder } from './use-shared-order'
import { useOrderStatus } from './use-order-status'
import { getCurrentPublicOrder } from '../server/public-order.functions'

export function useOrderProgress(initialOrder: Order | null, realtime: boolean, publicToken: string) {
  const shared = useSharedOrder(realtime, publicToken)
  // An adopted KV session may already have an order that the new DO has never seen.
  const legacy = useOrderStatus(initialOrder, getCurrentPublicOrder, !shared.snapshot?.order)
  const order = useMemo(() => shared.snapshot?.order ? normalizeFieldOrder(shared.snapshot.order) : legacy.order, [shared.snapshot, legacy.order])
  return { order, error: shared.error || legacy.error }
}
