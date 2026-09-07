import { afterEach, expect, test, vi } from 'vitest'
import { fetchMenu, fetchStores } from './api'
import { selectStore, setTokens } from './auth/session'

afterEach(() => { setTokens(null); vi.restoreAllMocks() })

test('does not send an old screen request under a newly selected tenant', async () => {
  setTokens({ accessToken: 'test-access', idToken: 'test-id', expiresAt: Date.now() + 3600000 })
  selectStore({ id: 'store-1', name: 'テスト1' })
  const fetch = vi.spyOn(globalThis, 'fetch')
  const pending = fetchMenu()
  selectStore({ id: 'store-2', name: 'テスト2' })
  await expect(pending).rejects.toThrow('店舗が切り替わりました')
  expect(fetch).not.toHaveBeenCalled()
})

test('loads allowed tenants without asserting the previous tenant', async () => {
  setTokens({ accessToken: 'test-access', idToken: 'test-id', expiresAt: Date.now() + 3600000 })
  selectStore({ id: 'store-1', name: 'テスト1' })
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ stores: [] })))
  await fetchStores()
  expect(new Headers(fetch.mock.calls[0][1]?.headers).has('x-operator-id')).toBe(false)
})
