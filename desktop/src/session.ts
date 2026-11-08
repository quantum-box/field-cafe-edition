/**
 * A cart in TACHYON Field belongs to a session when nobody is signed in, so
 * every phone needs a stable id for as long as it is ordering. It identifies
 * the device, never the person: it is thrown away when the tab closes, and a
 * shared counter tablet starts a fresh one for each guest.
 */
const SESSION_KEY = 'field-cafe.order-session'

export function currentSessionId(): string {
  const existing = sessionStorage.getItem(SESSION_KEY)
  if (existing) return existing

  const created =
    typeof crypto?.randomUUID === 'function'
      ? crypto.randomUUID()
      : `s-${Date.now()}-${Math.floor(Math.random() * 1e9)}`
  sessionStorage.setItem(SESSION_KEY, created)
  return created
}

export function startNewSession(): string {
  sessionStorage.removeItem(SESSION_KEY)
  return currentSessionId()
}

/** Put back the session a saved draft was started under (see orderDraft.ts). */
export function restoreSession(sessionId: string): void {
  sessionStorage.setItem(SESSION_KEY, sessionId)
}
