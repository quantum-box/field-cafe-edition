import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/unavailable')({
  component: UnavailablePage,
})

function UnavailablePage() {
  return (
    <main className="public-page public-error" aria-labelledby="unavailable-title">
      <p className="eyebrow">Field Cafe</p>
      <h1 id="unavailable-title">ただいま注文を受け付けていません</h1>
      <p>スタッフへお声がけください。</p>
    </main>
  )
}
