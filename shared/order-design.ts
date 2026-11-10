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
export function selectedOrderDesign(appearance: OrderAppearance): string | undefined {
  return ORDER_DESIGN_PRESETS.find(preset =>
    preset.layout === appearance.layout && preset.palette === appearance.palette)?.id
}

/** Validate server data and keep old menus without settings compatible. */
export function normalizeOrderAppearance(value: unknown): OrderAppearance {
  const saved = value as Partial<OrderAppearance> | null | undefined
  const layout = saved?.layout ?? DEFAULT_ORDER_APPEARANCE.layout
  const palette = saved?.palette ?? DEFAULT_ORDER_APPEARANCE.palette
  return {
    layout: ['cards', 'list', 'categories', 'large'].includes(layout) ? layout : DEFAULT_ORDER_APPEARANCE.layout,
    palette: ['standard', 'warm', 'forest', 'blue'].includes(palette) ? palette : DEFAULT_ORDER_APPEARANCE.palette,
  }
}
