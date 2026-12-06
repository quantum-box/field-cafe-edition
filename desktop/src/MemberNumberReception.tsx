import { useRef, useState } from 'react'
import { createMemberNumberReception, type CreateReceptionResponse } from './api'

/**
 * 会員ナンバーだけの受付（スタッフ用）。
 *
 * 顧客名簿をまだ取り込んでいない店が、紙の「サブスク会員受付表」と同じ欄で
 * 受付を残す。お客さま向けの受付の必須項目（電話番号・愛犬の名前など）は聞かない。
 * 同じ番号の受付は「会員No.<番号>」の1人のお客さまにまとまる。
 */
export default function MemberNumberReception({ onDone }: { onDone: () => void }) {
  const [memberNumber, setMemberNumber] = useState('')
  const [cardNumber, setCardNumber] = useState('')
  const [dogCount, setDogCount] = useState('1')
  const [note, setNote] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<CreateReceptionResponse | null>(null)
  // 送信が失敗したまま同じ内容で送り直しても、受付が2件にならないようにする。
  const requestKey = useRef(crypto.randomUUID())
  const edit = (set: (value: string) => void) => (value: string) => {
    set(value)
    setDone(null)
    setError('')
    requestKey.current = crypto.randomUUID()
  }
  const count = Number(dogCount)
  const canSubmit = !pending && Boolean(memberNumber.trim()) && Number.isInteger(count) && count >= 1 && count <= 20

  const submit = async () => {
    if (!canSubmit) return
    setPending(true)
    setError('')
    try {
      const saved = await createMemberNumberReception({
        requestKey: requestKey.current,
        memberNumber: memberNumber.trim(),
        cardNumber: cardNumber.trim() || undefined,
        dogCount: count,
        note: note.trim() || undefined,
      })
      setDone(saved)
      setMemberNumber('')
      setCardNumber('')
      setDogCount('1')
      setNote('')
      requestKey.current = crypto.randomUUID()
      onDone()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '受付できませんでした。同じ内容でもう一度お試しください。')
    } finally {
      setPending(false)
    }
  }

  return <section className="record-panel" aria-labelledby="member-number-title">
    <h2 id="member-number-title">会員ナンバーで受付</h2>
    <form className="member-number-form" onSubmit={event => { event.preventDefault(); void submit() }}>
      <label>会員ナンバー（必須）
        <input value={memberNumber} inputMode="numeric" maxLength={32} autoComplete="off" onChange={event => edit(setMemberNumber)(event.target.value)} />
      </label>
      <label>カードナンバー
        <input value={cardNumber} inputMode="numeric" maxLength={32} autoComplete="off" onChange={event => edit(setCardNumber)(event.target.value)} />
      </label>
      <label>頭数
        <input type="number" min={1} max={20} value={dogCount} onChange={event => edit(setDogCount)(event.target.value)} />
      </label>
      <label className="member-number-note">メモ（初回時ワクチン等）
        <input value={note} maxLength={500} autoComplete="off" onChange={event => edit(setNote)(event.target.value)} />
      </label>
      <button type="submit" className="primary-button" disabled={!canSubmit}>{pending ? '受付中…' : '受付する'}</button>
    </form>
    <p>名簿にまだいないお客さまも、会員ナンバーだけで受付できます。同じ番号の受付は同じお客さまにまとまります。</p>
    {error && <p role="alert" className="staff-error">{error}</p>}
    {done && <p role="status">受付しました。受付番号 {done.receptionNumber}（{done.customer.name}・{done.dogCount}頭）</p>}
  </section>
}
