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
      setNotice('写真を保存しました。')
    } catch (caught) {
      if (mounted.current) setError(caught instanceof Error ? caught.message : '写真を保存できませんでした。')
    } finally {
      if (mounted.current) setBusy(false)
      onBusyChange(false)
    }
  }

  const clearSelection = () => {
    setFile(null)
    setError(null)
    setNotice(null)
    if (inputRef.current) inputRef.current.value = ''
  }

  const image = preview ?? item?.imageUrls?.[0]
  return (
    <fieldset className="menu-product-photo" disabled={busy || disabled} aria-busy={busy}>
      <legend>商品写真 <small>任意</small></legend>
      <div className="menu-photo-layout">
        <button
          type="button"
          className={`menu-photo-picker${image ? ' has-photo' : ''}`}
          disabled={!item}
          onClick={() => inputRef.current?.click()}
          aria-label={image ? '写真を選び直す' : '写真を選ぶ'}
        >
          {image ? (
            <img src={image} alt={preview ? '選択した商品写真のプレビュー' : `${item?.name}の商品写真`} />
          ) : (
            <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <rect x="3" y="5" width="18" height="15" rx="2" />
              <circle cx="8" cy="10" r="1.5" />
              <path d="m3 17 5-4 4 3 4-6 5 7M12 2v6M9 5h6" />
            </svg>
          )}
          <span>{image ? '写真を選び直す' : '写真を選ぶ'}</span>
        </button>
        <div className="menu-photo-controls">
          {!item ? (
            <p>メニューを登録してから写真を追加できます。</p>
          ) : (
            <>
              <div className="menu-product-photo-status">
                <strong>{file ? '選択した写真' : image ? '登録済みの写真' : '商品の写真を追加'}</strong>
                {file && <span className="menu-photo-unsaved">未保存</span>}
              </div>
              {file ? (
                <p className="menu-photo-filename" title={file.name}>{file.name}</p>
              ) : (
                <p>料理やドリンクの写真を注文画面に表示します。</p>
              )}
              <p className="menu-photo-format">JPEG・PNG・WebP・GIF ／ 10MBまで</p>
              <input
                ref={inputRef}
                type="file"
                aria-label="商品写真を選ぶ"
                accept="image/jpeg,image/png,image/webp,image/gif"
                hidden
                onChange={event => {
                  setFile(event.target.files?.[0] ?? null)
                  setError(null)
                  setNotice(null)
                }}
              />
              {file && (
                <div className="menu-photo-actions">
                  <button type="button" className="primary-button" onClick={() => void upload()}>
                    {busy ? '保存しています…' : '写真を保存する'}
                  </button>
                  <button type="button" className="menu-photo-cancel" onClick={clearSelection}>選択を取り消す</button>
                </div>
              )}
              {file && <p className="menu-photo-format">写真の変更は「写真を保存する」で確定します。</p>}
            </>
          )}
          {error && <p className="menu-photo-error" role="alert">{error}</p>}
          {notice && <p className="menu-photo-success" role="status">{notice}</p>}
        </div>
      </div>
    </fieldset>
  )
}
