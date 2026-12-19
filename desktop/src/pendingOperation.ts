/** Keep uncertain commands across reloads in this tab; never mint a new key on retry. */
export function readPending<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return null
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const object = value as Record<string, unknown>
    const command = object.body ?? object
    if (!command || typeof command !== 'object' || Array.isArray(command)) return null
    if (typeof (command as Record<string, unknown>).requestKey !== 'string') return null
    if (object.body && !['amend', 'counter-payment', 'counter-refund', 'counter-discount'].includes(String(object.action))) return null
    return value as T
  } catch { return null }
}
export function savePending<T>(key: string, command: T): void {
  try { sessionStorage.setItem(key, JSON.stringify(command)) }
  catch { throw new Error('再試行情報を保存できません。この端末の保存設定を確認してください。操作はまだ送信していません。') }
}
export function clearPending(key: string): void {
  // A failed local cleanup must never turn a committed payment into a new attempt.
  try { sessionStorage.removeItem(key) } catch { /* An exact replay remains safe. */ }
}
