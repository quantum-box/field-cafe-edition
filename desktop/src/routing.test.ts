import { expect, test } from 'vitest'
import {
  DEFAULT_VIEW,
  tenantFromPath,
  viewPath,
  GUEST_VIEWS,
  isGuestView,
  STAFF_VIEWS,
  viewFromPath,
  VIEW_PATHS,
  VIEW_TITLES,
} from './routing'

test('reads the screen out of the address', () => {
  expect(viewFromPath('/')).toBe('home')
  expect(viewFromPath('/menu')).toBe('menu')
  expect(viewFromPath('/staff-order')).toBe('staff-order')
  expect(viewFromPath('/customers')).toBe('customers')
  expect(viewFromPath('/order')).toBe('order')
})

/// 静的ホスティングの fallback は打ち間違いも index.html で返す。開いた人が
/// そのまま操作できるよう、知らない経路は既定の画面にする。
test('falls back to the default screen for anything unknown', () => {
  expect(viewFromPath('')).toBe(DEFAULT_VIEW)
  expect(viewFromPath('/menyu')).toBe(DEFAULT_VIEW)
  expect(viewFromPath('/menu/items')).toBe(DEFAULT_VIEW)
})

/// お客さま画面はヘッダーを描かない（App.tsx）。既定がそちらだと、`/` を開いた
/// スタッフがどこへも行けなくなる。
test('lands on the console home when nothing names a screen', () => {
  expect(DEFAULT_VIEW).toBe('home')
  expect(isGuestView(DEFAULT_VIEW)).toBe(false)
  expect(VIEW_PATHS[DEFAULT_VIEW]).toBe('/')
})

test('ignores a trailing slash', () => {
  expect(viewFromPath('/menu/')).toBe('menu')
})

/// 経路が1階層を超えると、`base: './'` のままでは資産の参照がずれる。
/// ホームだけは階層を持たない `/` である。
test('keeps every path to a single segment at most', () => {
  for (const path of Object.values(VIEW_PATHS)) {
    expect(path).toMatch(/^\/[a-z-]*$/)
  }
})

test('names every screen', () => {
  expect(Object.keys(VIEW_TITLES).sort()).toEqual(Object.keys(VIEW_PATHS).sort())
})

/// どちらの側かで開き方が変わるので、取りこぼしがあると画面が出なくなる。
test('puts every screen on exactly one side', () => {
  expect([...GUEST_VIEWS, ...STAFF_VIEWS].sort()).toEqual(Object.keys(VIEW_PATHS).sort())
  for (const view of GUEST_VIEWS) expect(isGuestView(view)).toBe(true)
  for (const view of STAFF_VIEWS) expect(isGuestView(view)).toBe(false)
})


test('parses tenant URLs without confusing the tenant and view', () => {
  expect(tenantFromPath('/t/tn_test/menu')).toBe('tn_test')
  expect(viewFromPath('/t/tn_test/menu')).toBe('menu')
  expect(viewFromPath('/t/tn_test')).toBe('home')
  expect(viewPath('customers', 'tn_test')).toBe('/t/tn_test/customers')
  expect(viewPath('home', 'tn_test')).toBe('/t/tn_test')
  expect(tenantFromPath('/t/%2F/menu')).toBeNull()
  expect(tenantFromPath('/t/%/menu')).toBeNull()
})

test('recognizes menu editor pages within the menu section', () => {
  expect(viewFromPath('/menu/new')).toBe('menu')
  expect(viewFromPath('/t/tn_test/menu/prod_latte/edit')).toBe('menu')
})
