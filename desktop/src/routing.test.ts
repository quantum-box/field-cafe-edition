import { expect, test } from 'vitest'
import { viewFromPath, VIEW_PATHS, VIEW_TITLES } from './routing'

test('reads the screen out of the address', () => {
  expect(viewFromPath('/menu')).toBe('menu')
  expect(viewFromPath('/staff-order')).toBe('staff-order')
  expect(viewFromPath('/customers')).toBe('customers')
})

/// 静的ホスティングの fallback は打ち間違いも index.html で返す。開いた人が
/// そのまま操作できるよう、知らない経路と `/` は既定の画面にする。
test('falls back to the guest screen for the root and for anything unknown', () => {
  expect(viewFromPath('/')).toBe('order')
  expect(viewFromPath('')).toBe('order')
  expect(viewFromPath('/menyu')).toBe('order')
  expect(viewFromPath('/menu/items')).toBe('order')
})

test('ignores a trailing slash', () => {
  expect(viewFromPath('/menu/')).toBe('menu')
})

/// 経路が1階層を超えると、`base: './'` のままでは資産の参照がずれる。
test('keeps every path to a single segment', () => {
  for (const path of Object.values(VIEW_PATHS)) {
    expect(path).toMatch(/^\/[a-z-]+$/)
  }
})

test('names every screen', () => {
  expect(Object.keys(VIEW_TITLES).sort()).toEqual(Object.keys(VIEW_PATHS).sort())
})
