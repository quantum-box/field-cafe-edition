import '@testing-library/jest-dom/vitest'
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import App from './App'
import { StoreSelectionContext } from './auth/storeSelection'
import { selectStore } from './auth/session'
import { defaultRoutes, mockApi } from './test/mockApi'

beforeEach(() => {
  window.history.replaceState(null, '', '/')
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  selectStore(null)
})

function mockEmptyMenu() {
  mockApi(defaultRoutes())
}

/** ヘッダーのタブ。ホームにも同じ行き先のカードが並ぶので、探す先を絞る。 */
function tab(name: string) {
  const navigation = screen.getByRole('navigation', { name: '画面の切り替え' })
  const group = ['注文入力', '注文状況', '厨房モニター'].includes(name)
    ? '注文'
    : name === 'ドッグラン受付確認'
      ? '受付'
      : ['モバイルオーダー', 'ドッグラン受付'].includes(name)
        ? 'お客さま用'
        : null
  if (group) {
    const summary = within(navigation).getByText(group, {
      selector: 'summary',
    })
    summary.closest('details')!.open = true
  }
  return within(navigation).getByRole('link', {
    name,
  })
}

/// お客さま画面はヘッダーを持たないので、`/` はスタッフ側でなければならない。
test('opens on the console home', async () => {
  mockEmptyMenu()
  render(<App />)

  expect(
    await screen.findByRole('heading', { name: 'ホーム', level: 1 }),
  ).toBeInTheDocument()
})

test('switches between the staff screens', async () => {
  mockEmptyMenu()
  render(<App />)
  await screen.findByRole('heading', { name: 'ホーム', level: 1 })

  fireEvent.click(tab('注文入力'))
  expect(
    screen.getByRole('heading', { name: '注文を入力する', level: 1 }),
  ).toBeInTheDocument()

  fireEvent.click(tab('メニュー管理'))
  expect(
    await screen.findByRole('heading', { name: 'メニュー管理', level: 1 }),
  ).toBeInTheDocument()

  fireEvent.click(tab('ドッグラン受付確認'))
  expect(
    await screen.findByRole('heading', {
      name: 'ドッグラン受付確認',
      level: 1,
    }),
  ).toBeInTheDocument()
  expect(window.location.pathname).toBe('/reception-review')

  fireEvent.click(tab('顧客管理'))
  expect(
    await screen.findByRole('heading', { name: '顧客管理', level: 1 }),
  ).toBeInTheDocument()

  fireEvent.click(tab('ホーム'))
  expect(
    await screen.findByRole('heading', { name: 'ホーム', level: 1 }),
  ).toBeInTheDocument()
  expect(window.location.pathname).toBe('/')
})

/// お客さま画面はこのタブを置き換えず、履歴の空な新しいタブで開く。
test('opens the guest screens in a tab of their own', async () => {
  mockEmptyMenu()
  render(<App />)
  await screen.findByRole('heading', { name: 'ホーム', level: 1 })

  for (const [name, path] of [
    ['モバイルオーダー', '/order'],
    ['ドッグラン受付', '/reception'],
  ] as const) {
    const link = tab(name)
    expect(link).toHaveAttribute('href', path)
    expect(link).toHaveAttribute('target', '_blank')
    expect(link).toHaveAttribute('rel', 'noopener')
  }

  // 押しても、いま見ている管理画面はそのまま残る。
  expect(window.location.pathname).toBe('/')
})

/// 端末をお客さまへ渡している間、管理画面へ入る手がかりを画面に残さない。
test('shows no way back to the staff screens while a guest screen is open', async () => {
  mockEmptyMenu()
  window.history.replaceState(null, '', '/order')
  render(<App />)

  expect(
    await screen.findByRole('heading', { name: 'ご注文', level: 1 }),
  ).toBeInTheDocument()
  expect(
    screen.queryByRole('navigation', { name: '画面の切り替え' }),
  ).not.toBeInTheDocument()
  expect(
    screen.queryByRole('link', { name: 'メニュー管理' }),
  ).not.toBeInTheDocument()
  expect(screen.queryByRole('link', { name: 'ホーム' })).not.toBeInTheDocument()
})

test('opens the dog run reception without the staff header too', async () => {
  mockEmptyMenu()
  window.history.replaceState(null, '', '/reception')
  render(<App />)

  expect(
    await screen.findByRole('heading', { name: 'ドッグラン受付', level: 1 }),
  ).toBeInTheDocument()
  expect(
    screen.queryByRole('navigation', { name: '画面の切り替え' }),
  ).not.toBeInTheDocument()
})

/// 「メニュー管理を開いて」を URL 1本で渡せること。
test('gives every screen its own address', async () => {
  mockEmptyMenu()
  render(<App />)
  await screen.findByRole('heading', { name: 'ホーム', level: 1 })
  expect(window.location.pathname).toBe('/')

  fireEvent.click(tab('メニュー管理'))
  await screen.findByRole('heading', { name: 'メニュー管理', level: 1 })
  expect(window.location.pathname).toBe('/menu')
  expect(document.title).toBe('メニュー管理 | Field Cafe Edition')
})

/// 端末を再読み込みしても、見ていた画面から続けられること。
test('opens the screen the address names', async () => {
  mockEmptyMenu()
  window.history.replaceState(null, '', '/customers')
  render(<App />)

  expect(
    await screen.findByRole('heading', { name: '顧客管理', level: 1 }),
  ).toBeInTheDocument()
})

/// 戻るボタンは、アプリを閉じずに1つ前の画面へ戻る。
test('walks back through the screens with the browser history', async () => {
  mockEmptyMenu()
  render(<App />)
  await screen.findByRole('heading', { name: 'ホーム', level: 1 })

  fireEvent.click(tab('メニュー管理'))
  await screen.findByRole('heading', { name: 'メニュー管理', level: 1 })

  window.history.back()
  await waitFor(() => expect(window.location.pathname).toBe('/'))
  expect(
    await screen.findByRole('heading', { name: 'ホーム', level: 1 }),
  ).toBeInTheDocument()
})

/// 1つの配備が複数の店舗を捌くので、屋号は選んだ店舗のものでなければならない。
test('names the store the terminal is signed in as', async () => {
  mockEmptyMenu()
  selectStore({ id: 'tn_01store', name: 'Smoke Test 0822' })
  render(<App />)

  expect(await screen.findByText('Smoke Test 0822')).toBeInTheDocument()
})

test('offers store selection from the staff header', async () => {
  mockEmptyMenu()
  const chooseStore = vi.fn()
  render(
    <StoreSelectionContext.Provider value={chooseStore}>
      <App />
    </StoreSelectionContext.Provider>,
  )
  fireEvent.click(screen.getByRole('button', { name: '店舗を切り替え' }))
  expect(chooseStore).toHaveBeenCalledTimes(1)
})

test('preserves the tenant in header and new-tab links', async () => {
  mockEmptyMenu()
  window.history.replaceState(null, '', '/t/tn_test')
  render(<App />)
  await screen.findByRole('heading', { name: 'ホーム', level: 1 })
  expect(tab('メニュー管理')).toHaveAttribute('href', '/t/tn_test/menu')
  expect(tab('モバイルオーダー')).toHaveAttribute('href', '/t/tn_test/order')
  fireEvent.click(tab('メニュー管理'))
  expect(window.location.pathname).toBe('/t/tn_test/menu')
})

test('keeps the menu creation URL through app routing and returns to the list', async () => {
  mockEmptyMenu()
  window.history.replaceState(null, '', '/t/tn_test/menu/new')
  render(<App />)
  expect(
    await screen.findByRole('heading', { name: 'メニューを追加', level: 1 }),
  ).toBeInTheDocument()
  expect(window.location.pathname).toBe('/t/tn_test/menu/new')
  fireEvent.click(screen.getByRole('button', { name: 'メニュー一覧に戻る' }))
  expect(window.location.pathname).toBe('/t/tn_test/menu')
  expect(screen.queryByLabelText(/メニュー名/)).not.toBeInTheDocument()
})
