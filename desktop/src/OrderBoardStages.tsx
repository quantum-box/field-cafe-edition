import { useEffect, useState, type FormEvent } from 'react'
import { fetchMenu, fetchMenuItems, fetchOrderBoard, saveOrderBoard } from './api'
import { BOARD_STATUSES, boardStagesProblem, itemGroupsProblem, newGroupId, newStageId, type BoardSettings, type BoardStage, type BoardStatus, type ItemGroup } from './boardStages'
import IncludedItemsEditor, { checklistProblem } from './IncludedItemsEditor'
import { categoryNamesByProduct, groupByCategory } from './menuGroups'

/**
 * 注文ボードの段階を店ごとに決める。名前と数は自由で、段階ごとに Field の注文の
 * どの状態にあたるかを選ぶ（会計・売上は状態を見るので、これまでどおり動く）。
 *
 * 注文の品目の「まとめ」（例: ドリンク・フード）もここで決める。まとめにメニューの
 * カテゴリを割り当てると、注文ボードのカードで品目がまとめごとの見出しに分かれる。
 */
export default function OrderBoardStages() {
  const [stages, setStages] = useState<BoardStage[]>([])
  const [groups, setGroups] = useState<ItemGroup[]>([])
  const [products, setProducts] = useState<Map<string, string> | null>()
  const [servingChecklists, setServingChecklists] = useState<BoardSettings['servingChecklists']>()
  // メニューのカテゴリ名（注文入力と同じ並び）。
  const [menuCategories, setMenuCategories] = useState<string[]>([])
  const [revision, setRevision] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetchOrderBoard(controller.signal).then(settings => {
      setStages(settings.stages)
      setGroups(settings.groups)
      setServingChecklists(settings.servingChecklists)
      setRevision(settings.revision)
      setLoaded(true)
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '段階を読み込めませんでした。')
    })
    void Promise.all([
      fetchMenu(controller.signal),
      fetchMenuItems(controller.signal).catch(() => []),
    ]).then(([menu, admin]) => {
      if (controller.signal.aborted) return
      const names = new Map(menu.items.map(item => [item.id, item.name]))
      for (const item of admin) {
        if (item.storefrontProductId) names.set(item.storefrontProductId, item.name)
      }
      setProducts(names)
      setMenuCategories(groupByCategory(menu, categoryNamesByProduct(admin)).map(group => group.name))
    }).catch(() => {
      if (!controller.signal.aborted) setProducts(null)
    })
    return () => controller.abort()
  }, [])

  const change = (index: number, patch: Partial<BoardStage>) => {
    setMessage(null)
    setStages(current => current.map((stage, at) => at === index ? { ...stage, ...patch } : stage))
  }
  const move = (index: number, by: -1 | 1) => {
    setMessage(null)
    setStages(current => {
      const next = [...current]
      const [stage] = next.splice(index, 1)
      next.splice(index + by, 0, stage)
      return next
    })
  }
  const remove = (index: number) => {
    setMessage(null)
    setStages(current => current.filter((_, at) => at !== index))
  }
  const add = () => {
    setMessage(null)
    // お渡し済みの手前に、ひとつ前と同じ状態の段階を足す（順が戻らない）。名前は入れてもらう。
    setStages(current => {
      const at = Math.max(1, current.length - 1)
      return [...current.slice(0, at), { id: newStageId(current), label: '', status: current[at - 1].status }, ...current.slice(at)]
    })
  }
  const changeGroup = (index: number, patch: Partial<ItemGroup>) => {
    setMessage(null)
    setGroups(current => current.map((group, at) => at === index ? { ...group, ...patch } : group))
  }
  // カテゴリは 1 つのまとめにだけ入る。ほかのまとめに入っていたら、そこから外して移す。
  const toggleCategory = (index: number, name: string, on: boolean) => {
    setMessage(null)
    setGroups(current => current.map((group, at) => {
      const rest = group.categories.filter(category => category !== name)
      return { ...group, categories: at === index && on ? [...rest, name] : rest }
    }))
  }
  const removeGroup = (index: number) => {
    setMessage(null)
    setGroups(current => current.filter((_, at) => at !== index))
  }
  const addGroup = () => {
    setMessage(null)
    setGroups(current => [...current, { id: newGroupId(current), label: '', categories: [] }])
  }
  // 割り当て済みでもメニューから消えたカテゴリは、外せるように並べておく。
  const categoryChoices = [...menuCategories, ...groups.flatMap(group => group.categories).filter(name => !menuCategories.includes(name))]
  const problem = boardStagesProblem(stages) ?? itemGroupsProblem(groups) ?? checklistProblem(servingChecklists)

  const save = async (event: FormEvent) => {
    event.preventDefault()
    setError(null)
    setMessage(null)
    if (problem) {
      setError(problem)
      return
    }
    setBusy(true)
    try {
      const saved = await saveOrderBoard(
        stages.map(stage => ({ ...stage, label: stage.label.trim() })),
        revision,
        groups.map(group => ({ ...group, label: group.label.trim() })),
        servingChecklists && Object.fromEntries(Object.entries(servingChecklists).map(([id, setting]) =>
          [id, { ...setting, includedItems: setting.includedItems.map(name => name.trim()) }])),
      )
      setStages(saved.stages)
      setGroups(saved.groups)
      setServingChecklists(saved.servingChecklists)
      setRevision(saved.revision)
      setMessage('保存しました。注文状況・厨房モニター・スタッフアプリに反映されます。')
    } catch (cause) {
      setError(cause instanceof Error ? `${cause.message} ほかの端末で変えた場合は、画面を開き直してください。` : '段階を保存できませんでした。')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="order-board-stages">
      <section className="page-intro">
        <div>
          <p className="section-code">Order board</p>
          <h1>注文ボードの設定</h1>
        </div>
        <p>注文が進む段階と品目のまとめを設定します。{servingChecklists && 'セットで出す品は「提供チェック」に登録できます。'}</p>
      </section>
      {!loaded && !error && <p role="status">段階を読み込んでいます。</p>}
      {loaded && (
        <form onSubmit={event => void save(event)} onKeyDown={event => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing || !(event.target instanceof HTMLInputElement)) return
          event.preventDefault()
          if ((event.metaKey || event.ctrlKey) && !busy && !problem) event.currentTarget.requestSubmit()
        }}>
          <ol className="board-stage-list">
            {stages.map((stage, index) => (
              <li key={stage.id} className="board-stage-row">
                <span className="board-stage-number">{index + 1}</span>
                <label>
                  名前
                  <input aria-label={`段階 ${index + 1} の名前`} value={stage.label} maxLength={20} placeholder="例: 調理中"
                    onChange={event => change(index, { label: event.target.value })} />
                </label>
                <label>
                  注文の状態
                  <select aria-label={`段階 ${index + 1} の状態`} value={stage.status}
                    onChange={event => change(index, { status: event.target.value as BoardStatus })}>
                    {BOARD_STATUSES.map(status => <option key={status.value} value={status.value}>{status.label}</option>)}
                  </select>
                </label>
                <button type="button" disabled={index === 0} onClick={() => move(index, -1)} aria-label={`段階 ${index + 1} を上へ`}>上へ</button>
                <button type="button" disabled={index === stages.length - 1} onClick={() => move(index, 1)} aria-label={`段階 ${index + 1} を下へ`}>下へ</button>
                <button type="button" disabled={stages.length <= 2} onClick={() => remove(index)} aria-label={`段階 ${index + 1} を消す`}>消す</button>
              </li>
            ))}
          </ol>
          <button type="button" disabled={stages.length >= 10} onClick={add}>段階を足す</button>
          <section className="board-group-section">
            <h2>品目のまとめ</h2>
            <p>「ドリンク」「フード」のようなまとめを作り、メニューのカテゴリを割り当てます。注文ボードのカードで、品目がまとめごとの見出しに分かれます。どのまとめにも入らない品目は「その他」に出ます。まとめが無ければ分けずに出します。</p>
            {groups.length === 0 && <p className="board-group-empty">まだまとめはありません。</p>}
            <ol className="board-group-list">
              {groups.map((group, index) => (
                <li key={group.id} className="board-group-row">
                  <div className="board-group-head">
                    <label>
                      名前
                      <input aria-label={`まとめ ${index + 1} の名前`} value={group.label} maxLength={20} placeholder="例: ドリンク"
                        onChange={event => changeGroup(index, { label: event.target.value })} />
                    </label>
                    <button type="button" onClick={() => removeGroup(index)} aria-label={`まとめ ${index + 1} を消す`}>消す</button>
                  </div>
                  <fieldset className="board-group-categories">
                    <legend>入れるカテゴリ</legend>
                    {categoryChoices.length === 0 && <p>メニューのカテゴリを読み込めていません。</p>}
                    {categoryChoices.map(name => {
                      const owner = groups.find(other => other.id !== group.id && other.categories.includes(name))
                      return (
                        <label key={name} className="board-group-category">
                          <input type="checkbox" checked={group.categories.includes(name)}
                            onChange={event => toggleCategory(index, name, event.target.checked)} />
                          {name}
                          {owner && <small>（{owner.label.trim() || '名前の無いまとめ'}に入っています）</small>}
                        </label>
                      )
                    })}
                  </fieldset>
                </li>
              ))}
            </ol>
            <button type="button" disabled={groups.length >= 10} onClick={addGroup}>まとめを足す</button>
          </section>
          {servingChecklists && (products ? (
            <IncludedItemsEditor menu={products} items={servingChecklists}
              onChange={items => { setMessage(null); setServingChecklists(items) }} />
          ) : (
            <section className="board-group-section board-included">
              <h2>提供チェック</h2>
              {products === null
                ? <p role="alert">メニューを読み込めませんでした。提供チェックを編集するには画面を開き直してください。</p>
                : <p>メニューを読み込んでいます。</p>}
            </section>
          ))}
          {problem && <p className="board-stage-problem">{problem}</p>}
          <button type="submit" className="primary-button" disabled={busy || problem !== null}>{busy ? '保存中…' : '保存する'}</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
    </div>
  )
}
