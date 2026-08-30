import { useState } from 'react'
import CustomerAdmin from './CustomerAdmin'
import MenuAdmin from './MenuAdmin'
import OrderPad from './OrderPad'
import OrderQueue from './OrderQueue'
import Reception from './Reception'
import { useCurrentStore } from './auth/useCurrentStore'

/**
 * One terminal, several jobs.
 *
 * The guest-facing views come first because the tablet spends most of its day
 * facing the room; the staff views sit behind their own tab. The tabs are a way
 * of switching screens, not a permission boundary: `AuthGate` has already
 * settled who is signed in and which store they act as before any of this
 * renders, and the API checks that claim on every request (ADR-0003).
 */
type View = 'order' | 'reception' | 'staff-order' | 'queue' | 'menu' | 'customers'

const GUEST_VIEWS: { id: View; label: string }[] = [
  { id: 'order', label: 'モバイルオーダー' },
  { id: 'reception', label: 'ドッグラン受付' },
]

const STAFF_VIEWS: { id: View; label: string }[] = [
  { id: 'staff-order', label: '注文入力' },
  { id: 'queue', label: '注文状況' },
  { id: 'menu', label: 'メニュー管理' },
  { id: 'customers', label: '顧客管理' },
]

export default function App() {
  const [view, setView] = useState<View>('order')
  // 1つの配備が複数の店舗を捌くので、屋号は固定できない（ADR-0003）。
  const store = useCurrentStore()

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true">
            F
          </span>
          <div>
            <strong>Field Cafe Edition</strong>
            <span>{store?.name}</span>
          </div>
        </div>
        <nav className="view-switch" aria-label="画面の切り替え">
          <p className="view-group">
            <span>お客さま</span>
            {GUEST_VIEWS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={view === entry.id ? 'is-selected' : ''}
                aria-current={view === entry.id ? 'page' : undefined}
                onClick={() => setView(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </p>
          <p className="view-group">
            <span>スタッフ</span>
            {STAFF_VIEWS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                className={view === entry.id ? 'is-selected' : ''}
                aria-current={view === entry.id ? 'page' : undefined}
                onClick={() => setView(entry.id)}
              >
                {entry.label}
              </button>
            ))}
          </p>
        </nav>
      </header>

      <main className="app-main">
        {view === 'order' && <OrderPad channel="self" />}
        {view === 'staff-order' && <OrderPad channel="staff" />}
        {view === 'queue' && <OrderQueue />}
        {view === 'menu' && <MenuAdmin />}
        {view === 'reception' && <Reception />}
        {view === 'customers' && <CustomerAdmin />}
      </main>
    </div>
  )
}
