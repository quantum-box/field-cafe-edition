import { Link, createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/')({
  component: LandingPage,
})

function LandingPage() {
  return (
    <main className="public-page landing-page" aria-labelledby="landing-title">
      <p className="eyebrow">Field Cafe</p>
      <h1 id="landing-title">公開注文ページ</h1>
      <p>お手元のQRコードから注文画面を開いてください。</p>
      <Link className="button button-secondary" to="/unavailable">
        ご利用いただけない場合
      </Link>
    </main>
  )
}
