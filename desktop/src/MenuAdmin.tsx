import { useCallback, useEffect, useState, type FormEvent } from 'react'
import {
  createMenuItem,
  deleteMenuItem,
  fetchMenuItems,
  updateMenuItem,
  type MenuItem,
  type MenuItemInput,
} from './api'

const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

const EMPTY_DRAFT: MenuItemInput = {
  name: '',
  description: '',
  price: 0,
  category: '',
  published: true,
}

/**
 * Menu maintenance, against the TACHYON Field product master.
 *
 * Field keeps two product stores: the ERP master this screen writes, and the
 * storefront catalogue a guest orders from. They have separate id spaces, so an
 * item saved here does not automatically become orderable — the API says so per
 * row and the list shows it as 「注文導線に未反映」 rather than pretending.
 */
export default function MenuAdmin() {
  const [items, setItems] = useState<MenuItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [draft, setDraft] = useState<MenuItemInput>(EMPTY_DRAFT)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      setItems(await fetchMenuItems(signal))
      setError(null)
    } catch (caught) {
      if (signal?.aborted) return
      setError(caught instanceof Error ? caught.message : 'メニューを取得できませんでした')
    } finally {
      if (!signal?.aborted) setLoaded(true)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!draft.name.trim()) {
      setError('メニュー名を入力してください。')
      return
    }
    setSaving(true)
    setError(null)
    const input: MenuItemInput = {
      ...draft,
      name: draft.name.trim(),
      description: draft.description?.trim() || null,
      category: draft.category?.trim() || null,
    }
    try {
      const saved = editingId
        ? await updateMenuItem(editingId, input)
        : await createMenuItem(input)
      setItems((current) =>
        editingId
          ? current.map((item) => (item.id === saved.id ? saved : item))
          : [...current, saved],
      )
      setDraft(EMPTY_DRAFT)
      setEditingId(null)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'メニューを保存できませんでした')
    } finally {
      setSaving(false)
    }
  }

  const edit = (item: MenuItem) => {
    setEditingId(item.id)
    setDraft({
      name: item.name,
      description: item.description ?? '',
      price: item.price,
      category: item.category ?? '',
      published: item.published,
    })
    setError(null)
  }

  const togglePublished = async (item: MenuItem) => {
    setError(null)
    try {
      const saved = await updateMenuItem(item.id, {
        name: item.name,
        description: item.description,
        price: item.price,
        category: item.category,
        published: !item.published,
      })
      setItems((current) => current.map((entry) => (entry.id === saved.id ? saved : entry)))
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : '公開状態を変更できませんでした')
    }
  }

  const remove = async (item: MenuItem) => {
    setError(null)
    try {
      await deleteMenuItem(item.id)
      setItems((current) => current.filter((entry) => entry.id !== item.id))
      if (editingId === item.id) {
        setEditingId(null)
        setDraft(EMPTY_DRAFT)
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'メニューを削除できませんでした')
    }
  }

  return (
    <div className="menu-admin">
      <section className="page-intro">
        <div>
          <p className="section-code">Menu master</p>
          <h1>メニュー管理</h1>
        </div>
        <p>メニューは TACHYON Field の商品マスタに保存され、他のアプリからも同じ内容が見えます。</p>
      </section>

      <form className="menu-form" onSubmit={save} noValidate>
        <h2>{editingId ? 'メニューを編集' : 'メニューを追加'}</h2>
        <div className="field-grid">
          <label className="field">
            <span>
              メニュー名 <b>必須</b>
            </span>
            <input
              value={draft.name}
              onChange={(event) => setDraft({ ...draft, name: event.target.value })}
              placeholder="カフェラテ"
            />
          </label>
          <label className="field field-compact">
            <span>
              価格 <b>必須</b>
            </span>
            <span className="input-suffix">
              <input
                type="number"
                min="0"
                inputMode="numeric"
                value={draft.price}
                onChange={(event) => setDraft({ ...draft, price: Number(event.target.value) })}
              />
              円
            </span>
          </label>
          <label className="field">
            <span>
              カテゴリ <em>任意</em>
            </span>
            <input
              value={draft.category ?? ''}
              onChange={(event) => setDraft({ ...draft, category: event.target.value })}
              placeholder="ドリンク"
            />
          </label>
          <label className="field field-wide">
            <span>
              説明 <em>任意</em>
            </span>
            <input
              value={draft.description ?? ''}
              onChange={(event) => setDraft({ ...draft, description: event.target.value })}
              placeholder="浅煎り豆のラテ"
            />
          </label>
          <label className="field field-inline">
            <input
              type="checkbox"
              checked={draft.published}
              onChange={(event) => setDraft({ ...draft, published: event.target.checked })}
            />
            <span>メニューに公開する</span>
          </label>
        </div>

        {error && (
          <p className="step-error" role="alert">
            {error}
          </p>
        )}

        <footer className="step-actions">
          {editingId ? (
            <button
              type="button"
              className="back-button"
              onClick={() => {
                setEditingId(null)
                setDraft(EMPTY_DRAFT)
              }}
            >
              編集をやめる
            </button>
          ) : (
            <span />
          )}
          <button type="submit" className="primary-button" disabled={saving}>
            {saving ? '保存中…' : editingId ? '変更を保存する' : 'メニューに追加する'}
          </button>
        </footer>
      </form>

      {loaded && items.length === 0 && <p className="menu-empty">登録されたメニューがありません。</p>}

      <ul className="menu-admin-list">
        {items.map((item) => (
          <li key={item.id} className={item.published ? '' : 'is-unpublished'}>
            <div className="menu-admin-body">
              <strong>{item.name}</strong>
              {item.category && <small>{item.category}</small>}
              <em>{formatYen(item.price)}</em>
              <p className="menu-admin-flags">
                <span className={item.published ? 'flag-on' : 'flag-off'}>
                  {item.published ? '公開中' : '非公開'}
                </span>
                {!item.orderable && (
                  <span
                    className="flag-warn"
                    title="TACHYON Field の販売カタログにこの商品が見つかりません。注文画面には表示されません。"
                  >
                    注文導線に未反映
                  </span>
                )}
              </p>
            </div>
            <div className="menu-admin-actions">
              <button type="button" onClick={() => edit(item)}>
                編集
              </button>
              <button type="button" onClick={() => void togglePublished(item)}>
                {item.published ? '非公開にする' : '公開する'}
              </button>
              <button type="button" className="danger" onClick={() => void remove(item)}>
                削除
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}
