import { describe, expect, it } from 'vitest'
import { draftVariants, variantsInput, variantsNeedSaving } from './menuVariants'

const saved = [
  { id: 'var_blue', code: 'VAR-blue', name: 'ブルーベリー', status: 'ACTIVE', unitAmount: 650, currency: 'JPY' },
  { id: 'var_kiwi', code: 'VAR-kiwi', name: 'キウイ', status: 'ACTIVE', unitAmount: 700, currency: 'JPY' },
  { id: 'var_old', code: 'VAR-old', name: 'バナナ', status: 'ARCHIVED', unitAmount: 650, currency: 'JPY' },
]

describe('menu variants', () => {
  it('fills the form without stopped flavours, leaving same-price ones blank', () => {
    expect(draftVariants(saved, 650).map((row) => [row.name, row.price])).toEqual([
      ['ブルーベリー', ''],
      ['キウイ', '700'],
    ])
  })

  it('sends new rows, and stops the removed ones', () => {
    const loaded = draftVariants(saved, 650)
    const rows = [loaded[1], { name: ' マンゴー ', price: '720' }]
    expect(variantsInput(rows, loaded)).toEqual([
      { id: 'var_kiwi', code: 'VAR-kiwi', name: 'キウイ', price: 700, status: 'ACTIVE' },
      { id: undefined, code: undefined, name: 'マンゴー', price: 720, status: 'ACTIVE' },
      { id: 'var_blue', code: 'VAR-blue', name: 'ブルーベリー', price: null, status: 'ARCHIVED' },
    ])
  })

  it('refuses blanks, repeats and bad prices', () => {
    expect(() => variantsInput([{ name: ' ', price: '' }], [])).toThrow()
    expect(() => variantsInput([{ name: 'A', price: '' }, { name: 'A', price: '' }], [])).toThrow()
    expect(() => variantsInput([{ name: 'A', price: '-1' }], [])).toThrow()
    expect(() => variantsInput([{ name: 'A', price: '1.5' }], [])).toThrow()
  })

  it('saves same-price flavours again when only the menu price changes', () => {
    const loaded = draftVariants(saved, 650)
    expect(variantsNeedSaving(loaded, loaded, 650, 650)).toBe(false)
    expect(variantsNeedSaving(loaded, loaded, 650, 680)).toBe(true)
    const priced = loaded.filter((row) => row.price !== '')
    expect(variantsNeedSaving(priced, priced, 650, 680)).toBe(false)
  })
})
