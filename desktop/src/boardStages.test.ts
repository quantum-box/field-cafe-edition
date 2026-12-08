import { expect, test } from 'vitest'
import { DEFAULT_BOARD_STAGES, boardSettingsFrom, boardStagesProblem, boardStep, groupOrderItems, itemGroupsProblem, newStageId, type BoardStage } from './boardStages'

const cafe: BoardStage[] = [
  { id: 'new', label: '受付', status: 'placed' },
  { id: 'cooking', label: '調理中', status: 'preparing' },
  { id: 'plating', label: '盛り付け', status: 'preparing' },
  { id: 'served', label: '提供済み', status: 'picked_up' },
]

test('finds the stage from the record, else from the status', () => {
  const next = (order: { status: string; boardStageId?: string }) => boardStep(cafe, order)?.next?.id
  expect(next({ status: 'placed' })).toBe('cooking')
  expect(next({ status: 'preparing' })).toBe('plating')
  expect(next({ status: 'preparing', boardStageId: 'plating' })).toBe('served')
  // 記録した段階と状態が合わない（ほかの画面で進めた）なら状態に従う。
  expect(next({ status: 'preparing', boardStageId: 'new' })).toBe('plating')
  // 飛ばす状態にいる注文は、その手前の段階に置く。
  expect(next({ status: 'ready' })).toBe('served')
  expect(boardStep(cafe, { status: 'served' })).toBeNull()
  expect(boardStep(cafe, { status: 'picked_up' })?.next).toBeNull()
})

test('falls back to the old board when the settings cannot be read', () => {
  expect(boardSettingsFrom({ orders: [] }).stages).toEqual(DEFAULT_BOARD_STAGES)
  expect(boardSettingsFrom({ stages: [{ id: 'x', label: 'X', status: 'shipped' }] }).stages).toEqual(DEFAULT_BOARD_STAGES)
  expect(boardSettingsFrom({ stages: cafe, revision: 3 })).toEqual({ stages: cafe, groups: [], revision: 3 })
})

test('explains a stage list Field would refuse', () => {
  expect(boardStagesProblem(cafe)).toBeNull()
  expect(boardStagesProblem(DEFAULT_BOARD_STAGES)).toBeNull()
  expect(boardStagesProblem([cafe[1], cafe[0], cafe[3]])).toContain('最初')
  expect(boardStagesProblem(cafe.slice(0, 3))).toContain('最後')
  expect(boardStagesProblem([cafe[0], { ...cafe[1], status: 'ready' }, { ...cafe[2], status: 'confirmed' }, cafe[3]])).toContain('戻らない')
  expect(boardStagesProblem([cafe[0], { ...cafe[1], label: ' ' }, cafe[3]])).toContain('名前')
  expect(newStageId([{ id: 'stage-1', label: 'a', status: 'placed' }])).toBe('stage-2')
})

test('splits items into the store groups, with the rest under その他', () => {
  const groups = [
    { id: 'drink', label: 'ドリンク', categories: ['コーヒー'] },
    { id: 'food', label: 'フード', categories: ['ケーキ'] },
    { id: 'goods', label: '物販', categories: ['グッズ'] },
  ]
  const items = [{ productId: 'cake' }, { productId: 'latte' }, { productId: 'unknown' }]
  const byProduct = { cake: 'ケーキ', latte: 'コーヒー' }
  expect(groupOrderItems(items, groups, byProduct)).toEqual([
    { label: 'ドリンク', items: [{ productId: 'latte' }] },
    { label: 'フード', items: [{ productId: 'cake' }] },
    { label: 'その他', items: [{ productId: 'unknown' }] },
  ])
  expect(groupOrderItems(items, [], byProduct)).toEqual([{ label: null, items }])
  expect(itemGroupsProblem([{ id: 'a', label: ' ', categories: [] }])).not.toBeNull()
  expect(itemGroupsProblem(groups)).toBeNull()
  expect(boardSettingsFrom({ stages: cafe, groups: [{ id: 'drink', label: 'ドリンク', categories: ['コーヒー', 1] }] }).groups)
    .toEqual([{ id: 'drink', label: 'ドリンク', categories: ['コーヒー'] }])
})
