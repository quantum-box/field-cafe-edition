import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import MenuPhotoImport from './MenuPhotoImport'
import ProductAvailabilityControl from './ProductAvailabilityControl'
import { viewPath } from './routing'
import {
  createMenuItem,
  deleteMenuItem,
  fetchMenuItemSelections,
  fetchMenuItems,
  updateMenuItem,
  type MenuItem,
  type MenuItemInput,
  type OptionGroupInput,
  type EditableOptionGroup,
} from './api'

const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

interface Draft {
  name: string
  description: string
  price: number
  category: string
  published: boolean
  optionGroups: OptionGroupInput[]
  /**
   * Whether the choices were edited. Field replaces the whole set on every
   * save that mentions them, so a save that never opened the editor must not
   * mention them — that is how a price change leaves the toppings alone.
   */
  optionGroupsTouched: boolean
}

const EMPTY_DRAFT: Draft = {
  name: '',
  description: '',
  price: 0,
  category: '',
  published: true,
  optionGroups: [],
  optionGroupsTouched: false,
}

const NEW_GROUP: OptionGroupInput = {
  name: '',
  selectionType: 'single',
  required: false,
  options: [{ name: '', priceDelta: 0 }],
}

/** Keep ERP IDs and fields that the editor does not change. */
function draftGroups(groups: EditableOptionGroup[]): OptionGroupInput[] {
  return groups.map((group) => ({
    ...group,
    required: group.minSelect > 0,
    options: group.options.map((option) => ({ ...option })),
  }))
}

/**
 * Menu maintenance, against the TACHYON Field product master.
 *
 * Field keeps two product stores: the ERP master this screen writes, and the
 * storefront catalogue a guest orders from. Saving a row as published makes
 * Field project it into the storefront and hand back the storefront id; a row
 * saved before that projection existed shows as 「注文導線に未反映」 until it
 * is saved once more.
 */
export default function MenuAdmin() {
  const [items, setItems] = useState<MenuItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [loadingChoices, setLoadingChoices] = useState(false)
  const [choicesFailed, setChoicesFailed] = useState(false)
  const editingRequest = useRef(0)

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
    const groups = draft.optionGroups.map((group) => ({
      ...group,
      name: group.name.trim(),
      options: group.options
        .map((option) => ({ ...option, name: option.name.trim(), priceDelta: Math.trunc(option.priceDelta) || 0 })),
    }))
    const nameless = groups.find((group) => group.name === '')
    if (nameless) {
      setError('選択肢のグループ名を入力してください。')
      return
    }
    const empty = groups.find((group) => group.options.length === 0 || group.options.some((option) => !option.name))
    if (empty) {
      setError(`「${empty.name}」に選択肢を1つ以上入力してください。`)
      return
    }
    setSaving(true)
    setError(null)
    const input: MenuItemInput = {
      name: draft.name.trim(),
      description: draft.description.trim() || null,
      price: draft.price,
      category: draft.category.trim() || null,
      published: draft.published,
      ...(draft.optionGroupsTouched ? { optionGroups: groups } : {}),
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

  const edit = async (item: MenuItem) => {
    const requestId = ++editingRequest.current
    setChoicesFailed(false)
    setEditingId(item.id)
    setDraft({
      name: item.name,
      description: item.description ?? '',
      price: item.price,
      category: item.category ?? '',
      published: item.published,
      optionGroups: [],
      optionGroupsTouched: false,
    })
    setError(null)
    setLoadingChoices(true)
    try {
      const selections = await fetchMenuItemSelections(item.id)
      if (requestId === editingRequest.current) {
        setDraft((current) => ({ ...current, optionGroups: draftGroups(selections) }))
      }
    } catch (caught) {
      if (requestId === editingRequest.current) {
        setChoicesFailed(true)
        setError(caught instanceof Error ? caught.message : '選択肢を取得できませんでした')
      }
    } finally {
      if (requestId === editingRequest.current) setLoadingChoices(false)
    }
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
        editingRequest.current++
        setLoadingChoices(false)
        setChoicesFailed(false)
        setEditingId(null)
        setDraft(EMPTY_DRAFT)
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'メニューを削除できませんでした')
    }
  }

  const updateGroups = (change: (groups: OptionGroupInput[]) => OptionGroupInput[]) => {
    setDraft((current) => ({
      ...current,
      optionGroups: change(current.optionGroups),
      optionGroupsTouched: true,
    }))
    setError(null)
  }

  const updateGroup = (index: number, patch: Partial<OptionGroupInput>) =>
    updateGroups((groups) => groups.map((group, at) => (at === index ? { ...group, ...patch } : group)))

  const updateOption = (groupIndex: number, optionIndex: number, patch: { name?: string; priceDelta?: number }) =>
    updateGroups((groups) =>
      groups.map((group, at) =>
        at === groupIndex
          ? {
              ...group,
              options: group.options.map((option, optionAt) =>
                optionAt === optionIndex ? { ...option, ...patch } : option,
              ),
            }
          : group,
      ),
    )

  return (
    <div className="menu-admin">
      <section className="page-intro">
        <div>
          <p className="section-code">Menu master</p>
          <h1>メニュー管理</h1>
        </div>
        <p>メニューは TACHYON Field の商品マスタに保存され、他のアプリからも同じ内容が見えます。在庫を管理する商品は、Field で在庫を登録してから注文してください。</p>
      </section>

      <p>店舗全体の注文受付は、<a href={viewPath('table-qrs')}>卓上 QR 管理で店舗を選んで停止・再開</a>できます。</p>
      <MenuPhotoImport onRegistered={() => void load()} />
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
              value={draft.category}
              onChange={(event) => setDraft({ ...draft, category: event.target.value })}
              placeholder="ドリンク"
            />
          </label>
          <label className="field field-wide">
            <span>
              説明 <em>任意</em>
            </span>
            <input
              value={draft.description}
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

        <fieldset className="option-editor" disabled={loadingChoices || choicesFailed}>
          <legend>
            選択肢 <em>任意</em>
          </legend>
          <p className="option-editor-hint">
            サイズやトッピングなど、注文時にお客さまが選ぶものです。金額は基本価格に足し引きする差額を入れます。
            {loadingChoices && ' 登録済みの選択肢を読み込んでいます…'}
          </p>
          {draft.optionGroups.map((group, groupIndex) => (
            <div className="option-group" key={groupIndex}>
              <div className="option-group-head">
                <label className="field">
                  <span>グループ名</span>
                  <input
                    value={group.name}
                    placeholder="ミルク"
                    onChange={(event) => updateGroup(groupIndex, { name: event.target.value })}
                  />
                </label>
                <label className="field field-compact">
                  <span>選び方</span>
                  <select
                    value={group.selectionType}
                    onChange={(event) =>
                      updateGroup(groupIndex, {
                        selectionType: event.target.value === 'multiple' ? 'multiple' : 'single',
                        maxSelect: event.target.value === 'multiple' ? undefined : 1,
                        minSelect: group.required ? 1 : 0,
                      })
                    }
                  >
                    <option value="single">1つだけ</option>
                    <option value="multiple">いくつでも</option>
                  </select>
                </label>
                <label className="field field-inline">
                  <input
                    type="checkbox"
                    checked={group.required}
                    onChange={(event) => updateGroup(groupIndex, { required: event.target.checked, minSelect: event.target.checked ? 1 : 0 })}
                  />
                  <span>必須</span>
                </label>
                <button
                  type="button"
                  className="danger option-remove"
                  aria-label={`${group.name || 'このグループ'}を削除`}
                  onClick={() => updateGroups((groups) => groups.filter((_, at) => at !== groupIndex))}
                >
                  グループを削除
                </button>
              </div>
              <ul className="option-rows">
                {group.options.map((option, optionIndex) => (
                  <li key={optionIndex}>
                    <input
                      aria-label={`${group.name || 'グループ'}の選択肢${optionIndex + 1}の名前`}
                      value={option.name}
                      placeholder="オーツミルク"
                      onChange={(event) => updateOption(groupIndex, optionIndex, { name: event.target.value })}
                    />
                    <span className="input-suffix">
                      <input
                        type="number"
                        inputMode="numeric"
                        aria-label={`${group.name || 'グループ'}の選択肢${optionIndex + 1}の差額`}
                        value={option.priceDelta}
                        onChange={(event) =>
                          updateOption(groupIndex, optionIndex, { priceDelta: Number(event.target.value) })
                        }
                      />
                      円
                    </span>
                    <button
                      type="button"
                      className="back-button"
                      aria-label={`${option.name || '選択肢'}を外す`}
                      disabled={group.options.length === 1}
                      onClick={() =>
                        updateGroup(groupIndex, {
                          options: group.options.filter((_, at) => at !== optionIndex),
                        })
                      }
                    >
                      外す
                    </button>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="back-button"
                onClick={() =>
                  updateGroup(groupIndex, { options: [...group.options, { name: '', priceDelta: 0 }] })
                }
              >
                選択肢を追加
              </button>
            </div>
          ))}
          <button
            type="button"
            className="retry-api option-add-group"
            onClick={() => updateGroups((groups) => [...groups, { ...NEW_GROUP, options: [...NEW_GROUP.options] }])}
          >
            選択肢のグループを追加
          </button>
        </fieldset>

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
                editingRequest.current++
                setLoadingChoices(false)
                setChoicesFailed(false)
                setEditingId(null)
                setDraft(EMPTY_DRAFT)
              }}
            >
              編集をやめる
            </button>
          ) : (
            <span />
          )}
          <button type="submit" className="primary-button" disabled={saving || loadingChoices}>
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
                {item.published && !item.orderable && (
                  <span
                    className="flag-warn"
                    title="TACHYON Field がまだ注文画面へ反映していません。編集して保存し直すと反映されます。"
                  >
                    注文導線に未反映
                  </span>
                )}
              </p>
            </div>
            <div className="menu-admin-actions">
              {item.published && item.storefrontProductId && <ProductAvailabilityControl productId={item.storefrontProductId} productName={item.name} />}
              <button type="button" onClick={() => void edit(item)}>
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
