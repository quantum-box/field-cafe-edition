/**
 * サインインと店舗選択を、業務画面の前に置く。
 *
 * 通す条件は2つある。サインインしていること、そしてどの店舗として操作するかが
 * 決まっていること。1人が複数の店舗に属しうるので、後者は勝手に決められない
 * ——1件しか無いときだけ選ばずに進む。
 *
 * 店舗を名乗る資格があるかを判断するのはここではない。Cafe API が要求ごとに
 * プラットフォームへ問い合わせる（ADR-0003）。この画面がしているのは、
 * 送る値を決めることだけである。
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import { fetchStores } from '../api'
import { CognitoError, signInWithPassword } from './cognito'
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
  | { step: 'choosing'; stores: Store[] }
  | { step: 'ready' }

export default function AuthGate({ children }: { children: ReactNode }) {
  const config = configuredAuth()
  const [phase, setPhase] = useState<Phase>({ step: 'signed-out' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // サインイン済みの端末は、選んだ店舗まで復元して業務画面から始める。
  const settle = useCallback(async () => {
    setError(null)
    try {
      const stores = await fetchStores()
      if (stores.length === 0) {
        setError('このアカウントが操作できる店舗がありません。管理者にお問い合わせください。')
        signOut()
        return
      }
      const saved = currentStore()
      const restored = saved && stores.some((store) => store.id === saved.id) ? saved : null
      const only = stores.length === 1 ? stores[0] : null
      const chosen = restored ?? only
      if (chosen) {
        selectStore(chosen)
        setPhase({ step: 'ready' })
        return
      }
      setPhase({ step: 'choosing', stores })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '店舗を取得できませんでした。')
      signOut()
    }
  }, [])

  useEffect(() => {
    restore()
    if (isSignedIn()) void settle()
  }, [settle])

  // `api.ts` が 401 でサインアウトしたときに、画面をサインインへ戻す。
  useEffect(
    () =>
      subscribe(() => {
        if (!isSignedIn()) setPhase({ step: 'signed-out' })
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

  if (phase.step === 'ready') return <>{children}</>

  if (phase.step === 'choosing') {
    return (
      <Frame title="店舗を選んでください">
        <ul className="store-list">
          {phase.stores.map((store) => (
            <li key={store.id}>
              <button
                type="button"
                className="primary-button"
                onClick={() => {
                  selectStore(store)
                  setPhase({ step: 'ready' })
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
      setTokens(await signInWithPassword(config.cognitoEndpoint, config.clientId, username, password))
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
