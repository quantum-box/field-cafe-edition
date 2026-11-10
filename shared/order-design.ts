export type OrderAppearance = {
  layout: 'cards' | 'list' | 'categories' | 'large'
  palette: 'standard' | 'warm' | 'forest' | 'blue'
}

export const ORDER_DESIGN_PRESETS = [
  { id: 'a', name: 'A 写真カード', description: '写真を大きく、2列で表示', layout: 'cards', palette: 'forest' },
  { id: 'b', name: 'B コンパクト一覧', description: '小さな写真と商品を一覧に', layout: 'list', palette: 'standard' },
  { id: 'c', name: 'C カテゴリ重視', description: '左側のカテゴリから探す', layout: 'categories', palette: 'warm' },
  { id: 'd', name: 'D 大きな文字', description: '文字とボタンを大きく表示', layout: 'large', palette: 'blue' },
] as const satisfies readonly (OrderAppearance & { id: string; name: string; description: string })[]

export const DEFAULT_ORDER_APPEARANCE: OrderAppearance = { layout: 'cards', palette: 'forest' }
const STORAGE_KEY = 'field-cafe.order-appearance.v1'

export function selectedOrderDesign(appearance: OrderAppearance): string | undefined {
  return ORDER_DESIGN_PRESETS.find(preset =>
    preset.layout === appearance.layout && preset.palette === appearance.palette)?.id
}

/** Existing individually chosen layouts and palettes remain valid. */
export function readOrderAppearance(): OrderAppearance {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
    return {
      layout: ['cards', 'list', 'categories', 'large'].includes(saved?.layout) ? saved.layout : DEFAULT_ORDER_APPEARANCE.layout,
      palette: ['standard', 'warm', 'forest', 'blue'].includes(saved?.palette) ? saved.palette : DEFAULT_ORDER_APPEARANCE.palette,
    }
  } catch {
    return { ...DEFAULT_ORDER_APPEARANCE }
  }
}

export function saveOrderAppearance(appearance: OrderAppearance): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(appearance)) } catch { /* Switching remains usable without storage. */ }
}
