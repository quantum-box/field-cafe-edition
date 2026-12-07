import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { currentStore } from './auth/session'
import { createMenuItem, extractMenuItems, HttpApiError, type ExtractedMenuItem } from './api'

import { downscalePhoto } from './photo'

interface Row {
  key: number
  include: boolean
  name: string
  /** Kept as typed so an empty or half-typed price can be corrected. */
  price: string
  category: string
  description: string
  status: 'idle' | 'saved' | 'failed'
  message?: string
}

function toRow(candidate: ExtractedMenuItem, key: number): Row {
  return {
    key,
    include: true,
    name: candidate.name,
    price: candidate.price === null ? '' : String(candidate.price),
    category: candidate.category ?? '',
    description: candidate.description ?? '',
    status: 'idle',
  }
}


/**
 * Photo reading is a paid Field feature. Once Field refuses it for lack of
 * billing, the refusal is remembered per store so the next visit says so
 * before a photo is chosen, instead of after a read that cannot succeed.
 */
const unavailableKey = (storeId: string | undefined) => `field-cafe.menu-photo-unavailable.${storeId ?? ''}`

function rememberedUnavailable(): string | null {
  try {
    return localStorage.getItem(unavailableKey(currentStore()?.id))
  } catch {
    return null
  }
}

function rememberUnavailable(message: string | null) {
  try {
    const key = unavailableKey(currentStore()?.id)
    if (message === null) localStorage.removeItem(key)
    else localStorage.setItem(key, message)
  } catch {
    // Storage may be off (private mode); the message still shows this time.
  }
}

const PAYMENT_REQUIRED_FALLBACK = 'このアカウントでは写真の読み取りが使えません。管理者に支払い設定を確認してください。'

/**
 * Field's own failure text is English and about its internals, so staff see
 * only what happened and what to do. Messages written by this app's API
 * (codes not starting with `field_`) are already meant for staff.
 */
function readFailureMessage(caught: unknown): string {
  if (!(caught instanceof HttpApiError)) {
    return caught instanceof Error && /[ぁ-んァ-ヶ一-龠]/.test(caught.message)
      ? caught.message
      : '写真を読み取れませんでした。通信状況を確認して、もう一度お試しください。'
  }
  if (caught.status === 402) return caught.code === 'field_payment_required' ? caught.message : PAYMENT_REQUIRED_FALLBACK
  if (!caught.code?.startsWith('field_')) return caught.message
  if (caught.status === 403) return '写真からメニューを読み取る権限がありません。管理者に確認してください。'
  if (caught.status >= 500) return '写真を読み取れませんでした。時間をおいてもう一度お試しください。'
  return '写真を読み取れませんでした。明るく正面から撮った写真でもう一度お試しください。'
}

function priceError(row: Row): string | null {
  if (row.price.trim() === '') return '価格を入力してください'
  if (!/^\d+$/.test(row.price.trim())) return '価格は0以上の整数で入力してください'
  return null
}

/**
 * Reads a photographed paper menu or chalkboard into candidate rows that the
 * staff member checks before anything reaches the product master. Rows are
 * registered unpublished, so nothing appears to guests until someone
 * publishes it from the list.
 */
export default function MenuPhotoImport({ onRegistered }: { onRegistered: () => void }) {
  const [open, setOpen] = useState(false)
  const [reading, setReading] = useState(false)
  const [registering, setRegistering] = useState(false)
  const [rows, setRows] = useState<Row[]>([])
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** Set when Field refuses photo reading for lack of billing on this store. */
  const [unavailable, setUnavailable] = useState<string | null>(rememberedUnavailable)
  const fileInput = useRef<HTMLInputElement>(null)
  /** Row keys never repeat across photos, so a late save cannot mark a row from the next photo. */
  const nextKey = useRef(0)
  /** False once the screen is gone (sign-out or store switch); a running batch stops there. */
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const choose = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setReading(true)
    setError(null)
    setNotice(null)
    try {
      const candidates = await extractMenuItems(await downscalePhoto(file))
      setRows(candidates.map((candidate) => toRow(candidate, nextKey.current++)))
      if (candidates.length === 0) setError('メニューを読み取れませんでした。明るく正面から撮った写真でもう一度お試しください。')
    } catch (caught) {
      const message = readFailureMessage(caught)
      if (caught instanceof HttpApiError && caught.status === 402) {
        rememberUnavailable(message)
        setUnavailable(message)
      } else {
        setError(message)
      }
    } finally {
      setReading(false)
    }
  }

  const patch = (key: number, change: Partial<Row>) =>
    setRows((current) => current.map((row) => (row.key === key ? { ...row, ...change, status: change.status ?? 'idle' } : row)))

  const pending = rows.filter((row) => row.include && row.status !== 'saved')
  const invalid = pending.some((row) => row.name.trim() === '' || priceError(row) !== null)

  const register = async () => {
    setRegistering(true)
    setError(null)
    let saved = 0
    // Every row belongs to the store the photo was registered for. If the
    // store changes mid-batch, the rest must not be written to the new one.
    const store = currentStore()?.id
    let stopped = false
    for (const row of pending) {
      if (!mounted.current || currentStore()?.id !== store) {
        stopped = true
        break
      }
      try {
        await createMenuItem({
          name: row.name.trim(),
          price: Number(row.price.trim()),
          category: row.category.trim() || null,
          description: row.description.trim() || null,
          published: false,
        })
        saved += 1
        setRows((current) => current.map((each) => (each.key === row.key ? { ...each, status: 'saved', message: undefined } : each)))
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : '登録できませんでした'
        setRows((current) => current.map((each) => (each.key === row.key ? { ...each, status: 'failed', message } : each)))
      }
    }
    if (!mounted.current) return
    setRegistering(false)
    if (stopped) {
      setError('店舗が切り替わったため、登録を途中で止めました。元の店舗で残りを登録してください。')
      if (saved > 0) onRegistered()
      return
    }
    if (saved > 0) {
      onRegistered()
      setNotice(`${saved}件を非公開で登録しました。一覧で内容を確認して公開してください。`)
    }
    if (saved < pending.length) setError(`${pending.length - saved}件を登録できませんでした。内容を直してもう一度登録してください。`)
  }

  if (!open) {
    return (
      <div className="menu-photo-import">
        <button type="button" className="retry-api" onClick={() => setOpen(true)}>
          写真からメニューを追加
        </button>
      </div>
    )
  }

  return (
    <section className="menu-form menu-photo-import" aria-label="写真からメニューを追加">
      <h2>写真からメニューを追加</h2>
      <p className="menu-photo-hint">紙のメニュー表や黒板の写真から、メニュー名・価格・カテゴリ・説明を読み取ります。内容を確認・修正してから登録してください。登録したメニューは非公開になります。</p>
      {unavailable && (
        <div className="menu-photo-unavailable" role="alert">
          <p>{unavailable}</p>
          <button type="button" className="back-button" onClick={() => { rememberUnavailable(null); setUnavailable(null) }}>
            支払い設定を済ませたので、もう一度試す
          </button>
        </div>
      )}
      <button type="button" className="retry-api menu-photo-pick" onClick={() => fileInput.current?.click()} disabled={reading || registering || unavailable !== null}>
        {reading ? '読み取り中…' : rows.length ? '別の写真を読み込む' : '写真を選ぶ'}
      </button>
      <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp,image/heic" capture="environment" onChange={choose} disabled={reading || registering || unavailable !== null} hidden />
      {error && <p className="step-error" role="alert">{error}</p>}
      {notice && <p className="menu-photo-notice" role="status">{notice}</p>}
      {rows.length > 0 && (
        <table className="menu-photo-table">
          <thead>
            <tr>
              <th>登録</th>
              <th>メニュー名</th>
              <th>価格（円）</th>
              <th>カテゴリ</th>
              <th>説明</th>
              <th>状態</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const rowError = row.include && row.status !== 'saved' ? (row.name.trim() === '' ? 'メニュー名を入力してください' : priceError(row)) : null
              const locked = row.status === 'saved' || registering || reading
              return (
                <tr key={row.key} className={row.include ? undefined : 'is-excluded'}>
                  <td>
                    <input type="checkbox" aria-label={`${index + 1}行目を登録する`} checked={row.include} disabled={locked} onChange={(event) => patch(row.key, { include: event.target.checked })} />
                  </td>
                  <td><input aria-label={`${index + 1}行目のメニュー名`} value={row.name} disabled={locked} onChange={(event) => patch(row.key, { name: event.target.value })} /></td>
                  <td><input aria-label={`${index + 1}行目の価格`} inputMode="numeric" value={row.price} disabled={locked} onChange={(event) => patch(row.key, { price: event.target.value })} /></td>
                  <td><input aria-label={`${index + 1}行目のカテゴリ`} value={row.category} disabled={locked} onChange={(event) => patch(row.key, { category: event.target.value })} /></td>
                  <td><input aria-label={`${index + 1}行目の説明`} value={row.description} disabled={locked} onChange={(event) => patch(row.key, { description: event.target.value })} /></td>
                  <td className="menu-photo-status">
                    {row.status === 'saved' ? '登録済み' : row.status === 'failed' ? row.message : rowError ?? ''}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      <footer className="step-actions">
        <button type="button" className="back-button" onClick={() => { setOpen(false); setRows([]); setError(null); setNotice(null) }} disabled={registering}>
          閉じる
        </button>
        {rows.length > 0 && (
          <button type="button" className="primary-button" onClick={register} disabled={reading || registering || pending.length === 0 || invalid}>
            {registering ? '登録中…' : `選んだ${pending.length}件を登録する`}
          </button>
        )}
      </footer>
    </section>
  )
}
