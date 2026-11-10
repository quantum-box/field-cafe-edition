import { useMemo, useState } from 'react'
import { productQuantity, type Cart } from '@field-cafe/ordering'
import { formatYen, type Menu, type MenuItem } from './api-contract'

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
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<string | null>(null)
  const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ja').trim()
  const filtered = useMemo(() => {
    const terms = normalize(query).split(/\s+/).filter(Boolean)
    return groups.filter(group => category === null || group.id === category).map(group => ({
      ...group, items: group.items.filter(item => terms.every(term => normalize(`${item.name} ${item.description ?? ''}`).includes(term))),
    })).filter(group => group.items.length > 0)
  }, [groups, query, category])
  const resultCount = filtered.reduce((sum, group) => sum + group.items.length, 0)
  return (
    <section aria-labelledby="menu-title">
      <div className="step-heading">
        <div>
          <h1 id="menu-title">メニューを選ぶ</h1>
        </div>
        <p className="step-hint">お好きな一品を、ゆっくりどうぞ</p>
      </div>
      {groups.length > 0 && <div className="menu-tools">
        <label className="menu-search"><span className="sr-only">商品を検索</span><input type="search" placeholder="商品名やキーワードで検索" value={query} onChange={event => setQuery(event.currentTarget.value)} />{query && <button type="button" onClick={() => setQuery('')} aria-label="検索をクリア">×</button>}</label>
        {groups.length > 1 && <nav className="menu-categories" aria-label="メニューのカテゴリ">
          <button type="button" aria-pressed={category === null} onClick={() => setCategory(null)}>すべて</button>
          {groups.map(group => <button type="button" key={group.id} aria-pressed={category === group.id} onClick={() => setCategory(group.id)}>{group.name}</button>)}
        </nav>}
        <p className="menu-result-count" role="status">{resultCount}品{query && `・「${query}」の検索結果`}</p>
      </div>}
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
                      {item.imageUrls?.[0] && <img className="menu-product-image" src={item.imageUrls[0]} alt={item.name} loading="lazy" />}
                      <div className="menu-item-copy">
                        <h3>{item.name}</h3>
                        {item.description && <p>{item.description}</p>}
                        <strong>{formatYen(item.price)}</strong>
                        {item.orderable === false && <p role="status">売切れ</p>}
                      </div>
                      <div className="quantity-control" aria-label={`${item.name}の数量`}>
                        <button
                          type="button"
                          aria-label={configured ? `${item.name}のカートを編集` : `${item.name}を1つ減らす`}
                          disabled={disabled || quantity === 0}
                          onClick={() => configured ? onEditCart() : onRemove(item)}
                        >
                          {configured ? '編集' : '−'}
                        </button>
                        <output aria-live="polite">{quantity}</output>
                        <button
                          type="button"
                          aria-label={`${item.name}を1つ追加`}
                          disabled={disabled || item.orderable === false || quantity >= 99 || loadingChoices === item.id}
                          onClick={event => onAdd(item, event.currentTarget)}
                        >
                          {loadingChoices === item.id ? '…' : '＋'}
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
    </section>
  )
}

