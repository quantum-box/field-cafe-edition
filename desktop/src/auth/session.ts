/**
 * サインイン状態そのもの。React には依存しない。
 *
 * 画面の外に置いてあるのは、`api.ts` が要求ごとにトークンと店舗を読む必要が
 * あるからである。React の context だけに置くと、fetch から取りに行けない。
 *
 * 保持するのは Cognito のトークンと「いまどの店舗として操作しているか」の2つ。
 * 店舗を名乗る資格があるかは Cafe API が毎回プラットフォームへ問い合わせて
 * 確かめるので、ここでの選択は表示と送信の便宜でしかない（ADR-0003）。
 */
import { isExpired, refresh, type CognitoTokens } from './cognito'

const TOKENS_KEY = 'field-cafe.auth.tokens'
const STORE_KEY = 'field-cafe.auth.store'

export interface Store {
  id: string
  name: string
}

export interface AuthConfig {
  cognitoEndpoint: string
  clientId: string
}

type Listener = () => void

let tokens: CognitoTokens | null = null
let store: Store | null = null
let refreshing: Promise<CognitoTokens | null> | null = null
const listeners = new Set<Listener>()

export function configuredAuth(): AuthConfig | null {
  const cognitoEndpoint = import.meta.env.VITE_FIELD_CAFE_COGNITO_ENDPOINT?.trim()
  const clientId = import.meta.env.VITE_FIELD_CAFE_COGNITO_CLIENT_ID?.trim()
  if (!cognitoEndpoint || !clientId) return null
  return { cognitoEndpoint, clientId }
}

/**
 * 端末を再起動しても続きから使えるようにする。共有端末なので、置くのは
 * トークンと店舗の選択だけで、氏名やメールは置かない。
 */
export function restore(): void {
  tokens = readJson<CognitoTokens>(TOKENS_KEY)
  store = readJson<Store>(STORE_KEY)
}

export function currentStore(): Store | null {
  return store
}

export function isSignedIn(): boolean {
  return tokens !== null
}

export function subscribe(listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function setTokens(next: CognitoTokens | null): void {
  tokens = next
  persist(TOKENS_KEY, next)
  if (!next) {
    // 店舗の選択はサインインに紐づく。サインアウトで一緒に落とす。
    store = null
    persist(STORE_KEY, null)
  }
  notify()
}

export function selectStore(next: Store | null): void {
  store = next
  persist(STORE_KEY, next)
  notify()
}

/**
 * いま送ってよいアクセストークン。期限が近ければ先に更新する。
 *
 * 同時に何本も画面が動くので、更新は1本にまとめる。まとめないと refresh token
 * を並行に使って、片方が無効になる。
 */
export async function accessToken(): Promise<string | null> {
  if (!tokens) return null
  if (!isExpired(tokens)) return tokens.accessToken

  const config = configuredAuth()
  if (!config || !tokens.refreshToken) {
    setTokens(null)
    return null
  }

  refreshing ??= refresh(config.cognitoEndpoint, config.clientId, tokens.refreshToken)
    .then((next) => {
      setTokens(next)
      return next
    })
    .catch(() => {
      // 更新できないということは、この端末はもうサインインしていない。
      setTokens(null)
      return null
    })
    .finally(() => {
      refreshing = null
    })

  const next = await refreshing
  return next?.accessToken ?? null
}

/** 期限切れを画面へ伝えるためのサインアウト。 */
export function signOut(): void {
  setTokens(null)
}

function notify(): void {
  for (const listener of listeners) listener()
}

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}

function persist(key: string, value: unknown): void {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(value))
  } catch {
    // ストレージが使えなくても、その場のセッションは続けられる。
  }
}
