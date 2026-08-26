import {
  createRouter,
  type ErrorComponentProps,
} from '@tanstack/react-router'

import { routeTree } from './routeTree.gen'

function ErrorFallback({ error, reset }: ErrorComponentProps) {
  return (
    <main className="public-page public-error" aria-labelledby="error-title">
      <p className="eyebrow">Field Cafe</p>
      <h1 id="error-title">注文画面を表示できません</h1>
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
      <h1 id="not-found-title">この注文URLは利用できません</h1>
      <p>QRコードが期限切れか、注文受付を停止しています。</p>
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
