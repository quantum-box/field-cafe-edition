import { useEffect, useState, type FormEvent } from 'react'
import { fetchOrderBoard, saveOrderBoard } from './api'
import { BOARD_STATUSES, boardStagesProblem, newStageId, type BoardStage, type BoardStatus } from './boardStages'

/**
 * 注文ボードの段階を店ごとに決める。名前と数は自由で、段階ごとに Field の注文の
 * どの状態にあたるかを選ぶ（会計・売上は状態を見るので、これまでどおり動く）。
 */
export default function OrderBoardStages() {
  const [stages, setStages] = useState<BoardStage[]>([])
  const [revision, setRevision] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    fetchOrderBoard(controller.signal).then(settings => {
      setStages(settings.stages)
      setRevision(settings.revision)
      setLoaded(true)
    }).catch(cause => {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '段階を読み込めませんでした。')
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
  const problem = boardStagesProblem(stages)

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
      const saved = await saveOrderBoard(stages.map(stage => ({ ...stage, label: stage.label.trim() })), revision)
      setStages(saved.stages)
      setRevision(saved.revision)
      setMessage('段階を保存しました。注文状況・厨房モニター・スタッフアプリに反映されます。')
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
          <h1>注文ボードの段階</h1>
        </div>
        <p>注文が進む段階の名前と数を決めます。段階ごとに、注文のどの状態にあたるかを選んでください。「注文を確認」のような使わない状態は飛ばせます。</p>
      </section>
      {!loaded && !error && <p role="status">段階を読み込んでいます。</p>}
      {loaded && (
        <form onSubmit={event => void save(event)}>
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
          {problem && <p className="board-stage-problem">{problem}</p>}
          <button type="submit" className="primary-button" disabled={busy || problem !== null}>{busy ? '保存中…' : '段階を保存'}</button>
        </form>
      )}
      {error && <p role="alert">{error}</p>}
      {message && <p role="status">{message}</p>}
    </div>
  )
}
