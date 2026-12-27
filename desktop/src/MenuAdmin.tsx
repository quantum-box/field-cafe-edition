import { ChoiceSelect } from './ChoiceSelect'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { ServingChecklistSettings } from './boardStages'
import { checklistProblem, IncludedItemsFields } from './IncludedItemsEditor'
import MenuPhotoImport from './MenuPhotoImport'
import OrderAppearanceSettings from './OrderAppearanceSettings'
import MenuProductPhoto from './MenuProductPhoto'
import ProductAvailabilityControl from './ProductAvailabilityControl'
import { navigatePath, usePathname, viewPath } from './routing'
import { matchesSearch } from './searchText'
import { draftVariants, variantsInput, variantsNeedSaving, type DraftVariant } from './menuVariants'
import { saleEndDate, saleEndsAtFromDate, salePeriodHint, saleStartDate, saleStartsAtFromDate } from './salePeriod'
import {
  createMenuItem,
  deleteMenuItem,
  fetchMenuItemSelections,
  fetchMenuItemVariants,
  fetchMenuItems,
  fetchOrderBoard,
  saveServingChecklist,
  updateMenuItem,
  type MenuItem,
  type MenuItemInput,
  type OptionGroupInput,
  type EditableOptionGroup,
} from './api'

const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

const UNCATEGORIZED = 'カテゴリなし'
const categoryOf = (item: MenuItem) => item.category?.trim() || UNCATEGORIZED

interface Draft {
  name: string
  description: string
  /** Kept as typed so the field can be cleared; parsed on save. */
  price: string
  category: string
  published: boolean
  optionGroups: OptionGroupInput[]
  /**
   * Whether the choices were edited. Field replaces the whole set on every
   * save that mentions them, so a save that never opened the editor must not
   * mention them — that is how a price change leaves the toppings alone.
   */
  optionGroupsTouched: boolean
  /** 種類（ブルーベリー・キウイなど）。 */
  variants: DraftVariant[]
  /** 販売開始日 (YYYY-MM-DD, 日本時間)。空は制限なし。 */
  saleStartDate: string
  /** 販売終了日 (この日まで販売)。空は制限なし。 */
  saleEndDate: string
}

const EMPTY_DRAFT: Draft = {
  name: '',
  description: '',
  price: '',
  category: '',
  published: true,
  optionGroups: [],
  optionGroupsTouched: false,
  variants: [],
  saleStartDate: '',
  saleEndDate: '',
}

const NEW_GROUP: OptionGroupInput = {
  name: '',
  selectionType: 'single',
  required: false,
  options: [{ name: '', priceDelta: 0 }],
}

const EMPTY_SERVING: ServingChecklistSettings = { includedItems: [], checkOptions: false }

/** 注文の明細に載る商品の ID。一度も公開も販売もしていないメニューにはまだ無い。 */
const servingProductId = (item?: MenuItem | null) =>
  item ? item.storefrontProductId || (item.id.startsWith('prod_') ? null : item.id) : null

const TEMPERATURE_GROUP_NAME = '温度'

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
  const pathname = usePathname()
  const menuPath = viewPath('menu')
  const isNew = pathname.replace(/\/+$/, '') === `${menuPath}/new`
  const editMatch = /^(.+)\/([^/]+)\/edit\/?$/.exec(pathname)
  const routeItemId = editMatch?.[1] === menuPath ? editMatch[2] : null
  const isEditor = isNew || routeItemId !== null
  const [items, setItems] = useState<MenuItem[]>([])
  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [uploadingPhoto, setUploadingPhoto] = useState(false)
  const [loadingChoices, setLoadingChoices] = useState(false)
  const [choicesFailed, setChoicesFailed] = useState(false)
  // 読み込んだ種類。保存のとき、外した行を ARCHIVED で送るのと、変えたかどうかを見るのに使う。
  // 読み込みに失敗したら null のまま、種類は送らない（Field の種類はそのまま残る）。
  const [savedVariants, setSavedVariants] = useState<DraftVariant[] | null>(null)
  const [savedPrice, setSavedPrice] = useState<number | null>(null)
  // 読み込めていないときと、提供チェックの無い古い Field では null。欄を出さず、保存でも送らない。
  const [savedServing, setSavedServing] = useState<ServingChecklistSettings | null>(null)
  const [serving, setServing] = useState(EMPTY_SERVING)
  const [servingFailed, setServingFailed] = useState(false)
  // メニューは保存できて、提供チェックだけ残っている。もう一度送ると新しいメニューが二重になる。
  const [savedItem, setSavedItem] = useState<MenuItem | null>(null)
  const editingRequest = useRef(0)
  const [query, setQuery] = useState('')
  const [activeCategory, setActiveCategory] = useState<string | null>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const showForm = isNew || editingId !== null

  const closeForm = () => {
    editingRequest.current++
    setLoadingChoices(false)
    setChoicesFailed(false)
    setEditingId(null)
    setDraft(EMPTY_DRAFT)
    navigatePath(menuPath)
    setError(null)
  }

  useEffect(() => {
    if (showForm) formRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }, [showForm, editingId])

  const categories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const entry of items) {
      const key = categoryOf(entry)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return [...counts.entries()]
  }, [items])

  const groups = useMemo(() => {
    const grouped = new Map<string, MenuItem[]>()
    for (const entry of items) {
      const key = categoryOf(entry)
      if (!matchesSearch(query, entry.name, entry.description)) continue
      grouped.set(key, [...(grouped.get(key) ?? []), entry])
    }
    return [...grouped.entries()]
  }, [items, query])

  // スクロール位置に合わせて、いま見ているカテゴリのチップを光らせる。
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return
    const sections = [...document.querySelectorAll<HTMLElement>('[data-menu-category]')]
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((entry) => entry.isIntersecting)
        if (visible.length > 0) setActiveCategory(visible[0].target.getAttribute('data-menu-category'))
      },
      { rootMargin: '-80px 0px -70% 0px' },
    )
    sections.forEach((section) => observer.observe(section))
    return () => observer.disconnect()
  }, [groups, isEditor])

  const jumpTo = (name: string) => {
    setActiveCategory(name)
    document
      .querySelector<HTMLElement>(`[data-menu-category="${CSS.escape(name)}"]`)
      // 60件を超える一覧を滑らかに流すと数秒かかる。すぐ飛ぶ。
      ?.scrollIntoView?.({ behavior: 'auto', block: 'start' })
  }

  const addTo = (name: string) => {
    const category = name === UNCATEGORIZED ? '' : name
    navigatePath(`${menuPath}/new?category=${encodeURIComponent(category)}`)
  }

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
    if (uploadingPhoto) return
    if (!draft.name.trim()) {
      setError('メニュー名を入力してください。')
      return
    }
    const price = Number(draft.price)
    if (draft.price.trim() === '' || !Number.isInteger(price) || price < 0) {
      setError('価格を0以上の整数で入力してください。')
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
    let variants: MenuItemInput['variants']
    const loadedVariants = editingId ? savedVariants : []
    if (loadedVariants && variantsNeedSaving(draft.variants, loadedVariants, editingId ? savedPrice : null, price)) {
      try {
        variants = variantsInput(draft.variants, loadedVariants)
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : '種類を確かめてください。')
        return
      }
    }
    if (draft.saleStartDate && draft.saleEndDate && draft.saleEndDate < draft.saleStartDate) {
      setError('販売終了日は販売開始日以降の日付にしてください。')
      return
    }
    const checklist = { ...serving, includedItems: serving.includedItems.map((name) => name.trim()) }
    const savesServing = savedServing !== null && canSetServing && JSON.stringify(checklist) !== JSON.stringify(savedServing)
    const servingProblem = savesServing ? checklistProblem({ menu: checklist }) : null
    if (servingProblem) {
      setError(servingProblem)
      return
    }
    setSaving(true)
    setError(null)
    const input: MenuItemInput = {
      name: draft.name.trim(),
      description: draft.description.trim() || null,
      price,
      category: draft.category.trim() || null,
      published: draft.published,
      ...(draft.optionGroupsTouched ? { optionGroups: groups } : {}),
      ...(variants && variants.length > 0 ? { variants } : {}),
      // 空欄は null で送り、Field 側の期間を外す。
      saleStartsAt: saleStartsAtFromDate(draft.saleStartDate),
      saleEndsAt: saleEndsAtFromDate(draft.saleEndDate),
    }
    try {
      let saved = savedItem
      if (!saved) {
        const item = editingId
          ? await updateMenuItem(editingId, input)
          : await createMenuItem(input)
        saved = item
        setItems((current) =>
          editingId
            ? current.map((entry) => (entry.id === item.id ? item : entry))
            : [...current, item],
        )
      }
      if (savesServing) {
        try {
          const productId = servingProductId(saved)
          if (!productId) throw new Error('メニューを開き直して登録してください。')
          await saveServingChecklist(productId, checklist)
        } catch (caught) {
          setSavedItem(saved)
          throw new Error(`メニューは保存しましたが、いつも付く品を保存できませんでした。${caught instanceof Error ? caught.message : ''}`)
        }
      }
      setDraft(EMPTY_DRAFT)
      setEditingId(null)
      navigatePath(menuPath)
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'メニューを保存できませんでした')
    } finally {
      setSaving(false)
    }
  }

  const loadServing = async (item: MenuItem | null, requestId: number) => {
    setServingFailed(false)
    try {
      const { servingChecklists } = await fetchOrderBoard()
      if (requestId !== editingRequest.current || !servingChecklists) return
      const setting = servingChecklists[servingProductId(item) ?? ''] ?? EMPTY_SERVING
      setSavedServing(setting)
      setServing(setting)
    } catch {
      if (requestId === editingRequest.current) setServingFailed(true)
    }
  }

  const edit = async (item: MenuItem) => {
    const requestId = ++editingRequest.current
    void loadServing(item, requestId)
    setChoicesFailed(false)
    setEditingId(item.id)
    setDraft({
      name: item.name,
      description: item.description ?? '',
      price: String(item.price),
      category: item.category ?? '',
      published: item.published,
      optionGroups: [],
      optionGroupsTouched: false,
      variants: [],
      saleStartDate: saleStartDate(item.saleStartsAt),
      saleEndDate: saleEndDate(item.saleEndsAt),
    })
    setError(null)
    setLoadingChoices(true)
    setSavedVariants(null)
    setSavedPrice(item.price)
    // 種類は選択肢と別に読む。読めなくても選択肢とほかの項目は直せる（種類は送らない）。
    void fetchMenuItemVariants(item.id).then(
      (variants) => {
        if (requestId !== editingRequest.current) return
        const rows = draftVariants(variants, item.price)
        setSavedVariants(rows)
        setDraft((current) => ({ ...current, variants: rows }))
      },
      () => undefined,
    )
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

  useEffect(() => {
    editingRequest.current++
    setEditingId(null)
    setDraft({ ...EMPTY_DRAFT, category: isNew ? new URLSearchParams(window.location.search).get('category') ?? '' : '' })
    setLoadingChoices(false)
    setChoicesFailed(false)
    setSavedServing(null)
    setServing(EMPTY_SERVING)
    setServingFailed(false)
    setSavedItem(null)
    if (isNew && loaded) void loadServing(null, editingRequest.current)
    if (!routeItemId || !loaded) setError(null)
    if (routeItemId && loaded) {
      const item = items.find((entry) => encodeURIComponent(entry.id) === routeItemId)
      if (item) void edit(item)
      else setError((current) => current ?? '指定されたメニューが見つかりません。')
    }
    return () => { editingRequest.current++ }
    // Initialize on navigation and initial load, preserving the draft during item updates.
  }, [pathname, loaded])

  const editingItem = items.find((entry) => entry.id === editingId)
  const canSetServing = draft.published || servingProductId(savedItem ?? editingItem) !== null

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
    if (!window.confirm(`「${item.name}」を削除します。元に戻せません。よろしいですか？`)) return
    setError(null)
    try {
      await deleteMenuItem(item.id)
      setItems((current) => current.filter((entry) => entry.id !== item.id))
      if (editingId === item.id) closeForm()
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'メニューを削除できませんでした')
    }
  }

  const updateVariants = (change: (rows: DraftVariant[]) => DraftVariant[]) =>
    setDraft((current) => ({ ...current, variants: change(current.variants) }))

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
          <h1>{isEditor ? (isNew ? 'メニューを追加' : 'メニューを編集') : 'メニュー管理'}</h1>
        </div>
        <p>商品名・価格・写真・公開状況を管理します。</p>
      </section>

      {!isEditor && <>
      <p className="menu-admin-note">店舗全体の注文受付は、<a href={viewPath('table-qrs')}>卓上 QR 管理で店舗を選んで停止・再開</a>できます。</p>

      <div className="menu-admin-tools"><OrderAppearanceSettings />
      <MenuPhotoImport onRegistered={() => void load()} /></div>

      <div className="menu-toolbar">
        <input
          type="search"
          className="menu-search"
          placeholder="名前で探す"
          aria-label="メニューを検索"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        {!showForm && (
          <button type="button" className="primary-button" onClick={() => navigatePath(`${menuPath}/new`)}>
            ＋ メニューを追加
          </button>
        )}
      </div>
      {groups.length > 1 && (
        <nav className="menu-category-filter" aria-label="カテゴリへ移動">
          {groups.map(([name, groupItems]) => (
            <button
              key={name}
              type="button"
              aria-current={activeCategory === name ? 'true' : undefined}
              onClick={() => jumpTo(name)}
            >
              {name} <small>{groupItems.length}</small>
            </button>
          ))}
        </nav>
      )}

      </>}

      {isEditor && <button type="button" className="back-button" onClick={closeForm}>メニュー一覧に戻る</button>}
      {isEditor && !showForm && error && <p className="step-error" role="alert">{error}</p>}

      {showForm && (
      <form className="menu-form" onSubmit={save} noValidate ref={formRef}>
        <h2>{editingId ? 'メニューを編集' : 'メニューを追加'}</h2>
        {!savedItem && <div className="field-grid">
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
                placeholder="480"
                onChange={(event) => setDraft({ ...draft, price: event.target.value })}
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
              list="menu-category-options"
            />
            <datalist id="menu-category-options">
              {categories
                .filter(([name]) => name !== UNCATEGORIZED)
                .map(([name]) => (
                  <option key={name} value={name} />
                ))}
            </datalist>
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
        </div>}

        {(savedServing || servingFailed) && (
          <fieldset className="option-editor">
            <legend>
              いつも付く品 <em>任意</em>
            </legend>
            <p className="option-editor-hint">
              前菜やパンなど、いつも一緒に出す品です。注文ボードの提供チェックで、本体と一緒に一つずつチェックできます。注文金額や在庫は変わりません。
            </p>
            {servingFailed ? (
              <p role="alert">
                いつも付く品を読み込めませんでした。{' '}
                <button type="button" className="retry-api"
                  onClick={() => void loadServing(editingItem ?? null, editingRequest.current)}>もう一度読み込む</button>
              </p>
            ) : canSetServing ? (
              <div>
                <IncludedItemsFields product={draft.name.trim() || 'メニュー'} setting={serving}
                  onChange={(next) => { setServing(next); setError(null) }} />
              </div>
            ) : <p className="option-editor-hint">「メニューに公開する」をオンにすると登録できます。</p>}
          </fieldset>
        )}

        {!savedItem && <>

        <fieldset className="option-editor sale-period-editor">
          <legend>
            販売期間 <em>任意</em>
          </legend>
          <p className="option-editor-hint">
            期間限定メニューは、開始日から終了日まで注文を受け付けます（日本時間）。期間外は注文画面に「販売期間外」と表示され、注文できません。空欄は制限なしです。
          </p>
          <div className="field-grid">
            <label className="field field-compact">
              <span>販売開始日</span>
              <input
                type="date"
                value={draft.saleStartDate}
                onChange={(event) => setDraft({ ...draft, saleStartDate: event.target.value })}
              />
            </label>
            <label className="field field-compact">
              <span>販売終了日（この日まで）</span>
              <input
                type="date"
                value={draft.saleEndDate}
                min={draft.saleStartDate || undefined}
                onChange={(event) => setDraft({ ...draft, saleEndDate: event.target.value })}
              />
            </label>
          </div>
        </fieldset>

        <MenuProductPhoto
          key={editingId ?? 'new'}
          item={items.find(item => item.id === editingId)}
          disabled={saving}
          onBusyChange={setUploadingPhoto}
          onUploaded={saved => setItems(current => current.map(item => item.id === saved.id ? saved : item))}
        />

        <fieldset className="option-editor" disabled={editingId !== null && savedVariants === null}>
          <legend>
            種類 <em>任意</em>
          </legend>
          <p className="option-editor-hint">
            ブルーベリー・キウイのように、注文で 1 つだけ選ぶものです。価格が空なら、メニューの価格と同じです。
            {editingId !== null && savedVariants === null && ' 登録済みの種類を読み込んでいます…'}
          </p>
          <ul className="option-rows">
            {draft.variants.map((variant, index) => (
              <li key={variant.id ?? `new-${index}`}>
                <input
                  aria-label={`種類${index + 1}の名前`}
                  value={variant.name}
                  placeholder="キウイ"
                  onChange={(event) =>
                    updateVariants((rows) => rows.map((row, at) => (at === index ? { ...row, name: event.target.value } : row)))
                  }
                />
                <span className="input-suffix">
                  <input
                    type="number"
                    inputMode="numeric"
                    aria-label={`種類${index + 1}の価格`}
                    value={variant.price}
                    placeholder="同じ価格"
                    onChange={(event) =>
                      updateVariants((rows) => rows.map((row, at) => (at === index ? { ...row, price: event.target.value } : row)))
                    }
                  />
                  円
                </span>
                <button
                  type="button"
                  className="back-button"
                  aria-label={`${variant.name || '種類'}を外す`}
                  onClick={() => updateVariants((rows) => rows.filter((_, at) => at !== index))}
                >
                  外す
                </button>
              </li>
            ))}
          </ul>
          <button
            type="button"
            className="retry-api option-add-group"
            onClick={() => updateVariants((rows) => [...rows, { name: '', price: '' }])}
          >
            種類を追加
          </button>
        </fieldset>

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
              {group.presetId && (
                <p className="option-editor-hint">
                  選択肢セットから当てたまとまりです。中身はスタッフアプリの「選択肢セット」で直すと、当てているメニューすべてで変わります。
                </p>
              )}
              <fieldset disabled={Boolean(group.presetId)} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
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
                  <ChoiceSelect
                    label="選び方"
                    value={group.selectionType}
                    onChange={(value) => updateGroup(groupIndex, {
                      selectionType: value === 'multiple' ? 'multiple' : 'single',
                      maxSelect: value === 'multiple' ? undefined : 1,
                      minSelect: group.required ? 1 : 0,
                    })}
                    options={[{ value: 'single', label: '1つだけ' }, { value: 'multiple', label: 'いくつでも' }]}
                  />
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
              </fieldset>
            </div>
          ))}
          <button
            type="button"
            className="retry-api option-add-group"
            onClick={() => updateGroups((groups) => [...groups, { ...NEW_GROUP, options: [...NEW_GROUP.options] }])}
          >
            選択肢のグループを追加
          </button>
          <button
            type="button"
            className="retry-api option-add-group"
            disabled={draft.optionGroups.some((group) => group.name.trim() === TEMPERATURE_GROUP_NAME)}
            onClick={() => updateGroups((groups) => [...groups, {
              name: TEMPERATURE_GROUP_NAME,
              selectionType: 'single',
              required: true,
              minSelect: 1,
              maxSelect: 1,
              options: [
                { name: 'HOT', priceDelta: 0 },
                { name: 'ICE', priceDelta: 0 },
              ],
            }])}
          >
            HOT / ICE を追加
          </button>
        </fieldset>
        </>}

        {error && (
          <p className="step-error" role="alert">
            {error}
          </p>
        )}

        <footer className="step-actions">
          <span className="menu-form-secondary">
            <button type="button" className="back-button" onClick={closeForm}>
              {editingId ? '編集をやめる' : '閉じる'}
            </button>
            {editingId && (
              <button
                type="button"
                className="danger"
                onClick={() => {
                  const target = items.find((entry) => entry.id === editingId)
                  if (target) void remove(target)
                }}
              >
                このメニューを削除
              </button>
            )}
          </span>
          <button type="submit" className="primary-button" disabled={saving || uploadingPhoto || loadingChoices}>
            {saving ? '保存中…' : savedItem ? 'いつも付く品を保存する' : editingId ? '変更を保存する' : 'メニューに追加する'}
          </button>
        </footer>
      </form>
      )}

      {!isEditor && <>
      {error && <p className="step-error" role="alert">{error}</p>}
      {loaded && items.length === 0 && <p className="menu-empty">登録されたメニューがありません。</p>}

      {loaded && items.length > 0 && groups.length === 0 && (
        <p className="menu-empty">条件に合うメニューがありません。</p>
      )}

      {groups.map(([groupName, groupItems]) => (
      <section key={groupName} className="menu-admin-group" data-menu-category={groupName}>
      <h2 className="menu-admin-group-title">
        <span>
          {groupName} <small>{groupItems.length}件</small>
        </span>
        <button type="button" className="menu-group-add" onClick={() => addTo(groupName)}>
          ＋ {groupName}に追加
        </button>
      </h2>
      <ul className="menu-admin-list">
        {groupItems.map((item) => {
          const salePeriod = salePeriodHint(item)
          return (
          <li key={item.id} className={[item.published ? '' : 'is-unpublished', item.imageUrls?.[0] ? 'has-photo' : ''].filter(Boolean).join(' ')}>
            {item.imageUrls?.[0] && <img className="menu-product-image" src={item.imageUrls[0]} alt={`${item.name}の商品写真`} loading="lazy" />}
            <div className="menu-admin-body">
              <strong>{item.name}</strong>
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
                {salePeriod && (
                  <span className={salePeriod.outside ? 'flag-warn' : 'flag-on'}>{salePeriod.label}</span>
                )}
              </p>
            </div>
            <div className="menu-admin-actions">
              {item.published && item.storefrontProductId && <ProductAvailabilityControl productId={item.storefrontProductId} productName={item.name} />}
              <label className="menu-publish-switch">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label={`${item.name}を公開`}
                  checked={item.published}
                  onChange={() => void togglePublished(item)}
                />
                公開
              </label>
              <button type="button" onClick={() => navigatePath(`${menuPath}/${encodeURIComponent(item.id)}/edit`)}>
                編集
              </button>
            </div>
          </li>
          )
        })}
      </ul>
      </section>
      ))}
      </>}
    </div>
  )
}
