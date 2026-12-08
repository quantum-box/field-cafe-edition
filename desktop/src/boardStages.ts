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

export interface BoardSettings {
  stages: BoardStage[]
  revision: number
}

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
  return {
    stages: stages.length >= 2 ? stages : DEFAULT_BOARD_STAGES,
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
