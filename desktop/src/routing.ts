/** Tenant-scoped console routes. The URL owns the active tenant and view. */
import { useEffect, useSyncExternalStore } from 'react'

export type View = 'home' | 'order' | 'reception' | 'staff-order' | 'queue' | 'table-qrs' | 'menu' | 'customers' | 'kitchen' | 'cashier' | 'reception-review' | 'board-stages'

/** 画面と URL の対応。この表が唯一の出所で、リンクも復元もここを読む。 */
export const VIEW_PATHS: Record<View, string> = {
  home: '/',
  kitchen: '/kitchen',
  'board-stages': '/board-stages',
  cashier: '/cashier',
  order: '/order',
  reception: '/reception',
  'reception-review': '/reception-review',
  'staff-order': '/staff-order',
  queue: '/queue',
  'table-qrs': '/table-qrs',
  menu: '/menu',
  customers: '/customers',
}

/** タブに出す名前。画面の見出しではなく、どの画面かを一言で示すもの。 */
export const VIEW_TITLES: Record<View, string> = {
  home: 'ホーム',
  kitchen: '厨房モニター',
  'board-stages': '注文ボードの段階',
  cashier: '会計・締め',
  order: 'モバイルオーダー',
  reception: 'ドッグラン受付',
  'reception-review': 'ドッグラン受付確認',
  'staff-order': '注文入力',
  queue: '注文状況',
  'table-qrs': '卓上 QR',
  menu: 'メニュー管理',
  customers: '顧客管理',
}

/**
 * お客さま向けの画面と、スタッフ向けの画面。
 *
 * 分けているのは見出しのためではなく、開き方が違うからである。お客さま画面は
 * ヘッダーを持たない別タブとして開く（`App.tsx`）ので、「どちらの側か」を
 * 画面の一覧と同じ場所に置いておく。
 */
export const GUEST_VIEWS: View[] = ['order', 'reception']

export const STAFF_VIEWS: View[] = ['home', 'reception-review', 'staff-order', 'queue', 'kitchen', 'board-stages', 'cashier', 'table-qrs', 'menu', 'customers']

export function isGuestView(view: View): boolean {
  return GUEST_VIEWS.includes(view)
}

/**
 * テナントのホーム画面。管理コンソールの `/` 自体は AuthGate が店舗選択に使う。
 *
 * お客さま画面はヘッダーを描かないので、ここを `order` にすると開いた人が
 * どこへも行けなくなる。かといって業務画面のどれかを既定にするのも決め手が
 * ない——注文入力も注文状況も、その仕事をしに来た人のための画面である。
 * `/` はどこへでも行ける入口にして、そこから選んでもらう（`Home.tsx`）。
 */
export const DEFAULT_VIEW: View = 'home'

const VIEWS = Object.keys(VIEW_PATHS) as View[]

/**
 * URL から画面を決める。知らない経路は既定の画面にする——静的ホスティングの
 * fallback は打ち間違いも index.html で返すので、404 を作るより、開いた人が
 * そのまま操作できる方がよい。
 */
export function viewFromPath(pathname: string): View {
  const localPath = pathname.replace(/^\/t\/[^/]+(?=\/|$)/, '')
  const normalized = `/${localPath.replace(/^\/+/, '').replace(/\/+$/, '')}`
  if (/^\/menu\/(?:new|[^/]+\/edit)$/.test(normalized)) return 'menu'
  return VIEWS.find((view) => VIEW_PATHS[view] === normalized) ?? DEFAULT_VIEW
}

const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener('popstate', listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('popstate', listener)
  }
}

export function tenantFromPath(pathname: string): string | null {
  const match = /^\/t\/([^/]+)(?:\/|$)/.exec(pathname)
  if (!match) return null
  try {
    const id = decodeURIComponent(match[1])
    return /^[A-Za-z0-9_-]+$/.test(id) ? id : null
  } catch { return null }
}

export function viewPath(view: View, tenantId = tenantFromPath(window.location.pathname)): string {
  return tenantId ? `/t/${encodeURIComponent(tenantId)}${view === 'home' ? '' : VIEW_PATHS[view]}` : VIEW_PATHS[view]
}

export function navigatePath(path: string, replace = false): void {
  if (window.location.pathname !== path) {
    window.history[replace ? 'replaceState' : 'pushState'](null, '', path)
  }
  for (const listener of listeners) listener()
}

export function usePathname(): string {
  return useSyncExternalStore(subscribe, snapshot, () => '/')
}

function snapshot(): string {
  return window.location.pathname
}

/** `pushState` は `popstate` を起こさないので、購読者へは自分で伝える。 */
export function navigate(view: View): void {
  navigatePath(viewPath(view))
}

/**
 * いま開いている画面と、それを切り替える手段。
 *
 * 画面が決まったら URL をその画面の形に直す。`/` や打ち間違いで開いても、
 * アドレスバーに出ているものがそのまま人に渡せる URL になる。
 */
export function useView(): [View, (view: View) => void] {
  const pathname = usePathname()
  const view = viewFromPath(pathname)

  useEffect(() => {
    const canonical = viewPath(view, tenantFromPath(pathname))
    const isMenuEditor = view === 'menu' && /\/menu\/(?:new|[^/]+\/edit)\/?$/.test(pathname)
    if (!isMenuEditor && window.location.pathname !== canonical) {
      navigatePath(canonical, true)
    }
    document.title = `${VIEW_TITLES[view]} | Field Cafe Edition`
  }, [view, pathname])

  return [view, navigate]
}
