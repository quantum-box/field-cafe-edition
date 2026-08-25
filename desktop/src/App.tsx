import { useCallback, useEffect, useState } from 'react'
import { fetchHealth } from './api'
import { CONNECTION_LABELS, HEALTH_POLL_INTERVAL_MS, type ConnectionState } from './connection'
import ReceptionApp from './ReceptionApp'
import StaffApp from './StaffApp'

type View = 'reception' | 'staff'

const VIEWS: { id: View; label: string }[] = [
  { id: 'reception', label: 'セルフ受付' },
  { id: 'staff', label: '顧客管理' },
]

export default function App() {
  const [connection, setConnection] = useState<ConnectionState>('loading')
  const [view, setView] = useState<View>('reception')

  const checkConnection = useCallback(async (signal?: AbortSignal) => {
    try {
      await fetchHealth(signal)
      setConnection('connected')
    } catch {
      if (!signal?.aborted) setConnection('error')
    }
  }, [])

  // 起動時だけでなく一定間隔でも確認する。API やデータベースが途中で落ちたまま
  // 「受付できます」と表示し続けないため。
  useEffect(() => {
    const controller = new AbortController()
    void checkConnection(controller.signal)

    const timer = window.setInterval(() => {
      void checkConnection(controller.signal)
    }, HEALTH_POLL_INTERVAL_MS)

    return () => {
      controller.abort()
      window.clearInterval(timer)
    }
  }, [checkConnection])

  const retryConnection = useCallback(() => {
    void checkConnection()
  }, [checkConnection])

  return (
    <div className="reception-app">
      <header className="app-header">
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true">F</span>
          <div><strong>Field Cafe Edition</strong><span>Bernard Square</span></div>
        </div>
        <nav className="view-switch" aria-label="表示する画面">
          {VIEWS.map((entry) => (
            <button
              key={entry.id}
              type="button"
              className={view === entry.id ? 'is-active' : ''}
              aria-current={view === entry.id ? 'page' : undefined}
              onClick={() => setView(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </nav>
        <div className={`api-pill api-${connection}`} aria-live="polite">
          <span aria-hidden="true" />
          {CONNECTION_LABELS[connection]}
        </div>
      </header>

      {view === 'reception' ? (
        <ReceptionApp connection={connection} onRetryConnection={retryConnection} />
      ) : (
        <StaffApp connection={connection} onRetryConnection={retryConnection} />
      )}
    </div>
  )
}
