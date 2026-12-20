import type { OrderItem, ServingPart } from './api'

interface Props {
  item: OrderItem
  parts: ServingPart[]
  readOnly: boolean
  onChange: (partId: string, checked: boolean) => void
}

/** セットの本体と、付いてくる品を同じように 1 つずつ確認する。 */
export default function ServingChecklist({ item, parts, readOnly, onChange }: Props) {
  const done = parts.filter(part => part.served).length
  const title = item.variantName ? `${item.name}（${item.variantName}）` : item.name
  const options = (item.options ?? []).filter(name => !parts.some(part => part.id !== 'main' && part.name === name))
  return (
    <li className="queue-set">
      <div role="group" aria-label={`${title}の提供チェック`} className="serving-checklist">
        {parts.map(part => {
          const main = part.id === 'main'
          return (
            <label key={part.id} className={main ? 'serving-main' : 'serving-side'}>
              <input type="checkbox" checked={part.served} disabled={readOnly}
                aria-label={main ? `${title}を出した` : `${title}の${part.name}を出した`}
                onChange={event => onChange(part.id, event.currentTarget.checked)} />
              <span className="serving-name">{main ? title : part.name}</span>
              {(main || item.quantity > 1) && <span className="serving-quantity">× {item.quantity}</span>}
              {main && <span className="serving-progress" aria-live="polite">{done}/{parts.length} 提供済み</span>}
            </label>
          )
        })}
      </div>
      <div className="serving-details">
        <div>
          {options.length > 0 && <div>{options.join(' / ')}</div>}
          {item.note && <div>備考: {item.note}</div>}
        </div>
        <span>{item.amount.toLocaleString('ja-JP')}円</span>
      </div>
    </li>
  )
}
