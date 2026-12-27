import type { BoardSettings, ServingChecklistSettings } from './boardStages'

type Checklists = NonNullable<BoardSettings['servingChecklists']>

interface Props {
  menu: Map<string, string>
  items: Checklists
  onChange: (items: Checklists) => void
}

export function checklistProblem(items?: Checklists): string | null {
  for (const { includedItems } of Object.values(items ?? {})) {
    const names = includedItems.map(name => name.trim())
    if (names.some(name => !name)) return 'いつも付く品の名前を入力してください。'
    if (new Set(names).size !== names.length) return '同じメニューに同じ名前の品が重複しています。'
  }
  return null
}

/** 1 つのメニューに付く品の入力欄。注文ボードの設定とメニュー編集で共通。 */
export function IncludedItemsFields({ product, setting, onChange }: {
  product: string
  setting: ServingChecklistSettings
  onChange: (setting: ServingChecklistSettings) => void
}) {
  const { includedItems: names, checkOptions } = setting
  const setNames = (includedItems: string[]) => onChange({ includedItems, checkOptions })
  return <>
    {names.map((name, index) => (
      <div key={index} className="board-included-row">
        <input aria-label={`${product}に付く品 ${index + 1}`} maxLength={40}
          value={name} placeholder={index === 0 ? '例　前菜' : '例　パン'} autoFocus={!name}
          onChange={event => setNames(names.map((part, at) => at === index ? event.currentTarget.value : part))} />
        <button type="button" aria-label={`${product}に付く品 ${index + 1} を消す`}
          onClick={() => setNames(names.filter((_, at) => at !== index))}>消す</button>
      </div>
    ))}
    <button type="button" aria-label={`${product}に品を足す`} disabled={names.length >= 20}
      onClick={() => setNames([...names, ''])}>品を足す</button>
    <label className="board-option-check">
      <input type="checkbox" checked={checkOptions} onChange={event =>
        onChange({ includedItems: names.filter(name => name.trim()), checkOptions: event.currentTarget.checked })} />
      選んだオプションも一つずつチェック
    </label>
  </>
}

/** メニューの ID は、注文の明細に載る販売商品のものを使う。 */
export default function IncludedItemsEditor({ menu, items, onChange }: Props) {
  const choices = [...menu].filter(([id]) => !Object.hasOwn(items, id))
  const update = (id: string, setting: ServingChecklistSettings) => {
    const next = { ...items }
    if (setting.includedItems.length || setting.checkOptions) next[id] = setting
    else delete next[id]
    onChange(next)
  }

  return (
    <section className="board-group-section board-included" aria-labelledby="board-included-title">
      <h2 id="board-included-title">提供チェック</h2>
      <p>メニューを選び、いつも付く品を登録します。例えばボロネーゼに「前菜」「パン」を登録すると、注文ボードで本体と合わせて3品をチェックできます。</p>
      <p>ここで追加した品は、注文金額や在庫には影響しません。</p>
      {Object.entries(items).map(([id, setting]) => {
        const product = menu.get(id) ?? 'メニューにない商品'
        return (
          <fieldset key={id} className="board-included-product">
            <legend>{product}</legend>
            <IncludedItemsFields product={product} setting={setting} onChange={next => update(id, next)} />
          </fieldset>
        )
      })}
      <label>
        提供チェックを追加するメニュー
        <select aria-label="メニューを選ぶ" value="" disabled={!choices.length || Object.keys(items).length >= 500}
          onChange={event => update(event.currentTarget.value, { includedItems: [''], checkOptions: false })}>
          <option value="" disabled>{choices.length ? 'メニューを選ぶ' : '追加できるメニューがありません'}</option>
          {choices.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label>
    </section>
  )
}
