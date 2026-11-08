import { HttpApiError } from './api'

/**
 * 注文の失敗を、スタッフがその場で直せる言葉にする。在庫切れは商品名を添える
 * （Field の英語の文言 `Insufficient stock: …` は API が日本語に置き換えている）。
 */
export function describeOrderError(error: unknown, productNames: Record<string, string>): string {
  if (error instanceof HttpApiError && error.code === 'out_of_stock' && error.stock) {
    const name = error.stock.productId ? productNames[error.stock.productId] : undefined
    if (name) {
      return error.stock.available <= 0
        ? `「${name}」は在庫切れです。カートから外してから注文してください。`
        : `「${name}」の在庫が足りません（残り${error.stock.available}点）。数量を減らしてから注文してください。`
    }
  }
  return error instanceof Error ? error.message : '注文を送信できませんでした'
}
