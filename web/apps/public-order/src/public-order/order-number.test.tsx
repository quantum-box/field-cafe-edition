import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { callNumber } from '../../../../../shared/order-number'
import { OrderNumber } from './order-number'

describe('callNumber', () => {
  it('turns the 16-digit order number into four digits to call out', () => {
    expect(callNumber('SK-55e7a378fe4f31d0')).toBe('2960')
    expect(callNumber('SK-0000000000000001')).toBe('0001')
  })

  it('has no short form for a number it cannot read', () => {
    expect(callNumber(undefined)).toBeNull()
    expect(callNumber('01HZX8QW')).toBeNull()
  })
})

describe('OrderNumber', () => {
  it('shows the call number large and keeps the full number small', () => {
    render(<OrderNumber orderNumber="SK-55e7a378fe4f31d0" />)
    expect(screen.getByText('お呼び出し番号')).toBeTruthy()
    expect(screen.getByText('2960').className).toBe('order-number')
    expect(screen.getByText('注文番号 SK-55e7a378fe4f31d0')).toBeTruthy()
  })
})
