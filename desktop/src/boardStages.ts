/**
 * 注文ボードの段階。名前と並びは店ごとに Field で決め、それぞれが注文の状態の
 * どれかにあたる。同じ状態の段階を並べたり（「調理中」「盛り付け」）、使わない
 * 状態を飛ばしたり（「注文を確認」）できる。決め方は Field の `current_index` と同じ。
 */
export type BoardStatus = 'placed' | 'confirmed' | 'preparing' | 'ready' | 'picked_up'

export interface BoardStage {
  id: string
  label: string
  status: BoardStatus
}

/**
 * 注文の品目のまとめ（例: ドリンク・フード）。割り当てたメニューのカテゴリの品目を、
 * この名前の見出しの下に出す。どのまとめにも入らない品目は最後に「その他」。
 */
export interface ItemGroup {
  id: string
  label: string
  categories: string[]
}

export interface ServingChecklistSettings {
  includedItems: string[]
  checkOptions: boolean
}

export interface BoardSettings {
  stages: BoardStage[]
  /** 空なら品目を分けずに出す。 */
  groups: ItemGroup[]
  /** 追加のチェックを使う商品だけが入る。旧版からは返らない。 */
  servingChecklists?: Record<string, ServingChecklistSettings>
  revision: number
}

/** どのまとめにも入らない品目の見出し。 */
export const OTHER_ITEMS_LABEL = 'その他'

/** 状態の進む順。 */
export const BOARD_STATUSES: { value: BoardStatus; label: string }[] = [
  { value: 'placed', label: '受付済み' },
  { value: 'confirmed', label: '確認済み' },
  { value: 'preparing', label: '準備中' },
  { value: 'ready', label: 'できあがり' },
  { value: 'picked_up', label: 'お渡し済み' },
]

const rank = (status: string) => BOARD_STATUSES.findIndex(entry => entry.value === status)

/** これまでの注文ボードと同じ段階。段階を読めないうちはこれを使う。 */
export const DEFAULT_BOARD_STAGES: BoardStage[] = BOARD_STATUSES.map(entry => ({ id: entry.value, label: entry.label, status: entry.value }))

/** GET /v1/order-board の応答を読む。形が崩れていれば決まりの段階。 */
export function boardSettingsFrom(body: unknown): BoardSettings {
  const source = body && typeof body === 'object' ? (body as Record<string, unknown>) : {}
  const stages = Array.isArray(source.stages)
    ? source.stages.flatMap(stage => {
        if (!stage || typeof stage !== 'object') return []
        const { id, label, status } = stage as Record<string, unknown>
        if (typeof id !== 'string' || typeof label !== 'string' || typeof status !== 'string' || rank(status) < 0) return []
        return [{ id, label, status: status as BoardStatus }]
      })
    : []
  const groups = Array.isArray(source.groups)
    ? source.groups.flatMap(group => {
        if (!group || typeof group !== 'object') return []
        const { id, label, categories } = group as Record<string, unknown>
        if (typeof id !== 'string' || typeof label !== 'string' || !Array.isArray(categories)) return []
        return [{ id, label, categories: categories.filter((name): name is string => typeof name === 'string') }]
      })
    : []
  const checklists = source.servingChecklists
  const servingChecklists = checklists && typeof checklists === 'object' && !Array.isArray(checklists)
    && Object.values(checklists).every(setting => setting && typeof setting.checkOptions === 'boolean'
      && Array.isArray(setting.includedItems) && setting.includedItems.every((name: unknown) => typeof name === 'string'))
    ? checklists as BoardSettings['servingChecklists']
    : undefined
  return {
    ...(servingChecklists && { servingChecklists }),
    stages: stages.length >= 2 ? stages : DEFAULT_BOARD_STAGES,
    groups,
    revision: typeof source.revision === 'number' ? source.revision : 0,
  }
}

/** 注文が今いる段階と次の段階。注文ボードに出ない状態なら null。 */
export function boardStep(
  stages: readonly BoardStage[],
  order: { status: string; boardStageId?: string | null },
): { current: BoardStage; next: BoardStage | null } | null {
  const statusRank = rank(order.status)
  if (statusRank < 0) return null
  let index = stages.findIndex(stage => stage.id === order.boardStageId && stage.status === order.status)
  if (index < 0) index = stages.findIndex(stage => stage.status === order.status)
  if (index < 0) {
    index = 0
    stages.forEach((stage, at) => {
      if (rank(stage.status) < statusRank) index = at
    })
  }
  return { current: stages[index], next: stages[index + 1] ?? null }
}

/** 保存できない並びの理由。保存できれば null。Field の検査と同じ決まり。 */
export function boardStagesProblem(stages: readonly BoardStage[]): string | null {
  if (stages.length < 2 || stages.length > 10) return '段階は 2〜10 個にしてください。'
  if (stages[0].status !== 'placed') return '最初の段階は「受付済み」にあたるものにしてください。'
  if (stages[stages.length - 1].status !== 'picked_up') return '最後の段階は「お渡し済み」にあたるものにしてください。'
  if (stages.filter(stage => stage.status === 'picked_up').length !== 1) return '「お渡し済み」にあたる段階は最後の 1 つだけにしてください。'
  for (const [index, stage] of stages.entries()) {
    const label = stage.label.trim()
    if (!label || [...label].length > 20) return '段階の名前は 1〜20 文字で入れてください。'
    if (index > 0 && rank(stage.status) < rank(stages[index - 1].status)) return '段階は、注文の状態が前に戻らない順に並べてください。'
  }
  return null
}

/** 新しい段階の ID。店の中で重ならない英小文字と数字。 */
export function newStageId(stages: readonly BoardStage[]): string {
  for (let n = 1; ; n += 1) {
    const id = `stage-${n}`
    if (!stages.some(stage => stage.id === id)) return id
  }
}

/**
 * 品目をまとめごとに分ける。まとめが無ければ見出し無しの 1 つ。品目の無いまとめは
 * 出さず、どのまとめにも入らない品目は最後に「その他」へ。
 */
export function groupOrderItems<T extends { productId: string }>(
  items: readonly T[],
  groups: readonly ItemGroup[],
  categoryByProduct: Readonly<Record<string, string>>,
): { label: string | null; items: T[] }[] {
  if (groups.length === 0) return [{ label: null, items: [...items] }]
  const sections = [...groups.map(group => ({ label: group.label, items: [] as T[] })), { label: OTHER_ITEMS_LABEL, items: [] as T[] }]
  for (const item of items) {
    const category = categoryByProduct[item.productId]
    const index = category === undefined ? -1 : groups.findIndex(group => group.categories.includes(category))
    sections[index < 0 ? groups.length : index].items.push(item)
  }
  return sections.filter(section => section.items.length > 0)
}

/** 保存できないまとめの理由。保存できれば null。Field の検査と同じ決まり。 */
export function itemGroupsProblem(groups: readonly ItemGroup[]): string | null {
  if (groups.length > 10) return 'まとめは 10 個までにしてください。'
  for (const group of groups) {
    const label = group.label.trim()
    if (!label || [...label].length > 20) return 'まとめの名前は 1〜20 文字で入れてください。'
  }
  return null
}

/** 新しいまとめの ID。店の中で重ならない英小文字と数字。 */
export function newGroupId(groups: readonly ItemGroup[]): string {
  for (let n = 1; ; n += 1) {
    const id = `group-${n}`
    if (!groups.some(group => group.id === id)) return id
  }
}
