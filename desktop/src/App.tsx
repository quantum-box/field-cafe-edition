import { useCallback, useEffect, useState } from 'react'
import { fetchHealth, type HealthResponse } from './api'

type ConnectionState =
  | { kind: 'loading' }
  | { kind: 'connected'; health: HealthResponse }
  | { kind: 'error'; message: string }

export default function App() {
  const [connection, setConnection] = useState<ConnectionState>({ kind: 'loading' })

  const checkConnection = useCallback(async (signal?: AbortSignal) => {
    setConnection({ kind: 'loading' })
    try {
      const health = await fetchHealth(signal)
      setConnection({ kind: 'connected', health })
    } catch (error) {
      if (signal?.aborted) return
      setConnection({
        kind: 'error',
        message: error instanceof Error ? error.message : 'API に接続できませんでした',
      })
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void checkConnection(controller.signal)
    return () => controller.abort()
  }, [checkConnection])

  return (
    <main className="service-console">
      <section className="masthead" aria-labelledby="app-title">
        <div className="utility-line">
          <span>Quantum Box</span>
          <span>Cafe operations / desktop</span>
        </div>
        <h1 id="app-title">
          <span>Field</span>
          <span>Cafe</span>
          <span>Edition</span>
        </h1>
        <p className="lead">カフェの現場業務を、ひとつのデスクトップに。</p>
      </section>

      <section className="opening-check" aria-labelledby="check-title">
        <div className="ticket-edge" aria-hidden="true" />
        <header className="ticket-header">
          <div>
            <span className="ticket-kicker">Opening check</span>
            <h2 id="check-title">開店前チェック</h2>
          </div>
          <span className="ticket-number">#001</span>
        </header>

        <div className={`status-row status-${connection.kind}`} aria-live="polite">
          <span className="status-dot" aria-hidden="true" />
          <div>
            <span className="status-label">Rust API</span>
            {connection.kind === 'loading' && <strong>接続を確認しています…</strong>}
            {connection.kind === 'connected' && (
              <strong>{connection.health.service} は稼働中です</strong>
            )}
            {connection.kind === 'error' && <strong>API に接続できません</strong>}
          </div>
        </div>

        {connection.kind === 'error' ? (
          <div className="error-panel">
            <p>
              <span>{connection.message}</span>
              Rust API を起動してから再接続してください。
            </p>
            <button type="button" onClick={() => void checkConnection()}>
              接続を再確認
            </button>
          </div>
        ) : (
          <p className="ticket-note">UI と API の初期接続を自動で確認します。</p>
        )}

        <footer className="ticket-footer">
          <span>Local service</span>
          <span>Rust + Tauri</span>
        </footer>
      </section>
    </main>
  )
}
