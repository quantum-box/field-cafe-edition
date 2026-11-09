import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { ChoiceSelect } from './ChoiceSelect'

afterEach(cleanup)

test('supports arrow keys and keeps one selected choice in the tab order', () => {
  function Form() {
    const [value, setValue] = useState('')
    return <ChoiceSelect label="性別" value={value} onChange={setValue} options={[
      { value: '', label: '未選択' }, { value: 'male', label: 'オス' }, { value: 'female', label: 'メス' },
    ]} />
  }
  const { container } = render(<Form />)
  fireEvent.keyDown(screen.getByRole('radio', { name: '未選択' }), { key: 'ArrowRight' })
  expect(screen.getByRole('radio', { name: 'オス' })).toHaveFocus()
  expect(screen.getByRole('radio', { name: 'オス' })).toHaveAttribute('aria-checked', 'true')
  expect(screen.getByRole('radio', { name: '未選択' })).toHaveAttribute('tabindex', '-1')
  fireEvent.keyDown(screen.getByRole('radio', { name: 'オス' }), { key: 'End' })
  expect(screen.getByRole('radio', { name: 'メス' })).toHaveAttribute('aria-checked', 'true')
  expect(container.querySelector('select')).toBeNull()
})
