import { useEffect, useState } from 'react'
import { readOrderAppearance, saveOrderAppearance, type OrderAppearance } from '../../shared/order-design'
export { ORDER_DESIGN_PRESETS, selectedOrderDesign, type OrderAppearance } from '../../shared/order-design'

export function useOrderAppearance() {
  const [appearance, setAppearance] = useState(readOrderAppearance)
  useEffect(() => {
    const refresh = () => setAppearance(readOrderAppearance())
    window.addEventListener('storage', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('storage', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [])
  const updateAppearance = (next: OrderAppearance) => {
    setAppearance(next)
    saveOrderAppearance(next)
  }
  return [appearance, updateAppearance] as const
}
