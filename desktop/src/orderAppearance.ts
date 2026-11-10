import { useState } from 'react'

export type OrderAppearance = {
  layout: 'list' | 'cards' | 'large'
  palette: 'standard' | 'warm' | 'forest'
}
const DEFAULT: OrderAppearance = { layout: 'cards', palette: 'standard' }
const KEY = 'field-cafe.order-appearance.v1'

/** Display preferences belong to this browser, never to the order payload. */
export function useOrderAppearance() {
  const [appearance, setAppearance] = useState<OrderAppearance>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null')
      return {
        layout: ['list', 'cards', 'large'].includes(saved?.layout) ? saved.layout : DEFAULT.layout,
        palette: ['standard', 'warm', 'forest'].includes(saved?.palette) ? saved.palette : DEFAULT.palette,
      }
    } catch { return DEFAULT }
  })
  const updateAppearance = (next: OrderAppearance) => {
    setAppearance(next)
    try { localStorage.setItem(KEY, JSON.stringify(next)) } catch { /* Private mode still allows switching. */ }
  }
  return [appearance, updateAppearance] as const
}
