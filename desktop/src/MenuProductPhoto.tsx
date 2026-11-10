import { useEffect, useRef, useState } from 'react'
import { uploadMenuPhoto, type MenuItem } from './api'

interface Props {
  item: MenuItem | undefined
  disabled?: boolean
  onUploaded: (item: MenuItem) => void
  onBusyChange: (busy: boolean) => void
}

export default function MenuProductPhoto({ item, disabled = false, onUploaded, onBusyChange }: Props) {
  const [file, setFile] = useState<File | null>(null)
  const [preview, setPreview] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (!file) { setPreview(null); return }
    const url = URL.createObjectURL(file)
    setPreview(url)
    return () => URL.revokeObjectURL(url)
  }, [file])

  const upload = async () => {
    if (!item || !file || busy) return
    setBusy(true)
    onBusyChange(true)
    setError(null)
    setNotice(null)
    try {
      const saved = await uploadMenuPhoto(item.id, file)
      if (!mounted.current) return
      onUploaded(saved)
      setFile(null)
      if (inputRef.current) inputRef.current.value = ''
      setNotice('写真を保存しました。注文画面の先頭の写真として表示されます。')
    } catch (caught) {
      if (mounted.current) setError(caught instanceof Error ? caught.message : '写真を保存できませんでした。')
    } finally {
      if (mounted.current) setBusy(false)
      onBusyChange(false)
    }
  }

  const image = preview ?? item?.imageUrls?.[0]
  return (
    <fieldset className="menu-product-photo" disabled={busy || disabled}>
      <legend>商品写真 <small>任意</small></legend>
      {image && <img src={image} alt={preview ? '選択した商品写真のプレビュー' : `${item?.name}の商品写真`} />}
      {!item ? <p>メニューを登録してから、編集画面で写真を追加できます。</p> : <>
        <p>JPEG・PNG・WebP・GIF、10MB以下。保存した写真は注文画面にも表示されます。</p>
        <label className="field">
          <span>商品写真を選ぶ</span>
          <input ref={inputRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif" onChange={event => {
            setFile(event.target.files?.[0] ?? null)
            setError(null)
            setNotice(null)
          }} />
        </label>
        {file && <button type="button" className="primary-button" onClick={() => void upload()}>{busy ? '写真を保存中…' : '写真を保存する'}</button>}
        <p>「写真を保存する」で写真を保存します。メニュー名・価格の変更は下の保存ボタンで保存してください。</p>
      </>}
      {error && <p className="step-error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </fieldset>
  )
}
