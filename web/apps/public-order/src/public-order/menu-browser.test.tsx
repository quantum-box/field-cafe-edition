import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { changeLineQuantity } from '@field-cafe/ordering'
import { MenuStep } from './menu-browser'

afterEach(cleanup)
const groups = [
  { id: 'drinks', name: 'ドリンク', items: [{ id: 'coffee', name: 'カフェラテ', description: '香り豊かな Coffee', price: 500, categoryId: 'drinks' }] },
  { id: 'food', name: 'フード', items: [{ id: 'cake', name: 'チーズケーキ', description: null, price: 600, categoryId: 'food' }] },
]
const props = { groups, cart: {}, error: null, loadingChoices: null, disabled: false, onAdd: vi.fn(), onRemove: vi.fn(), onEditCart: vi.fn() }
it('combines category and normalized search and provides a way out of empty results', () => {
  render(<MenuStep {...props} />)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'ＣＯＦＦＥＥ' } })
  expect(screen.getByRole('heading', { name: 'カフェラテ' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'チーズケーキ' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /^フード$/ }))
  expect(screen.getByText('該当する商品がありません')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'すべてのメニューを見る' }))
  expect(screen.getByRole('heading', { name: 'チーズケーキ' })).toBeInTheDocument()
  expect(screen.getByRole('searchbox')).toHaveValue('')
})
it('directs configured products to cart editing rather than removing an arbitrary size', () => {
  const cart = changeLineQuantity({}, 'coffee', 1, { variantId: 'large', optionIds: [] })
  render(<MenuStep {...props} cart={cart} />)
  fireEvent.click(screen.getByRole('button', { name: 'カフェラテのカートを編集' }))
  expect(props.onEditCart).toHaveBeenCalledOnce()
  expect(props.onRemove).not.toHaveBeenCalled()
})
it('prevents mutations while a shared operation is pending', () => {
  render(<MenuStep {...props} disabled cart={changeLineQuantity({}, 'coffee', 1)} />)
  expect(screen.getByRole('button', { name: 'カフェラテを1つ追加' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'カフェラテを1つ減らす' })).toBeDisabled()
})

it('shows a sold-out product and prevents adding it while allowing removal', () => {
  const unavailable = [{ ...groups[0], items: [{ ...groups[0].items[0], orderable: false }] }]
  render(<MenuStep {...props} groups={unavailable} cart={changeLineQuantity({}, 'coffee', 1)} />)
  expect(screen.getByText('売切れ')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'カフェラテを1つ追加' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'カフェラテを1つ減らす' })).toBeEnabled()
})

it('says outside the sale period rather than sold out for a limited item', () => {
  const ended = [{ ...groups[0], items: [{ ...groups[0].items[0], orderable: false, outsideSalePeriod: true }] }]
  render(<MenuStep {...props} groups={ended} />)
  expect(screen.getByText('販売期間外')).toBeInTheDocument()
  expect(screen.queryByText('売切れ')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'カフェラテを1つ追加' })).toBeDisabled()
})

it('shows the product photo alongside its name and price', () => {
  const photographed = [{ ...groups[0], items: [{ ...groups[0].items[0], imageUrls: ['https://field.example/photo'] }] }]
  render(<MenuStep {...props} groups={photographed} />)
  expect(screen.getByRole('img', { name: 'カフェラテ' })).toHaveAttribute('src', 'https://field.example/photo')
  expect(screen.getByRole('button', { name: 'カフェラテを1つ追加' })).toBeEnabled()
})

it('matches hiragana queries and clears filters without changing the cart', () => {
  render(<MenuStep {...props} />)
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'らて' } })
  expect(screen.getByRole('heading', { name: 'カフェラテ' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'チーズケーキ' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '条件をクリア' }))
  expect(screen.getByRole('heading', { name: 'チーズケーキ' })).toBeInTheDocument()
})

it('applies server appearance changes and ignores old device preferences', () => {
  localStorage.setItem('field-cafe.order-appearance.v1', JSON.stringify({ layout: 'large', palette: 'blue' }))
  const { container, rerender } = render(<MenuStep {...props} appearance={{ layout: 'cards', palette: 'forest' }} />)
  expect(container.querySelector('.menu-browser')).toHaveAttribute('data-design', 'a')
  rerender(<MenuStep {...props} appearance={{ layout: 'list', palette: 'standard' }} />)
  expect(container.querySelector('.menu-browser')).toHaveAttribute('data-design', 'b')
  expect(screen.queryByText('デザイン')).not.toBeInTheDocument()
  expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument()
  localStorage.clear()
})
