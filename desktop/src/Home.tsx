import type { MouseEvent } from 'react'
import { GUEST_VIEWS, STAFF_VIEWS, viewPath, VIEW_TITLES, type View } from './routing'

/**
 * 管理画面のトップ。
 *
 * `/t/<tenantId>` で開いたときの行き先である。業務画面のどれかを既定にすると、その仕事を
 * しに来たわけではない人——端末を立ち上げた人、URL を打ち間違えた人——にも
 * その画面が出る。ここは何も読み込まず、どこへ行けるかだけを見せる。
 *
 * ヘッダーのタブと同じ行き先を並べているが、こちらには一言ずつ説明が付く。
 * とくにお客さま画面は「渡したら戻れない」という性質があるので、押す前に
 * それが読める場所が要る。
 */

/** タブの名前だけでは分からないことを、1行ずつ添える。 */
const SUMMARIES: Record<View, string> = {
  home: '',
  'reception-review': '事前受付を確定し、Cafeで受付したお客さまの証明書を確認します。',
  kitchen: '担当カテゴリごとに調理状況と経過時間を確認します。',
  'board-stages': '注文が進む段階の名前と数を、店に合わせて決めます。',
  cashier: '店頭会計・返金と営業日の締めを行います。',
  'staff-order': 'スタッフが、口頭で受けたご注文を入力します。',
  queue: 'お客さまの注文とスタッフ入力の注文が、同じ列に並びます。',
  'table-qrs': '卓上 QR の発行・来店終了と、店舗の注文受付停止・再開を行います。',
  menu: '品目とカテゴリ、選択肢を編集します。',
  customers: '受付で登録されたお客さまと、愛犬・来場履歴を見ます。',
  order: 'お客さまがご自分で選んで注文します。',
  reception: 'お客さまがご自分でドッグランの受付を済ませます。',
}

export default function Home({ onOpen }: { onOpen: (view: View) => void }) {
  /** ヘッダーのタブと同じで、普通のクリックだけ履歴を触る。 */
  const follow = (next: View) => (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.defaultPrevented) return
    if (event.button !== 0) return
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    onOpen(next)
  }

  return (
    <div className="home">
      <section className="page-intro">
        <div>
          <p className="section-code">Console</p>
          <h1>ホーム</h1>
        </div>
        <p>この端末でできることの一覧です。</p>
      </section>

      <section className="home-group" aria-labelledby="home-staff">
        <h2 id="home-staff">スタッフの画面</h2>
        <ul className="home-links">
          {STAFF_VIEWS.filter((view) => view !== 'home').map((view) => (
            <li key={view}>
              <a href={viewPath(view)} onClick={follow(view)}>
                <strong>{VIEW_TITLES[view]}</strong>
                <span>{SUMMARIES[view]}</span>
              </a>
            </li>
          ))}
        </ul>
      </section>

      <section className="home-group" aria-labelledby="home-guest">
        <h2 id="home-guest">お客さまへ渡す画面</h2>
        <p className="home-note">
          新しいタブで開きます。開いたタブにはヘッダーが出ないので、端末を渡したままでも
          管理画面には戻れません。お客さまが終わったら、そのタブを閉じてください。
        </p>
        <ul className="home-links">
          {GUEST_VIEWS.map((view) => (
            <li key={view}>
              <a href={viewPath(view)} target="_blank" rel="noopener">
                <strong>
                  {VIEW_TITLES[view]}
                  <span aria-hidden="true"> ↗</span>
                </strong>
                <span>{SUMMARIES[view]}</span>
              </a>
            </li>
          ))}
        </ul>
      </section>
    </div>
  )
}
