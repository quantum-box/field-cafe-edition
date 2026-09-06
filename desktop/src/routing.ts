/**
 * 画面ごとの URL。
 *
 * ADR-0005 は「画面内ルーティングを持たない」ことを前提に、この SPA を
 * Cloudflare Pages へ置いた。実際に店で使うと、その前提は割に合わない——
 * 「メニュー管理を開いて」と伝える手段が口頭しかなく、再読み込みで必ず
 * モバイルオーダーへ戻り、戻るボタンはアプリを閉じてしまう。
 *
 * ここでやっているのは、`App` が持っていた `useState<View>` を履歴 API に
 * 置き換えることだけである。ルータは入れていない。画面は7つで、入れ子も
 * パラメータも無いので、経路表は下の1つで足りる。
 *
 * 経路は1階層までに保つ。ビルドの `base` は Tauri のために `./` で、
 * `/menu` なら `./assets/…` は `/assets/…` に解決されるが、2階層目からは
 * ずれる。深い経路が要るようになったら、`base` の見直しが先である。
 */
import { useEffect, useSyncExternalStore } from 'react'

export type View = 'home' | 'order' | 'reception' | 'staff-order' | 'queue' | 'menu' | 'customers'

/** 画面と URL の対応。この表が唯一の出所で、リンクも復元もここを読む。 */
export const VIEW_PATHS: Record<View, string> = {
  home: '/',
  order: '/order',
  reception: '/reception',
  'staff-order': '/staff-order',
  queue: '/queue',
  menu: '/menu',
  customers: '/customers',
}

/** タブに出す名前。画面の見出しではなく、どの画面かを一言で示すもの。 */
export const VIEW_TITLES: Record<View, string> = {
  home: 'ホーム',
  order: 'モバイルオーダー',
  reception: 'ドッグラン受付',
  'staff-order': '注文入力',
  queue: '注文状況',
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

export const STAFF_VIEWS: View[] = ['home', 'staff-order', 'queue', 'menu', 'customers']

export function isGuestView(view: View): boolean {
  return GUEST_VIEWS.includes(view)
}

/**
 * `/` で開いたときの画面。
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
  const normalized = `/${pathname.replace(/^\/+/, '').replace(/\/+$/, '')}`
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

function snapshot(): string {
  return window.location.pathname
}

/** `pushState` は `popstate` を起こさないので、購読者へは自分で伝える。 */
export function navigate(view: View): void {
  const next = VIEW_PATHS[view]
  if (window.location.pathname !== next) {
    window.history.pushState(null, '', `${next}${window.location.search}`)
  }
  for (const listener of listeners) listener()
}

/**
 * いま開いている画面と、それを切り替える手段。
 *
 * 画面が決まったら URL をその画面の形に直す。`/` や打ち間違いで開いても、
 * アドレスバーに出ているものがそのまま人に渡せる URL になる。
 */
export function useView(): [View, (view: View) => void] {
  const pathname = useSyncExternalStore(subscribe, snapshot, () => VIEW_PATHS[DEFAULT_VIEW])
  const view = viewFromPath(pathname)

  useEffect(() => {
    const canonical = VIEW_PATHS[view]
    if (window.location.pathname !== canonical) {
      window.history.replaceState(null, '', `${canonical}${window.location.search}`)
    }
    document.title = `${VIEW_TITLES[view]} | Field Cafe Edition`
  }, [view])

  return [view, navigate]
}
