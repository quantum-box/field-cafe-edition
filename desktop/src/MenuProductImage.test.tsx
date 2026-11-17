import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import MenuProductImage from './MenuProductImage'

afterEach(cleanup)

test('falls back after a failed image and retries a replacement URL', () => {
  const { rerender } = render(<MenuProductImage src="https://example.com/old.jpg" name="ラテ" />)
  fireEvent.error(screen.getByRole('img', { name: 'ラテ' }))
  expect(screen.getByText('写真なし')).toBeInTheDocument()
  rerender(<MenuProductImage src="https://example.com/new.jpg" name="ラテ" />)
  expect(screen.getByRole('img', { name: 'ラテ' })).toHaveAttribute('src', 'https://example.com/new.jpg')
})
