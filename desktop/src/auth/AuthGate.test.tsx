import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { mockApi, json } from '../test/mockApi'
import AuthGate from './AuthGate'
import { isSignedIn, setTokens } from './session'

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
