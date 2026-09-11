/**
 * Where this Worker keeps the Field session token.
 *
 * The Field API issues an opaque `session_token` once, at `POST
 * /v1/public/order-sessions`, and reads it back as `Authorization: OrderSession
 * <token>`. It sets no cookie of its own — it is on `api.<field>` while the
 * order page is on `order.<store>`, and a cookie that reached across those
 * would have to be `SameSite=None`, which is a CSRF surface nobody asked for.
 *
 * So the token stops here. The browser gets a `__Host-` cookie holding nothing
 * but a random id; KV maps that id to the token. A stolen cookie is worth no
 * more than a session at the table it was issued for, and the token itself
 * never leaves the Worker.
 *
 * KV rather than a Durable Object because the access pattern is write-once,
 * read-many, delete-once, keyed by a value that has never been read before.
 * A read of a brand-new key misses every cache and goes to the central store,
 * so there is no window in which a session exists but cannot be found. The one
 * eventually-consistent case is a delete on reset, and a token that outlives
 * its delete by a moment is a token Field has already expired: the worst it
 * buys is a 401 that the screen already knows how to show.
 */
import { env } from 'cloudflare:workers'

import { MIN_SESSION_TTL_SECS } from '../public-order/field-contract'
import { notConfigured } from './upstream'

/** Namespaced so the binding can be shared without keys colliding. */
const KEY_PREFIX = 'public-order-session:'

/** 128 bits of CSPRNG, hex, matching the alphabet the cookie already used. */
const SESSION_ID_PATTERN = /^[0-9a-f]{32}$/u

export interface StoredSession {
  /** The Field session token. Never logged, never sent to the browser. */
  token: string
  /** RFC 3339, as Field reported it. */
  expiresAt: string
  /** Binds reuse to the exact printed QR, including token rotations. */
  publicTokenHash?: string
  /** Needed only by the UI Worker to allocate an additional Field order. */
  publicToken?: string
  entryMode?: string
  sync?: { tableId: string; visitId: string }
}

export async function hashPublicToken(publicToken: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(publicToken))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export function newSessionId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function namespace(): KVNamespace {
  const binding = env.PUBLIC_ORDER_SESSIONS
  if (!binding) {
    throw notConfigured('注文サービスが準備中です。')
  }
  return binding
}

export async function readSession(sessionId: string): Promise<StoredSession | null> {
  if (!SESSION_ID_PATTERN.test(sessionId)) return null
  const stored = await namespace().get<StoredSession>(`${KEY_PREFIX}${sessionId}`, 'json')
  if (!stored || typeof stored.token !== 'string' || stored.token === '') return null
  return stored
}

export async function writeSession(
  sessionId: string,
  session: StoredSession,
  ttlSecs: number,
): Promise<void> {
  await namespace().put(`${KEY_PREFIX}${sessionId}`, JSON.stringify(session), {
    expirationTtl: Math.max(MIN_SESSION_TTL_SECS, Math.trunc(ttlSecs)),
  })
}

export async function deleteSession(sessionId: string): Promise<void> {
  if (!SESSION_ID_PATTERN.test(sessionId)) return
  await namespace().delete(`${KEY_PREFIX}${sessionId}`)
}
