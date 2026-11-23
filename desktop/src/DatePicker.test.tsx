import { useState } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, test } from 'vitest'
import { DatePicker } from './DatePicker'

afterEach(cleanup)

function Form() {
  const [value, setValue] = useState('2024-02-10')
  return <DatePicker label="生年月日" value={value} onChange={setValue} />
}

test('selects a leap day, preserves the selected month, and clears the date', () => {
  render(<Form />)
  const trigger = screen.getByRole('button', { name: '生年月日' })
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole('button', { name: '2024年2月29日' }))
  expect(trigger).toHaveTextContent('2024/02/29')
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(trigger).toHaveFocus()
  fireEvent.click(trigger)
  expect(screen.getByRole('button', { name: '2024年2月29日' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByRole('button', { name: '日付をクリア' }))
  expect(trigger).toHaveTextContent('日付を選択')
})

test('navigates months and years and dismisses with Escape', () => {
  render(<Form />)
  fireEvent.click(screen.getByRole('button', { name: '生年月日' }))
  fireEvent.click(screen.getByRole('button', { name: '前の月' }))
  fireEvent.change(screen.getByRole('textbox', { name: '年' }), { target: { value: '2000' } })
  expect(screen.getByRole('button', { name: '2000年1月31日' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: '次の月' }))
  expect(screen.getByRole('button', { name: '2000年2月29日' })).toBeInTheDocument()
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

test('the year can be erased and typed again', () => {
  render(<Form />)
  fireEvent.click(screen.getByRole('button', { name: '生年月日' }))
  const year = screen.getByRole('textbox', { name: '年' })
  fireEvent.change(year, { target: { value: '' } })
  expect(year).toHaveValue('')
  fireEvent.change(year, { target: { value: '２０１９' } })
  expect(year).toHaveValue('2019')
  fireEvent.click(screen.getByRole('button', { name: '2019年2月14日' }))
  expect(screen.getByRole('button', { name: '生年月日' })).toHaveTextContent('2019/02/14')
})
