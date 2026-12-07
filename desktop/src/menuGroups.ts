import type { Menu, MenuEntry, MenuItem } from './api'

export interface MenuGroup {
  id: string
  name: string
  items: MenuEntry[]
}

/**
 * メニュー管理で付けたカテゴリ名を、Field の商品IDごとに引けるようにする。
 * Field の商品にカテゴリが付いていないときの見出しに使う。
 */
export function categoryNamesByProduct(admin: MenuItem[]): Record<string, string> {
  const byProduct: Record<string, string> = {}
  for (const entry of admin) {
    const name = entry.category?.trim()
    if (entry.storefrontProductId && name) byProduct[entry.storefrontProductId] = name
  }
  return byProduct
}

/**
 * Groups the menu the way Field ordered its categories, with anything
 * uncategorised kept at the end rather than dropped.
 */
export function groupByCategory(menu: Menu | null, categoryByProduct: Record<string, string> = {}): MenuGroup[] {
  if (!menu) return []

  const groups = menu.categories.map((category) => ({
    id: category.id,
    name: category.name,
    items: menu.items.filter((item) => item.categoryId === category.id),
  }))
  const known = new Set(menu.categories.map((category) => category.id))
  const uncategorised = menu.items.filter((item) => !item.categoryId || !known.has(item.categoryId))
  // Field にカテゴリが無い商品は、メニュー管理のカテゴリ名でまとめる（出てきた順）。
  const byName = new Map<string, MenuEntry[]>()
  const rest: MenuEntry[] = []
  for (const item of uncategorised) {
    const name = categoryByProduct[item.id]
    if (name) byName.set(name, [...(byName.get(name) ?? []), item])
    else rest.push(item)
  }
  for (const [name, entries] of byName) groups.push({ id: `admin:${name}`, name, items: entries })
  if (rest.length > 0) groups.push({ id: 'other', name: 'その他', items: rest })

  return groups.filter((group) => group.items.length > 0)
}
