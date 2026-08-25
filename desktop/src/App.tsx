import { useState } from 'react'
import CustomerAdmin from './CustomerAdmin'
import MenuAdmin from './MenuAdmin'
import OrderPad from './OrderPad'
import OrderQueue from './OrderQueue'
import Reception from './Reception'

/**
 * One terminal, several jobs.
 *
 * The guest-facing views come first because the tablet spends most of its day
 * facing the room; the staff views sit behind their own tab. Sign-in is not
 * part of this slice — the API forwards whatever bearer it is given and falls
 * back to the store's own token — so the tabs are a way of switching screens,
 * not a permission boundary.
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

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand-lockup">
          <span className="brand-mark" aria-hidden="true">
            F
          </span>
          <div>
            <strong>Field Cafe Edition</strong>
            <span>Bernard Square</span>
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
