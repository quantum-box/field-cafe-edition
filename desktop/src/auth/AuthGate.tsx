/**
 * サインインと店舗選択を、業務画面の前に置く。
 *
 * 通す条件は2つある。サインインしていること、そしてどの店舗として操作するかが
 * 決まっていること。店舗はURLが指定し、ルートでは明示的に選んでもらう。
 *
 * 店舗を名乗る資格があるかを判断するのはここではない。Cafe API が要求ごとに
 * プラットフォームへ問い合わせる（ADR-0003）。この画面がしているのは、
 * 送る値を決めることだけである。
 *
 * どの画面から始めるかは、最初の描画で決める。localStorage は同期に読めるので、
 * 「サインイン済みかどうか」を待つ理由がない。待ってから決めると、再読み込みの
 * たびにサインイン画面が一瞬映る。
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import { fetchStores } from '../api'
import { navigatePath, tenantFromPath, usePathname, viewFromPath, viewPath } from '../routing'
import {
  CognitoError,
  confirmSoftwareTokenMfa,
  signInWithPassword,
  type SoftwareTokenMfaChallenge,
} from './cognito'
import { StoreSelectionContext } from './storeSelection'
import {
  configuredAuth,
  currentStore,
  isSignedIn,
  restore,
  selectStore,
  setTokens,
  signOut,
  subscribe,
  type Store,
} from './session'

type Phase =
  | { step: 'signed-out' }
  | { step: 'restoring' }
  | { step: 'choosing'; stores: Store[] }
  | { step: 'ready' }

/**
 * 最初の描画で決まるところまで決める。
 *
 * 店舗まで復元できた端末は、確認を待たずに業務画面から始める。店舗を名乗って
 * よいかは API が要求ごとに確かめるので（ADR-0003）、ここで足止めしても
 * 安全にはならない。確認は裏で走らせ、答えが違ったときだけ画面を戻す。
 */
function initialPhase(): Phase {
  restore()
  if (!isSignedIn()) return { step: 'signed-out' }
  const tenantId = tenantFromPath(window.location.pathname)
  return tenantId && currentStore()?.id === tenantId ? { step: 'ready' } : { step: 'restoring' }
}

export default function AuthGate({ children }: { children: ReactNode }) {
  const config = configuredAuth()
  const pathname = usePathname()
  const tenantId = tenantFromPath(pathname)
  const routeScope = tenantId ?? pathname
  const [phase, setPhase] = useState<Phase>(initialPhase)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // 認証アプリを設定したアカウントは、パスワードのあとに 6 桁の確認コードを求められる。
  const [mfa, setMfa] = useState<SoftwareTokenMfaChallenge | null>(null)
  const [code, setCode] = useState('')
  const requestVersion = useRef(0)

  /**
   * 誰として、どの店舗として操作するかを確定させる。
   *
   * `showing` は、復元でもう業務画面を描いている場合である。そのときの通信
   * 失敗は回線の問題かもしれないので、サインイン画面へは落とさない。期限切れ
   * なら `api.ts` が 401 でサインアウトし、下の購読が画面を戻す。
   */
  const settle = useCallback(async (showing = false) => {
    const version = ++requestVersion.current
    const path = window.location.pathname
    const requestedTenant = tenantFromPath(path)
    const picker = path === '/' || (!requestedTenant && path.startsWith('/t/'))
    setError(null)
    try {
      const stores = await fetchStores()
      if (version !== requestVersion.current || !isSignedIn()) return
      const saved = currentStore()
      const chosen = requestedTenant
        ? stores.find((store) => store.id === requestedTenant)
        : picker ? null : stores.find((store) => store.id === saved?.id) ?? (stores.length === 1 ? stores[0] : null)
      if (chosen) {
        selectStore(chosen)
        setPhase((prev) => prev.step === 'ready' ? prev : { step: 'ready' })
        if (!requestedTenant) navigatePath(viewPath(viewFromPath(path), chosen.id), true)
        return
      }
      selectStore(null)
      if (requestedTenant) setError('この店舗を操作する権限がありません。別の店舗を選んでください。')
      else if (stores.length === 0) setError('このアカウントが操作できる店舗がありません。管理者にお問い合わせください。')
      setPhase({ step: 'choosing', stores })
    } catch (cause) {
      if (version !== requestVersion.current || !isSignedIn()) return
      if (showing) return
      setError(cause instanceof Error ? cause.message : '店舗を取得できませんでした。')
      setPhase({ step: 'choosing', stores: [] })
    }
  }, [])

  const chooseStore = useCallback(() => {
    requestVersion.current += 1
    selectStore(null)
    setPhase({ step: 'restoring' })
    if (window.location.pathname === '/') void settle()
    else navigatePath('/')
  }, [settle])

  useEffect(() => {
    if (isSignedIn()) {
      const showing = tenantId !== null && currentStore()?.id === tenantId
      if (!showing) setPhase({ step: 'restoring' })
      void settle(showing)
    }
    return () => { requestVersion.current += 1 }
  }, [settle, routeScope, tenantId])

  // `api.ts` が 401 でサインアウトしたときに、画面をサインインへ戻す。
  useEffect(
    () =>
      subscribe(() => {
        if (!isSignedIn()) {
          requestVersion.current += 1
          setPhase({ step: 'signed-out' })
        }
      }),
    [],
  )

  if (!config) {
    return (
      <Frame title="サインインを設定してください">
        <p>
          VITE_FIELD_CAFE_COGNITO_ENDPOINT と VITE_FIELD_CAFE_COGNITO_CLIENT_ID
          が設定されていません。
        </p>
      </Frame>
    )
  }

  if (phase.step === 'ready' && tenantId && currentStore()?.id === tenantId) {
    return <StoreSelectionContext.Provider key={tenantId} value={chooseStore}>{children}</StoreSelectionContext.Provider>
  }

  // サインイン済みだが店舗が決まっていない端末。ここでサインイン画面を出すと、
  // すぐ消える偽の「サインインしてください」を見せることになる。
  if (phase.step === 'restoring' || phase.step === 'ready') {
    return (
      <Frame title="Field Cafe">
        <p role="status">読み込んでいます…</p>
      </Frame>
    )
  }

  if (phase.step === 'choosing') {
    return (
      <Frame title="店舗を選んでください">
        {error && (
          <>
            <p className="staff-error" role="alert">{error}</p>
            <button type="button" className="back-button" onClick={() => void settle()}>もう一度読み込む</button>
          </>
        )}
        <ul className="store-list">
          {phase.stores.map((store) => (
            <li key={store.id}>
              <button
                type="button"
                className="primary-button"
                onClick={() => {
                  requestVersion.current += 1
                  selectStore(store)
                  setPhase({ step: 'ready' })
                  navigatePath(viewPath(viewFromPath(pathname), store.id))
                }}
              >
                {store.name}
              </button>
            </li>
          ))}
        </ul>
        <button type="button" className="back-button" onClick={() => signOut()}>
          サインアウト
        </button>
      </Frame>
    )
  }

  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const username = String(form.get('username') ?? '').trim()
    const password = String(form.get('password') ?? '')
    if (!username || !password) {
      setError('ユーザー名とパスワードを入力してください。')
      return
    }

    setBusy(true)
    setError(null)
    try {
      const result = await signInWithPassword(config.cognitoEndpoint, config.clientId, username, password)
      if (result.step === 'software-token-mfa') {
        setCode('')
        setMfa(result.challenge)
        return
      }
      setTokens(result.tokens)
      await settle()
    } catch (cause) {
      setError(
        cause instanceof CognitoError || cause instanceof Error
          ? cause.message
          : 'サインインできませんでした。',
      )
    } finally {
      setBusy(false)
    }
  }

  const backToPassword = () => {
    setMfa(null)
    setCode('')
  }

  const confirmCode = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!mfa || code.length !== 6) return
    setBusy(true)
    setError(null)
    try {
      setTokens(await confirmSoftwareTokenMfa(config.cognitoEndpoint, config.clientId, mfa, code))
      backToPassword()
      await settle()
    } catch (cause) {
      if (cause instanceof CognitoError && cause.startOver) backToPassword()
      else setCode('')
      setError(cause instanceof Error ? cause.message : 'サインインできませんでした。')
    } finally {
      setBusy(false)
    }
  }

  if (mfa) {
    return (
      <Frame title="確認コードの入力">
        <form className="signin-form" onSubmit={(event) => void confirmCode(event)}>
          <p>認証アプリに表示されている 6 桁の確認コードを入力してください。</p>
          <label className="field" htmlFor="mfa-code">
            確認コード
            <input
              id="mfa-code"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              autoFocus
              value={code}
              onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
            />
          </label>
          {error && (
            <p className="staff-error" role="alert">
              {error}
            </p>
          )}
          <button type="submit" className="primary-button" disabled={busy || code.length !== 6}>
            {busy ? '確認しています…' : '確認する'}
          </button>
          <button
            type="button"
            className="back-button"
            disabled={busy}
            onClick={() => {
              setError(null)
              backToPassword()
            }}
          >
            パスワードの入力に戻る
          </button>
        </form>
      </Frame>
    )
  }

  return (
    <Frame title="サインイン">
      <form className="signin-form" onSubmit={(event) => void submit(event)}>
        <label className="field" htmlFor="username">
          ユーザー名
          <input id="username" name="username" autoComplete="username" autoFocus />
        </label>
        <label className="field" htmlFor="password">
          パスワード
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="current-password"
          />
        </label>
        {error && (
          <p className="staff-error" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="primary-button" disabled={busy}>
          {busy ? 'サインインしています…' : 'サインイン'}
        </button>
      </form>
    </Frame>
  )
}

function Frame({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="auth-page">
      <section className="auth-card" aria-labelledby="auth-title">
        <p className="eyebrow">Field Cafe</p>
        <h1 id="auth-title">{title}</h1>
        {children}
      </section>
    </main>
  )
}
