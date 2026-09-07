import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { mockApi, json } from '../test/mockApi'
import AuthGate from './AuthGate'
import { useChooseStore } from './storeSelection'
import { currentStore, isSignedIn, setTokens } from './session'

const STORES = { stores: [{ id: 'store-1', name: '本店' }, { id: 'store-2', name: '2号店' }] }

function signedInDevice(store: { id: string; name: string } | null = STORES.stores[0]) {
  localStorage.setItem(
    'field-cafe.auth.tokens',
    JSON.stringify({
      accessToken: 'access-1',
      idToken: 'id-1',
      refreshToken: 'refresh-1',
      expiresAt: Date.now() + 60 * 60 * 1000,
    }),
  )
  if (store) localStorage.setItem('field-cafe.auth.store', JSON.stringify(store))
}

beforeEach(() => {
  vi.stubEnv('VITE_FIELD_CAFE_COGNITO_ENDPOINT', 'https://cognito.example')
  vi.stubEnv('VITE_FIELD_CAFE_COGNITO_CLIENT_ID', 'client-1')
  localStorage.clear()
  setTokens(null)
  window.history.replaceState(null, '', '/t/store-1')
})

afterEach(() => {
  cleanup()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

/// 再読み込みのたびにサインイン画面が一瞬映っていた。復元は同期に読めるので、
/// 最初の描画から業務画面でよい。
test('shows the app on the first paint when the device is already signed in', () => {
  signedInDevice()
  mockApi([[/\/v1\/session$/, () => json(STORES)]])

  render(
    <AuthGate>
      <p>業務画面</p>
    </AuthGate>,
  )

  expect(screen.getByText('業務画面')).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'サインイン' })).not.toBeInTheDocument()
})

/// 店舗が決まっていない端末でも、サインイン画面は出さない。すぐ消える偽の
/// 「サインインしてください」になる。
test('waits without showing the sign-in form when only the store is missing', async () => {
  signedInDevice(null)
  window.history.replaceState(null, '', '/')
  mockApi([[/\/v1\/session$/, () => json(STORES)]])

  render(
    <AuthGate>
      <p>業務画面</p>
    </AuthGate>,
  )

  expect(screen.queryByRole('heading', { name: 'サインイン' })).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('読み込んでいます')
  expect(await screen.findByRole('button', { name: '本店' })).toBeInTheDocument()
})

/// 回線が一瞬切れただけでサインイン画面へ落とすと、開いていた画面を失う。
/// 期限切れなら 401 でサインアウトされるので、そちらに任せる。
test('keeps the app up when the background check cannot reach the api', async () => {
  signedInDevice()
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))

  render(
    <AuthGate>
      <p>業務画面</p>
    </AuthGate>,
  )

  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled())
  expect(screen.getByText('業務画面')).toBeInTheDocument()
  expect(isSignedIn()).toBe(true)
})

/// 名乗れない店舗が残っていたら、確認の答えに従って選び直させる。
test('moves back to the store picker when the saved store is no longer allowed', async () => {
  signedInDevice({ id: 'store-gone', name: '閉じた店' })
  window.history.replaceState(null, '', '/t/store-gone')
  mockApi([[/\/v1\/session$/, () => json(STORES)]])

  render(
    <AuthGate>
      <p>業務画面</p>
    </AuthGate>,
  )

  expect(await screen.findByRole('heading', { name: '店舗を選んでください' })).toBeInTheDocument()
  expect(screen.queryByText('業務画面')).not.toBeInTheDocument()
})

test('asks for sign-in when the device has no tokens', () => {
  mockApi([[/\/v1\/session$/, () => json(STORES)]])

  render(
    <AuthGate>
      <p>業務画面</p>
    </AuthGate>,
  )

  expect(screen.getByRole('heading', { name: 'サインイン' })).toBeInTheDocument()
  expect(screen.queryByText('業務画面')).not.toBeInTheDocument()
})


function SwitchableScreen() {
  const choose = useChooseStore()
  return <><p>業務画面</p><input aria-label="未送信の入力" /><button onClick={choose}>店舗を切り替え</button></>
}

test('returns to the picker without signing out and clears the previous store screen', async () => {
  signedInDevice()
  mockApi([[/\/v1\/session$/, () => json(STORES)]])
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  fireEvent.change(screen.getByLabelText('未送信の入力'), { target: { value: '前店舗の下書き' } })
  fireEvent.click(screen.getByRole('button', { name: '店舗を切り替え' }))
  expect(screen.queryByText('業務画面')).not.toBeInTheDocument()
  expect(currentStore()).toBeNull()
  expect(isSignedIn()).toBe(true)
  fireEvent.click(await screen.findByRole('button', { name: '2号店' }))
  expect(currentStore()?.id).toBe('store-2')
  expect(screen.getByLabelText('未送信の入力')).toHaveValue('')
})

test('lets the user explicitly choose even when only one store exists', async () => {
  signedInDevice()
  mockApi([[/\/v1\/session$/, () => json({ stores: [STORES.stores[0]] })]])
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  fireEvent.click(screen.getByRole('button', { name: '店舗を切り替え' }))
  expect(await screen.findByRole('button', { name: '本店' })).toBeInTheDocument()
  expect(screen.queryByText('業務画面')).not.toBeInTheDocument()
})

test('retries a failed switch without losing sign-in', async () => {
  signedInDevice()
  const fetch = mockApi([[/\/v1\/session$/, () => json({ message: '一時的な障害' }, 503)]])
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  fireEvent.click(screen.getByRole('button', { name: '店舗を切り替え' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('一時的な障害')
  expect(isSignedIn()).toBe(true)
  fetch.mockResolvedValue(json(STORES))
  fireEvent.click(screen.getByRole('button', { name: 'もう一度読み込む' }))
  expect(await screen.findByRole('button', { name: '2号店' })).toBeInTheDocument()
})

test('ignores an older background response after returning to the picker', async () => {
  signedInDevice()
  let finish!: (response: Response) => void
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValue(json(STORES))
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  fireEvent.click(screen.getByRole('button', { name: '店舗を切り替え' }))
  await screen.findByRole('button', { name: '2号店' })
  await act(async () => { finish(json({ stores: [STORES.stores[0]] })) })
  expect(screen.getByRole('heading', { name: '店舗を選んでください' })).toBeInTheDocument()
  expect(currentStore()).toBeNull()
})


test('uses the tenant in a direct URL instead of the last saved tenant', async () => {
  signedInDevice()
  window.history.replaceState(null, '', '/t/store-2/menu')
  const fetch = mockApi([[/\/v1\/session$/, () => json(STORES)]])
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  expect(screen.queryByText('業務画面')).not.toBeInTheDocument()
  await screen.findByText('業務画面')
  expect(currentStore()?.id).toBe('store-2')
  expect(window.location.pathname).toBe('/t/store-2/menu')
  expect(new Headers(fetch.mock.calls[0][1]?.headers).has('x-operator-id')).toBe(false)
})

test('shows the picker at the root even with a saved tenant', async () => {
  signedInDevice()
  window.history.replaceState(null, '', '/')
  mockApi([[/\/v1\/session$/, () => json(STORES)]])
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  fireEvent.click(await screen.findByRole('button', { name: '2号店' }))
  expect(window.location.pathname).toBe('/t/store-2')
  expect(currentStore()?.id).toBe('store-2')
})

test('does not fall back to a saved tenant when the URL tenant is forbidden', async () => {
  signedInDevice()
  window.history.replaceState(null, '', '/t/forbidden/menu')
  mockApi([[/\/v1\/session$/, () => json(STORES)]])
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  expect(await screen.findByRole('alert')).toHaveTextContent('権限がありません')
  expect(currentStore()).toBeNull()
  expect(screen.queryByText('業務画面')).not.toBeInTheDocument()
})

test('migrates a legacy deep link to a tenant URL', async () => {
  signedInDevice()
  window.history.replaceState(null, '', '/menu')
  mockApi([[/\/v1\/session$/, () => json(STORES)]])
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  await screen.findByText('業務画面')
  expect(window.location.pathname).toBe('/t/store-1/menu')
})

test('rechecks the tenant on browser history navigation and discards old inputs', async () => {
  signedInDevice()
  mockApi([[/\/v1\/session$/, () => json(STORES)]])
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  fireEvent.change(screen.getByLabelText('未送信の入力'), { target: { value: '店舗1の下書き' } })
  act(() => {
    window.history.pushState(null, '', '/t/store-2/customers')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await waitFor(() => expect(currentStore()?.id).toBe('store-2'))
  expect(screen.getByLabelText('未送信の入力')).toHaveValue('')
})

test('keeps a direct tenant link through sign-in', async () => {
  window.history.replaceState(null, '', '/t/store-2/menu')
  mockApi([
    [/cognito\.example/, () => json({ AuthenticationResult: { AccessToken: 'test-access', IdToken: 'test-id', RefreshToken: 'test-refresh', ExpiresIn: 3600 } })],
    [/\/v1\/session$/, () => json(STORES)],
  ])
  render(<AuthGate><SwitchableScreen /></AuthGate>)
  fireEvent.change(screen.getByLabelText('ユーザー名'), { target: { value: 'test-user' } })
  fireEvent.change(screen.getByLabelText('パスワード'), { target: { value: 'test-password' } })
  fireEvent.click(screen.getByRole('button', { name: 'サインイン' }))
  await screen.findByText('業務画面')
  expect(currentStore()?.id).toBe('store-2')
  expect(window.location.pathname).toBe('/t/store-2/menu')
})
