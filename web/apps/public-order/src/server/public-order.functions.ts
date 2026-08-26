import { env } from 'cloudflare:workers'
import { notFound } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import {
  getRequest,
  getRequestHeader,
  setResponseHeader,
  setResponseStatus,
} from '@tanstack/react-start/server'

import {
  normalizeEntry,
  normalizeMenu,
  normalizeOrder,
  sanitizeSessionSetCookie,
  type BootstrapData,
  type Menu,
  type Order,
  type OrderEntryPoint,
  type PlaceOrderInput,
  SESSION_COOKIE_NAME,
} from '../public-order/api-contract'

const MAX_RESPONSE_BYTES = 1_000_000
const MAX_ITEMS = 50
const MAX_CUSTOMER_NAME = 100
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/u

class PublicOrderApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'PublicOrderApiError'
    this.status = status
    this.code = code
  }
}

function apiBaseUrl(): string {
  const value = env.FIELD_CAFE_API_BASE_URL?.trim()
  if (!value) throw new PublicOrderApiError(503, 'not_configured', '注文サービスが準備中です。')
  return value.replace(/\/$/u, '')
}

function requestHeaders(hasBody: boolean): Headers {
  const headers = new Headers({ Accept: 'application/json' })
  if (hasBody) headers.set('Content-Type', 'application/json')

  const cookie = sessionCookieHeader()
  if (cookie) headers.set('Cookie', cookie)

  // The Axum public API verifies state-changing requests by Origin.  The
  // browser's origin is preferred; SSR requests have no Origin header, so use
  // the public Worker origin instead of inventing a cross-site origin.
  const origin = getRequestHeader('Origin')?.trim() || new URL(getRequest().url).origin
  if (origin) headers.set('Origin', origin)
  return headers
}

function sessionCookieHeader(): string | undefined {
  const raw = getRequestHeader('Cookie')
  if (!raw) return undefined
  for (const part of raw.split(';')) {
    const [name, ...valueParts] = part.trim().split('=')
    if (name !== SESSION_COOKIE_NAME) continue
    const value = valueParts.join('=').trim()
    if (!value || /[;\s\u0000-\u001f\u007f]/u.test(value)) return undefined
    return `${SESSION_COOKIE_NAME}=${value}`
  }
  return undefined
}

function upstreamPath(path: string): string {
  return `${apiBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`
}

function responseMessage(body: unknown, status: number): string {
  if (body !== null && typeof body === 'object') {
    const object = body as Record<string, unknown>
    for (const key of ['message', 'error', 'detail']) {
      if (typeof object[key] === 'string' && object[key].trim() !== '') return object[key]
    }
  }
  return status >= 500
    ? '注文サービスに接続できません。しばらくしてからもう一度お試しください。'
    : '注文を処理できませんでした。入力内容を確認してください。'
}

async function readJson(response: Response): Promise<unknown> {
  const body = await response.text()
  if (new TextEncoder().encode(body).byteLength > MAX_RESPONSE_BYTES) {
    throw new PublicOrderApiError(502, 'upstream_response_too_large', '注文サービスの応答が大きすぎます。')
  }
  if (!body.trim()) return null
  try {
    return JSON.parse(body) as unknown
  } catch {
    throw new PublicOrderApiError(502, 'invalid_upstream_response', '注文サービスの応答を読み取れません。')
  }
}

function forwardSessionCookie(response: Response): string | null {
  const cookie = sanitizeSessionSetCookie(response.headers.get('set-cookie'))
  if (cookie) setResponseHeader('Set-Cookie', cookie)
  return cookie
}

async function requestUpstream(
  path: string,
  init: RequestInit = {},
  onSessionCookie?: (cookie: string) => void,
): Promise<unknown> {
  const hasBody = init.body !== undefined
  const headers = requestHeaders(hasBody)
  for (const [name, value] of new Headers(init.headers)) headers.set(name, value)

  let response: Response
  try {
    response = await fetch(upstreamPath(path), {
      ...init,
      headers,
      redirect: 'manual',
    })
  } catch {
    throw new PublicOrderApiError(502, 'upstream_unavailable', '注文サービスに接続できません。')
  }

  const sessionCookie = forwardSessionCookie(response)
  if (sessionCookie) onSessionCookie?.(sessionCookie)
  const body = await readJson(response)
  if (!response.ok) {
    throw new PublicOrderApiError(response.status, 'upstream_rejected', responseMessage(body, response.status))
  }
  return body
}

function exposeError(error: unknown): never {
  if (error instanceof PublicOrderApiError) {
    setResponseStatus(error.status)
    throw new Error(error.message)
  }
  throw error
}

function requirePublicToken(data: { publicToken: string }): { publicToken: string } {
  if (!data || typeof data.publicToken !== 'string') {
    throw new Error('公開注文URLが正しくありません。')
  }
  const publicToken = data.publicToken.trim()
  if (publicToken.length < 22 || publicToken.length > 512 || /\s/u.test(publicToken)) {
    throw new Error('公開注文URLが正しくありません。')
  }
  return { publicToken }
}

function requireSessionInput(data: { publicToken: string }): { publicToken: string } {
  return requirePublicToken(data)
}

function requireBootstrapInput(data: { publicToken: string; preserveSession?: boolean }): {
  publicToken: string
  preserveSession: boolean
} {
  return {
    ...requirePublicToken(data),
    preserveSession: data.preserveSession === true,
  }
}

async function createSession(publicToken: string): Promise<string | null> {
  let sessionCookie: string | null = null
  try {
    await requestUpstream(
      '/v1/public/order-sessions',
      {
        method: 'POST',
        body: JSON.stringify({ publicToken }),
      },
      (cookie) => {
        sessionCookie = cookie
      },
    )
    return sessionCookie
  } catch (error) {
    exposeError(error)
  }
}

export const bootstrapPublicOrder = createServerFn({ method: 'GET' })
  .validator(requireBootstrapInput)
  .handler(async ({ data }): Promise<BootstrapData> => {
    let rawEntry: unknown
    try {
      rawEntry = await requestUpstream(
        `/v1/public/order-entry-points/${encodeURIComponent(data.publicToken)}`,
      )
      const entry = normalizeEntry(rawEntry)
      if (!data.preserveSession && entry.entryMode === 'qr') await createSession(data.publicToken)
      return { entry }
    } catch (error) {
      if (error instanceof PublicOrderApiError && (error.status === 404 || error.status === 410)) {
        setResponseStatus(error.status)
        throw notFound()
      }
      exposeError(error)
    }
  })

export const createGuestSession = createServerFn({ method: 'POST' })
  .validator(requireSessionInput)
  .handler(async ({ data }): Promise<{ ok: true; menu: Menu }> => {
    try {
      const setCookie = await createSession(data.publicToken)
      const cookie = setCookie?.split(';', 1)[0]
      const menu = normalizeMenu(
        await requestUpstream(
          '/v1/public/order-sessions/current/menu',
          cookie ? { headers: { Cookie: cookie } } : {},
        ),
      )
      return { ok: true, menu }
    } catch (error) {
      exposeError(error)
    }
  })

export const getPublicMenu = createServerFn({ method: 'GET' }).handler(async (): Promise<Menu> => {
  try {
    setResponseHeader('Cache-Control', 'no-store')
    return normalizeMenu(await requestUpstream('/v1/public/order-sessions/current/menu'))
  } catch (error) {
    exposeError(error)
  }
})

function validatePlaceOrder(data: PlaceOrderInput): PlaceOrderInput {
  if (!data || typeof data !== 'object') {
    throw new Error('注文内容が正しくありません。')
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(data.idempotencyKey)) {
    throw new Error('注文の再送キーが正しくありません。')
  }
  if (!Array.isArray(data.items) || data.items.length === 0 || data.items.length > MAX_ITEMS) {
    throw new Error('商品を1つ以上選んでください。')
  }
  const items = data.items.map((item) => {
    const productId = item.productId.trim()
    const quantity = Math.trunc(item.quantity)
    if (!productId || productId.length > 128 || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 99) {
      throw new Error('商品の数量またはIDが正しくありません。')
    }
    return { productId, quantity }
  })
  const customerName = data.customerName?.trim()
  if (customerName && customerName.length > MAX_CUSTOMER_NAME) {
    throw new Error('お名前は100文字以内で入力してください。')
  }
  return {
    idempotencyKey: data.idempotencyKey,
    ...(customerName ? { customerName } : {}),
    items,
  }
}

export const placePublicOrder = createServerFn({ method: 'POST' })
  .validator(validatePlaceOrder)
  .handler(async ({ data }): Promise<Order> => {
    const input = validatePlaceOrder(data)
    try {
      setResponseHeader('Cache-Control', 'no-store')
      const body = await requestUpstream('/v1/public/order-sessions/current/orders', {
        method: 'POST',
        headers: {
          'Idempotency-Key': input.idempotencyKey,
        },
        body: JSON.stringify({
          ...(input.customerName ? { customerName: input.customerName } : {}),
          items: input.items,
        }),
      })
      return normalizeOrder(body)
    } catch (error) {
      exposeError(error)
    }
  })

export const getCurrentPublicOrder = createServerFn({ method: 'GET' }).handler(
  async (): Promise<Order | null> => {
    try {
      setResponseHeader('Cache-Control', 'no-store')
      return normalizeOrder(await requestUpstream('/v1/public/order-sessions/current/order'))
    } catch (error) {
      if (error instanceof PublicOrderApiError && [401, 404, 410].includes(error.status)) return null
      exposeError(error)
    }
  },
)

export const resetPublicSession = createServerFn({ method: 'POST' }).handler(async () => {
  try {
    setResponseHeader('Cache-Control', 'no-store')
    await requestUpstream('/v1/public/order-sessions/current/reset', { method: 'POST' })
    return { ok: true, cookieName: SESSION_COOKIE_NAME }
  } catch (error) {
    exposeError(error)
  }
})

export function entryLabel(entry: OrderEntryPoint): string {
  return entry.tableName ? `${entry.storeName} · ${entry.tableName}` : entry.storeName
}
