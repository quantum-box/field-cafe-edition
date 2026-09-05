import type { MouseEvent } from 'react'
import CustomerAdmin from './CustomerAdmin'
import MenuAdmin from './MenuAdmin'
import OrderPad from './OrderPad'
import OrderQueue from './OrderQueue'
import Reception from './Reception'
import { useCurrentStore } from './auth/useCurrentStore'
import { useView, VIEW_PATHS, VIEW_TITLES, type View } from './routing'

/**
 * One terminal, several jobs.
 *
 * The guest-facing views come first because the tablet spends most of its day
 * facing the room; the staff views sit behind their own tab. The tabs are a way
 * of switching screens, not a permission boundary: `AuthGate` has already
 * settled who is signed in and which store they act as before any of this
 * renders, and the API checks that claim on every request (ADR-0003).
 *
 * どの画面かは URL が持つ（`routing.ts`）。タブはその URL へのリンクなので、
 * 再読み込みでも戻るボタンでも同じ画面に居られるし、「メニュー管理を開いて」を
 * URL 1本で渡せる。
 */
const GUEST_VIEWS: View[] = ['order', 'reception']

const STAFF_VIEWS: View[] = ['staff-order', 'queue', 'menu', 'customers']

export default function App() {
  const [view, go] = useView()
  // 1つの配備が複数の店舗を捌くので、屋号は固定できない（ADR-0003）。
  const store = useCurrentStore()

  /**
   * 素のリンクとして残しておきたいので、履歴を触るのは普通のクリックだけに
   * する。修飾キーや中クリックはブラウザに渡して、別タブで開けるようにする。
   */
  const follow = (next: View) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented) return
    if (event.button !== 0) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    go(next)
  }

  const tab = (entry: View) => (
    <a
      key={entry}
      href={VIEW_PATHS[entry]}
      className={view === entry ? 'is-selected' : ''}
      aria-current={view === entry ? 'page' : undefined}
      onClick={follow(entry)}
    >
      {VIEW_TITLES[entry]}
    </a>
  )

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
            {GUEST_VIEWS.map(tab)}
          </p>
          <p className="view-group">
            <span>スタッフ</span>
            {STAFF_VIEWS.map(tab)}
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
