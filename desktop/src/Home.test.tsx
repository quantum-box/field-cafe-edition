import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'
import Home from './Home'

afterEach(cleanup)

function group(name: string) {
  return within(screen.getByRole('region', { name }))
}

test('lists the staff screens and moves to the one that is picked', () => {
  const onOpen = vi.fn()
  render(<Home onOpen={onOpen} />)

  const staff = group('スタッフの画面')
  for (const name of ['ドッグラン受付確認', '注文入力', '注文状況', 'メニュー管理', '顧客管理']) {
    expect(staff.getByRole('link', { name: new RegExp(`^${name}`) })).toBeInTheDocument()
  }
  // ホームからホームへのリンクは並べない。
  expect(staff.queryByRole('link', { name: /^ホーム/ })).not.toBeInTheDocument()

  fireEvent.click(staff.getByRole('link', { name: /^メニュー管理/ }))
  expect(onOpen).toHaveBeenCalledWith('menu')
})

/// 渡したら戻れない画面なので、押す前にそれが読めること。
test('opens the guest screens in a new tab and says so', () => {
  const onOpen = vi.fn()
  render(<Home onOpen={onOpen} />)

  const guest = group('お客さまへ渡す画面')
  expect(guest.getByText(/新しいタブで開きます/)).toBeInTheDocument()

  for (const [name, path] of [
    ['モバイルオーダー', '/order'],
    ['ドッグラン受付', '/reception'],
  ] as const) {
    const link = guest.getByRole('link', { name: new RegExp(`^${name}`) })
    expect(link).toHaveAttribute('href', path)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener')
    fireEvent.click(link)
  }

  // 別タブで開くので、いま見ている画面は動かさない。
  expect(onOpen).not.toHaveBeenCalled()
})
