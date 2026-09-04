/**
 * The one thing the phone remembers: the code it was last given.
 *
 * A guest who closes the tab on the way to the counter should not have to
 * type everything again. The code, the store and the expiry are enough to
 * show the completion screen back; nothing personal beyond the guest's own
 * name is kept, and it is scoped to the store's URL.
 */
import type { PreReception } from './contract'

const KEY_PREFIX = 'field-cafe:pre-reception:'

function key(tenantId: string): string {
  return `${KEY_PREFIX}${tenantId}`
}

function isExpired(value: PreReception, nowMs: number): boolean {
  const expiry = value.expiresAt.includes('+') || value.expiresAt.endsWith('Z')
    ? value.expiresAt
    : `${value.expiresAt}+09:00`
  const parsed = Date.parse(expiry)
  return Number.isFinite(parsed) && parsed <= nowMs
}

export function rememberPreReception(tenantId: string, value: PreReception): void {
  try {
    window.localStorage.setItem(key(tenantId), JSON.stringify(value))
  } catch {
    // Private mode or a full store: the screen still shows the code once.
  }
}

export function recallPreReception(tenantId: string, nowMs: number = Date.now()): PreReception | null {
  try {
    const raw = window.localStorage.getItem(key(tenantId))
    if (!raw) return null
    const value = JSON.parse(raw) as PreReception
    if (typeof value?.code !== 'string' || value.code === '' || isExpired(value, nowMs)) {
      window.localStorage.removeItem(key(tenantId))
      return null
    }
    return value
  } catch {
    return null
  }
}

export function forgetPreReception(tenantId: string): void {
  try {
    window.localStorage.removeItem(key(tenantId))
  } catch {
    // Nothing to do; the next visit simply starts from the form.
  }
}
