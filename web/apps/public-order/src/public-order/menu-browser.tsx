import { useEffect, useMemo, useState } from 'react'
import { productQuantity, type Cart } from '@field-cafe/ordering'
import { formatYen, type Menu, type MenuItem } from './api-contract'
import {
  DEFAULT_ORDER_APPEARANCE, ORDER_DESIGN_PRESETS, readOrderAppearance,
  saveOrderAppearance, selectedOrderDesign, type OrderAppearance,
} from '../../../../../shared/order-design'
import '../../../../../shared/order-design-picker.css'

interface MenuStepProps {
  groups: Array<{ id: string; name: string; items: Menu['items'] }>
  cart: Cart
  error: string | null
  loadingChoices: string | null
  disabled: boolean
  onEditCart: () => void
  onAdd: (item: MenuItem, trigger: HTMLButtonElement) => void
  onRemove: (item: MenuItem) => void
}

export function MenuStep({ groups, cart, error, loadingChoices, disabled, onAdd, onRemove, onEditCart }: MenuStepProps) {
  const [appearance, setAppearance] = useState(DEFAULT_ORDER_APPEARANCE)
  useEffect(() => { setAppearance(readOrderAppearance()) }, [])
  const changeAppearance = (next: OrderAppearance) => {
    setAppearance(next)
    saveOrderAppearance(next)
  }
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<string | null>(null)
  const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ja')
    .replace(/[ァ-ヶ]/g, char => String.fromCharCode(char.charCodeAt(0) - 0x60)).trim()
  const filtered = useMemo(() => {
    const terms = normalize(query).split(/\s+/).filter(Boolean)
    return groups.filter(group => category === null || group.id === category).map(group => ({
      ...group, items: group.items.filter(item => terms.every(term => normalize(`${item.name} ${item.description ?? ''} ${group.name}`).includes(term))),
    })).filter(group => group.items.length > 0)
  }, [groups, query, category])
  const resultCount = filtered.reduce((sum, group) => sum + group.items.length, 0)
  return (
    <section className="menu-browser" aria-labelledby="menu-title" data-layout={appearance.layout} data-palette={appearance.palette} data-design={selectedOrderDesign(appearance) ?? 'custom'}>
      <div className="step-heading">
        <div>
          <h1 id="menu-title">メニューを選ぶ</h1>
        </div>
        <p className="step-hint">商品を追加して、カートをご確認ください。</p>
        <details className="menu-appearance">
          <summary>デザイン</summary>
          <div className="order-design-picker" role="radiogroup" aria-label="メニューのデザイン">
            {ORDER_DESIGN_PRESETS.map(preset => (
              <label key={preset.id} data-preset={preset.id} className={selectedOrderDesign(appearance) === preset.id ? 'is-selected' : undefined}>
                  <input type="radio" name="order-design" checked={selectedOrderDesign(appearance) === preset.id}
                    onChange={() => changeAppearance({ layout: preset.layout, palette: preset.palette })} />
                  <strong>{preset.name}</strong><span>{preset.description}</span>
                </label>
            ))}
          </div>
          <p>この端末に保存されます。</p>
        </details>
      </div>
      <div className="menu-browser-catalog">
      {groups.length > 0 && <div className="menu-tools">
        <label className="menu-search"><span className="sr-only">商品を検索</span><input type="search" placeholder="商品名・キーワードで検索" value={query} onChange={event => setQuery(event.currentTarget.value)} />{query && <button type="button" onClick={() => setQuery('')} aria-label="検索をクリア">×</button>}</label>
        {groups.length > 1 && <nav className="menu-categories" aria-label="メニューのカテゴリ">
          <button type="button" aria-pressed={category === null} onClick={() => setCategory(null)}>すべて</button>
          {groups.map(group => <button type="button" key={group.id} aria-pressed={category === group.id} onClick={() => setCategory(group.id)}>{group.name}</button>)}
        </nav>}

      </div>}
      <div className="menu-browser-products">
        {(query || category) && <p className="menu-result-count" role="status">{resultCount}品{query && `・「${query}」の検索結果`}{(category || query) && <button type="button" onClick={() => { setQuery(''); setCategory(null) }}>条件をクリア</button>}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {groups.length === 0 ? (
        <div className="message-card"><p>現在、注文できるメニューがありません。</p></div>
      ) : filtered.length === 0 ? (
        <div className="empty-cart"><h2>該当する商品がありません</h2><p>別のキーワードやカテゴリで探してみてください。</p><button type="button" className="button button-secondary" onClick={() => { setQuery(''); setCategory(null) }}>すべてのメニューを見る</button></div>
      ) : (
        <div className="menu-groups">
          {filtered.map((group) => (
            <section className="menu-group" key={group.id} aria-labelledby={`menu-group-${group.id}`}>
              <h2 id={`menu-group-${group.id}`}>{group.name}</h2>
              <ul className="menu-list">
                {group.items.map((item) => {
                  const quantity = productQuantity(cart, item.id)
                  const configured = Object.values(cart).some(line => line.productId === item.id && (line.variantId || line.optionIds.length > 0))
                  return (
                    <li className={`menu-card ${quantity > 0 ? 'is-selected' : ''}`} key={item.id}>
                      <MenuPhoto src={item.imageUrls?.[0]} name={item.name} />
                      <div className="menu-item-copy">
                        <h3>{item.name}</h3>
                        {item.description && <p>{item.description}</p>}
                        <strong>{formatYen(item.price)}</strong>
                        {item.orderable === false && <p role="status">売切れ</p>}
                      </div>
                      <div className={`quantity-control${quantity === 0 ? ' is-empty' : ''}`} aria-label={`${item.name}の数量`}>
                        {quantity > 0 && <button
                          type="button"
                          aria-label={configured ? `${item.name}のカートを編集` : `${item.name}を1つ減らす`}
                          disabled={disabled || quantity === 0}
                          onClick={() => configured ? onEditCart() : onRemove(item)}
                        >
                          {configured ? '編集' : '−'}
                        </button>}
                        <output className={quantity === 0 ? 'sr-only' : undefined} aria-live="polite">{quantity}</output>
                        <button
                          type="button"
                          aria-label={`${item.name}を1つ追加`}
                          disabled={disabled || item.orderable === false || quantity >= 99 || loadingChoices === item.id}
                          onClick={event => onAdd(item, event.currentTarget)}
                        >
                          {loadingChoices === item.id ? '…' : quantity === 0 ? '＋ 追加' : '＋'}
                        </button>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
      </div>
      </div>
    </section>
  )
}


function MenuPhoto({ src, name }: { src?: string; name: string }) {
  const [failed, setFailed] = useState<string | null>(null)
  return <div className="menu-product-visual">
    {src && failed !== src ? <img src={src} alt={name} loading="lazy" onError={() => setFailed(src)} /> : (
      <span className="menu-product-placeholder" aria-label={`${name}の写真を表示できません`}>
        <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <circle cx="24" cy="24" r="15" /><circle cx="24" cy="24" r="10" />
          <path d="M4 9v9c0 3 4 3 4 0V9M6 9v30M42 9v30M42 9c-5 6-5 13 0 13" />
        </svg>
        <span>写真なし</span>
      </span>
    )}
  </div>
}
