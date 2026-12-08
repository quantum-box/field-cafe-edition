import type { MouseEvent } from 'react'
import { ChevronDown, Home as HomeIcon, QrCode, Store } from 'lucide-react'
import CustomerAdmin from './CustomerAdmin'
import Home from './Home'
import MenuAdmin from './MenuAdmin'
import OrderPad from './OrderPad'
import OrderQueue from './OrderQueue'
import OrderBoardStages from './OrderBoardStages'
import Cashier from './Cashier'
import TableQrAdmin from './TableQrAdmin'
import Reception from './Reception'
import ReceptionAdmin from './ReceptionAdmin'
import { useCurrentStore } from './auth/useCurrentStore'
import { useChooseStore } from './auth/storeSelection'
import {
  GUEST_VIEWS,
  isGuestView,
  useView,
  viewPath,
  VIEW_TITLES,
  type View,
} from './routing'

/**
 * One terminal, several jobs.
 *
 * スタッフの画面はヘッダーのタブで行き来する。お客さま向けの画面はそこへ
 * 混ぜない。端末を渡している間に、タブ1つで売上や顧客台帳を開けてしまうし、
 * 屋号の隣に「スタッフ」と並んでいること自体が、触ってよさそうに見える。
 *
 * お客さま画面は新しいタブで開き、ヘッダーを描かない。新しいタブは履歴が
 * 空なので、戻るボタンでも管理画面へは戻れない。管理画面へ戻す操作は
 * 「スタッフがそのタブを閉じる」だけである。
 *
 * これはブラウザ版の仕組みである（ADR-0005）。Tauri 版はウィンドウが1つで
 * `target="_blank"` を開けないので、お客さま画面はブラウザ版で使う。
 *
 * タブは権限の境界ではない。誰がサインインしていてどの店舗として操作するかは
 * `AuthGate` がここより前に決めていて、API は要求ごとにその主張を確かめる
 * （ADR-0003）。ここでやっているのは、渡した端末で何が目に入るかの管理である。
 *
 * どの画面かは URL が持つ（`routing.ts`）。タブはその URL へのリンクなので、
 * 再読み込みでも戻るボタンでも同じ画面に居られるし、「メニュー管理を開いて」を
 * URL 1本で渡せる。`/` は行き先を選ぶためのホーム（`Home.tsx`）である。
 */
export default function App() {
  const [view, go] = useView()
  // 1つの配備が複数の店舗を捌くので、屋号は固定できない（ADR-0003）。
  const store = useCurrentStore()
  const chooseStore = useChooseStore()

  // お客さまへ渡す画面。ヘッダーも屋号も出さず、この画面だけを描く。
  if (isGuestView(view)) {
    return (
      <div className="app-shell is-guest">
        <main className="app-main">
          {view === 'order' && <OrderPad channel="self" />}
          {view === 'reception' && <Reception />}
        </main>
      </div>
    )
  }

  /**
   * 素のリンクとして残しておきたいので、履歴を触るのは普通のクリックだけに
   * する。修飾キーや中クリックはブラウザに渡して、別タブで開けるようにする。
   */
  const follow = (next: View) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented) return
    if (event.button !== 0) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    event.currentTarget.closest('details')?.removeAttribute('open')
    go(next)
  }

  const staffTab = (entry: View) => (
    <a
      key={entry}
      href={viewPath(entry)}
      className={view === entry ? 'is-selected' : ''}
      aria-current={view === entry ? 'page' : undefined}
      onClick={follow(entry)}
    >
      {VIEW_TITLES[entry]}
    </a>
  )

  /**
   * お客さま画面へのリンクは素のままにしておく。`onClick` で履歴を触らないので、
   * ブラウザがそのまま新しいタブを開く——押した側の管理画面はそこに残り、
   * 開いた側の履歴は空になる。
   */
  const guestTab = (entry: View) => (
    <a
      key={entry}
      href={viewPath(entry)}
      target="_blank"
      rel="noopener"
      title="新しいタブで開きます"
    >
      {VIEW_TITLES[entry]}
      <span aria-hidden="true"> ↗</span>
    </a>
  )

  const navGroup = (label: string, entries: View[]) => (
    <details className="admin-nav-group" name="admin-navigation">
      <summary className={entries.includes(view) ? 'is-selected' : ''}>
        {label}
        <ChevronDown size={15} aria-hidden="true" />
      </summary>
      <div className="admin-nav-menu">{entries.map(staffTab)}</div>
    </details>
  )

  return (
    <div className="app-shell admin-shell">
      <header className="app-header">
        <a
          className="admin-brand"
          href={viewPath('home')}
          onClick={follow('home')}
        >
          <span className="brand-mark" aria-hidden="true">
            F
          </span>
          <strong>Field Cafe Edition</strong>
        </a>
        <button
          type="button"
          className="admin-store"
          aria-label="店舗を切り替え"
          onClick={chooseStore}
        >
          <Store size={17} aria-hidden="true" />
          <span>{store?.name ?? '店舗を選択'}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </button>
        <nav className="view-switch" aria-label="画面の切り替え">
          <a
            className={`admin-home-link${view === 'home' ? ' is-selected' : ''}`}
            href={viewPath('home')}
            onClick={follow('home')}
            aria-label="ホーム"
          >
            <HomeIcon size={18} aria-hidden="true" />
          </a>
          {navGroup('注文', ['staff-order', 'queue', 'kitchen', 'board-stages'])}
          {staffTab('cashier')}
          {staffTab('menu')}
          {staffTab('table-qrs')}
          {staffTab('customers')}
          {navGroup('受付', ['reception-review'])}
          <details
            className="admin-nav-group admin-guest-nav"
            name="admin-navigation"
          >
            <summary>
              お客さま用
              <ChevronDown size={15} aria-hidden="true" />
            </summary>
            <div className="admin-nav-menu">{GUEST_VIEWS.map(guestTab)}</div>
          </details>
        </nav>
      </header>
      <div className="admin-breadcrumb" aria-label="パンくず">
        <a href={viewPath('home')} onClick={follow('home')}>
          ホーム
        </a>
        {view !== 'home' && (
          <>
            <span aria-hidden="true">/</span>
            <span>
              {view === 'table-qrs' ? (
                <>
                  <QrCode size={14} aria-hidden="true" />
                  卓上QR
                </>
              ) : (
                VIEW_TITLES[view]
              )}
            </span>
          </>
        )}
      </div>
      <main className="app-main">
        {view === 'home' && <Home onOpen={go} />}
        {view === 'staff-order' && <OrderPad channel="staff" />}
        {view === 'queue' && <OrderQueue key={store?.id} />}
        {view === 'kitchen' && <OrderQueue key={store?.id} kitchen />}
        {view === 'board-stages' && <OrderBoardStages key={store?.id} />}
        {view === 'cashier' && <Cashier key={store?.id} />}
        {view === 'table-qrs' && <TableQrAdmin />}
        {view === 'menu' && <MenuAdmin />}
        {view === 'reception-review' && <ReceptionAdmin key={store?.id} />}
        {view === 'customers' && <CustomerAdmin />}
      </main>
    </div>
  )
}
