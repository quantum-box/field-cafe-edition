/** 表示のための整形。金額やラベルの定義そのものは API 側にある。 */

export const formatYen = (amount: number) => `${amount.toLocaleString('ja-JP')}円`

export const formatSex = (sex: string) => (sex === 'female' ? 'メス' : sex === 'male' ? 'オス' : sex)

/** API は JST のタイムゾーンなし日時を返すため、端末のローカル時刻として解釈する。 */
const parse = (value: string) => new Date(value)

export function formatDate(value: string): string {
  return new Intl.DateTimeFormat('ja-JP', {
    month: 'long',
    day: 'numeric',
    weekday: 'short',
  }).format(parse(value))
}

export function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat('ja-JP', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(parse(value))
}

export const today = () => formatDate(new Date().toISOString())
