import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import OrderAppearanceSettings from './OrderAppearanceSettings'
import { readOrderAppearance } from '../../shared/order-design'

afterEach(() => { cleanup(); localStorage.clear() })

test('staff can save each design from menu management', () => {
  render(<OrderAppearanceSettings />)
  expect(screen.getByText('モバイルオーダーの表示設定')).toBeInTheDocument()
  for (const [name, layout, palette] of [
    ['A 写真カード', 'cards', 'forest'], ['B コンパクト一覧', 'list', 'standard'],
    ['C カテゴリ重視', 'categories', 'warm'], ['D 大きな文字', 'large', 'blue'],
  ]) {
    fireEvent.click(screen.getByRole('radio', { name: new RegExp(name), hidden: true }))
    expect(readOrderAppearance()).toEqual({ layout, palette })
  }
  cleanup()
  render(<OrderAppearanceSettings />)
  expect(screen.getByLabelText('メニューの並び方')).toHaveValue('large')
  expect(screen.getByLabelText('メニューの配色')).toHaveValue('blue')
})

test('invalid saved settings use defaults and staff can adjust individual fields', () => {
  localStorage.setItem('field-cafe.order-appearance.v1', '{broken')
  render(<OrderAppearanceSettings />)
  expect(screen.getByLabelText('メニューの並び方')).toHaveValue('cards')
  fireEvent.change(screen.getByLabelText('メニューの配色'), { target: { value: 'warm' } })
  expect(readOrderAppearance()).toEqual({ layout: 'cards', palette: 'warm' })
})
