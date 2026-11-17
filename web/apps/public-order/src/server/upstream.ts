import { env } from 'cloudflare:workers'

/**
 * The bit of HTTP plumbing both ordering backends share.
 *
 * A public order request leaves this Worker for exactly one upstream — the
 * Cafe API today, the Field API once the switch is thrown — and the failure
 * modes are the same either way: unreachable, oversized, unreadable, or
 * refused. Keeping them in one place is what lets the two backends differ
 * only in the things that actually differ: the URL, the credential, and the
 * wire shape.
 */

/** Use public routing for the BFF; other txcloud services use the platform proxy. */
export function fetchUpstream(url: string, init: RequestInit = {}): Promise<Response> {
  const target = new URL(url)
  try {
    if (target.origin === new URL(env.ORDER_BFF_BASE_URL).origin) return fetch(url, init)
  } catch {
    // The BFF may be disabled; retain the normal upstream routing in that case.
  }
  const proxy = (env as unknown as { TXCLOUD_PROXY?: Fetcher }).TXCLOUD_PROXY
  if (target.protocol === 'https:' && target.hostname.endsWith('.txcloud.app') && proxy) {
    return proxy.fetch(new Request(url, init))
  }
  return fetch(url, init)
}

/** A guest's order is a handful of lines; anything larger is not an answer. */
const MAX_RESPONSE_BYTES = 1_000_000

export class PublicOrderApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'PublicOrderApiError'
    this.status = status
    this.code = code
  }
}

export function notConfigured(message: string): PublicOrderApiError {
  return new PublicOrderApiError(503, 'not_configured', message)
}

/** Trim a configured origin so joining it to a path cannot double the slash. */
export function trimOrigin(value: string | undefined, message: string): string {
  const trimmed = value?.trim()
  if (!trimmed) throw notConfigured(message)
  return trimmed.replace(/\/$/u, '')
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

/**
 * One upstream call.
 *
 * `onResponse` runs before the status is judged, because the Cafe API sets the
 * session cookie on responses this function is about to reject.
 */
export async function requestJson(
  url: string,
  init: RequestInit,
  onResponse?: (response: Response) => void,
): Promise<unknown> {
  let response: Response
  try {
    response = await fetchUpstream(url, { ...init, redirect: 'manual' })
  } catch {
    throw new PublicOrderApiError(502, 'upstream_unavailable', '注文サービスに接続できません。')
  }

  onResponse?.(response)
  const body = await readJson(response)
  if (!response.ok) {
    throw new PublicOrderApiError(
      response.status,
      'upstream_rejected',
      responseMessage(body, response.status),
    )
  }
  return body
}
