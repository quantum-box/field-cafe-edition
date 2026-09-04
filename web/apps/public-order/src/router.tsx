import {
  createRouter,
  type ErrorComponentProps,
} from '@tanstack/react-router'

import { routeTree } from './routeTree.gen'

function ErrorFallback({ error, reset }: ErrorComponentProps) {
  return (
    <main className="public-page public-error" aria-labelledby="error-title">
      <p className="eyebrow">Field Cafe</p>
      <h1 id="error-title">画面を表示できません</h1>
      <p>{error instanceof Error ? error.message : '時間をおいて、もう一度お試しください。'}</p>
      <button type="button" className="button button-primary" onClick={reset}>
        もう一度試す
      </button>
    </main>
  )
}

function NotFound() {
  return (
    <main className="public-page public-error" aria-labelledby="not-found-title">
      <p className="eyebrow">Field Cafe</p>
      <h1 id="not-found-title">このURLは利用できません</h1>
      <p>QRコードが期限切れか、受付を停止しています。店舗のQRコードをもう一度読み取ってください。</p>
    </main>
  )
}

export function getRouter() {
  return createRouter({
    routeTree,
    defaultPreload: 'intent',
    defaultErrorComponent: ErrorFallback,
    defaultNotFoundComponent: NotFound,
    scrollRestoration: false,
  })
}
