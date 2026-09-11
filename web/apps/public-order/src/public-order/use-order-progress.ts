import { useMemo } from 'react'
import type { Order } from './api-contract'
import { normalizeFieldOrder } from './field-contract'
import { useSharedOrder } from './use-shared-order'
import { useOrderStatus } from './use-order-status'
import { getCurrentPublicOrder } from '../server/public-order.functions'

export function useOrderProgress(initialOrder: Order | null, realtime: boolean, publicToken: string) {
  const shared = useSharedOrder(realtime, publicToken)
  const legacy = useOrderStatus(initialOrder, getCurrentPublicOrder, !realtime)
  const order = useMemo(() => shared.terminated ? null : realtime && shared.snapshot
    ? shared.snapshot.order ? normalizeFieldOrder(shared.snapshot.order) : null
    : legacy.order, [realtime, shared.snapshot, shared.terminated, legacy.order])
  return { order, terminated: shared.terminated, error: shared.error || legacy.error, nextOrder: shared.nextOrder }
}
