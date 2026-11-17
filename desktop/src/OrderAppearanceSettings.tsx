import { ORDER_DESIGN_PRESETS, selectedOrderDesign, useOrderAppearance, type OrderAppearance } from './orderAppearance'
import './orderAppearance.css'
import '../../shared/order-design-picker.css'

/** Staff-only display controls. Guest order screens only read these settings. */
export default function OrderAppearanceSettings() {
  const [appearance, setAppearance, status] = useOrderAppearance(true)
  return (
    <details className="order-appearance">
      <summary>モバイルオーダーの表示設定</summary>
      <fieldset disabled={status.loading || status.saving}>
      <div className="order-design-picker" role="radiogroup" aria-label="メニューのデザイン">
        {ORDER_DESIGN_PRESETS.map(preset => (
          <label key={preset.id} data-preset={preset.id} className={selectedOrderDesign(appearance) === preset.id ? 'is-selected' : undefined}>
            <input type="radio" name="order-design" checked={selectedOrderDesign(appearance) === preset.id}
              onChange={() => setAppearance({ layout: preset.layout, palette: preset.palette })} />
            <strong>{preset.name}</strong><span>{preset.description}</span>
          </label>
        ))}
      </div>
      {!selectedOrderDesign(appearance) && <p className="order-custom-design-note">現在は個別に調整した表示です。</p>}
      <div className="order-appearance-fields">
        <label>並び方
          <select aria-label="メニューの並び方" value={appearance.layout} onChange={event => setAppearance({ ...appearance, layout: event.target.value as OrderAppearance['layout'] })}>
            <option value="cards">カード</option><option value="list">リスト</option><option value="categories">左側カテゴリ</option><option value="large">大きな文字</option>
          </select>
        </label>
        <label>配色
          <select aria-label="メニューの配色" value={appearance.palette} onChange={event => setAppearance({ ...appearance, palette: event.target.value as OrderAppearance['palette'] })}>
            <option value="standard">標準</option><option value="warm">ウォーム</option><option value="forest">フォレスト</option><option value="blue">ブルー</option>
          </select>
        </label>
        <p>保存すると、すべての公開注文画面に同じデザインが反映されます。</p>
      </div>
      </fieldset>
      {status.error && <p role="alert">{status.error}</p>}
      {status.saved && <p role="status">表示設定を保存しました。</p>}
      <button type="button" disabled={status.loading || status.saving} onClick={() => void status.save()}>{status.saving ? '保存中…' : '表示設定を保存'}</button>
    </details>
  )
}
