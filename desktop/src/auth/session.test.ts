import { beforeEach, describe, expect, it, vi } from 'vitest'

import { isExpired, type CognitoTokens } from './cognito'
import { accessToken, currentStore, isSignedIn, restore, selectStore, setTokens } from './session'

function tokens(overrides: Partial<CognitoTokens> = {}): CognitoTokens {
  return {
    accessToken: 'access-1',
    idToken: 'id-1',
    refreshToken: 'refresh-1',
    expiresAt: Date.now() + 60 * 60 * 1000,
    ...overrides,
  }
}

beforeEach(() => {
  localStorage.clear()
  setTokens(null)
})

describe('the token this device may send', () => {
  it('is the live one while it is still live', async () => {
    setTokens(tokens())
    await expect(accessToken()).resolves.toBe('access-1')
  })

  /// 往復の途中で切れると 401 を踏むので、切れる手前で切れたものとして扱う。
  it('counts a token that expires within the minute as already gone', () => {
    expect(isExpired(tokens({ expiresAt: Date.now() + 30_000 }))).toBe(true)
    expect(isExpired(tokens({ expiresAt: Date.now() + 5 * 60_000 }))).toBe(false)
  })

  /// 更新できないなら、この端末はもうサインインしていない。古いトークンを
  /// 送り続けて 401 を繰り返すより、サインイン画面へ戻す。
  it('signs the device out when an expired token cannot be refreshed', async () => {
    setTokens(tokens({ expiresAt: Date.now() - 1000, refreshToken: undefined }))

    await expect(accessToken()).resolves.toBeNull()
    expect(isSignedIn()).toBe(false)
  })

  it('has nothing to send before anyone signs in', async () => {
    await expect(accessToken()).resolves.toBeNull()
  })
})

describe('the store this device acts as', () => {
  it('survives a restart, because the terminal is left signed in', () => {
    setTokens(tokens())
    selectStore({ id: 'tn_01store', name: '渋谷店' })

    // 端末の再起動と同じことをする。
    restore()

    expect(currentStore()?.id).toBe('tn_01store')
    expect(isSignedIn()).toBe(true)
  })

  /// 店舗の選択はサインインに紐づく。別の人が使い始めるときに前の人の店舗が
  /// 残っていてはいけない。
  it('is dropped together with the session on sign-out', () => {
    setTokens(tokens())
    selectStore({ id: 'tn_01store', name: '渋谷店' })

    setTokens(null)

    expect(currentStore()).toBeNull()
    restore()
    expect(currentStore()).toBeNull()
  })
})

describe('reading a damaged store', () => {
  it('starts signed out rather than throwing', () => {
    localStorage.setItem('field-cafe.auth.tokens', '{ not json')
    expect(() => restore()).not.toThrow()
    expect(isSignedIn()).toBe(false)
  })
})

describe('a single refresh for many screens', () => {
  /// 画面が同時に動くので、並行して refresh token を使うと片方が無効になる。
  it('refreshes once even when several calls need a token at the same time', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        AuthenticationResult: {
          AccessToken: 'access-2',
          IdToken: 'id-2',
          ExpiresIn: 3600,
        },
      }),
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.stubEnv('VITE_FIELD_CAFE_COGNITO_ENDPOINT', 'https://cognito.example')
    vi.stubEnv('VITE_FIELD_CAFE_COGNITO_CLIENT_ID', 'client-1')

    setTokens(tokens({ expiresAt: Date.now() - 1000 }))
    const [first, second, third] = await Promise.all([
      accessToken(),
      accessToken(),
      accessToken(),
    ])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect([first, second, third]).toEqual(['access-2', 'access-2', 'access-2'])

    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })
})
