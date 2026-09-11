import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { Cart, SelectionsByProduct } from '@field-cafe/ordering'
import { getProductSelections } from '../server/public-order.functions'

/** Shared lines cannot be priced until this device has their size/topping catalogue. */
export function useCartSelections(cart: Cart, selections: SelectionsByProduct, setSelections: Dispatch<SetStateAction<SelectionsByProduct>>) {
  const inFlight = useRef(new Set<string>())
  const [failed, setFailed] = useState<Set<string>>(() => new Set())
  const missing = [...new Set(Object.values(cart).map(line => line.productId))].filter(id => !selections[id])
  useEffect(() => {
    for (const id of missing) {
      if (inFlight.current.has(id) || failed.has(id)) continue
      inFlight.current.add(id)
      void getProductSelections({ data: { productId: id } }).then(value => {
        setSelections(current => ({ ...current, [id]: value }))
      }, () => setFailed(current => new Set([...current, id])))
        .finally(() => inFlight.current.delete(id))
    }
  }, [cart, selections, failed, setSelections])
  return {
    ready: missing.length === 0,
    error: missing.some(id => failed.has(id)),
    retry: () => setFailed(new Set()),
  }
}
