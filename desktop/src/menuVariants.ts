// メニューの種類（ブルーベリー・キウイなど、注文で 1 つだけ選ぶもの）。
//
// Field は種類ごとの値段（差額ではない）を持つ。画面では、メニューと同じ値段の種類は
// 価格欄を空にして「メニューの価格に付いていく」ようにする。Field は送った行だけを
// 足す・直すので、外した種類は ARCHIVED で送り、注文画面から消す。

import type { EditableVariant, VariantInput } from './api'

export interface DraftVariant {
  /** 登録済みの行。これから足すものは undefined。 */
  id?: string
  code?: string
  name: string
  /** 打ったままの値段。空はメニューの価格と同じ。 */
  price: string
}

/** 登録済みの種類を入力欄の形にする。止めたもの（ARCHIVED）は出さない。 */
export function draftVariants(saved: EditableVariant[], itemPrice: number | null): DraftVariant[] {
  return saved
    .filter((variant) => variant.status === 'ACTIVE')
    .map((variant) => ({
      id: variant.id,
      code: variant.code,
      name: variant.name,
      price: variant.unitAmount == null || variant.unitAmount === itemPrice ? '' : String(variant.unitAmount),
    }))
}

/** 送る種類。足りない入力は、画面に出す文言で断る。 */
export function variantsInput(rows: DraftVariant[], saved: DraftVariant[]): VariantInput[] {
  const input: VariantInput[] = []
  const names = new Set<string>()
  for (const row of rows) {
    const name = row.name.trim()
    if (!name) throw new Error('名前のない種類があります。')
    if (names.has(name)) throw new Error(`種類「${name}」が 2 つあります。`)
    names.add(name)
    const typed = row.price.trim()
    const price = typed === '' ? null : Number(typed)
    if (price !== null && (!Number.isInteger(price) || price < 0)) {
      throw new Error(`「${name}」の価格を0以上の整数で入力してください。`)
    }
    input.push({ id: row.id, code: row.code, name, price, status: 'ACTIVE' })
  }
  for (const old of saved) {
    if (old.id && !rows.some((row) => row.id === old.id)) {
      input.push({ id: old.id, code: old.code, name: old.name, price: old.price.trim() === '' ? null : Number(old.price), status: 'ARCHIVED' })
    }
  }
  return input
}

/**
 * 種類を送るかどうか。行を変えたとき、またはメニューの価格を変えて価格が空の種類が
 * あるとき（送らないと Field には前の価格のまま残る）。
 */
export function variantsNeedSaving(
  rows: DraftVariant[],
  saved: DraftVariant[],
  savedPrice: number | null,
  newPrice: number,
): boolean {
  const same = rows.length === saved.length
    && rows.every((row, index) => row.id === saved[index].id && row.name === saved[index].name && row.price === saved[index].price)
  return !same || (savedPrice !== newPrice && rows.some((row) => row.price.trim() === ''))
}
