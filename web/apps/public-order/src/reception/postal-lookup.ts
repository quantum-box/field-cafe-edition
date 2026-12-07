import type { PostalAddressMatch } from '../../../../../shared/postal-address'

/** 日本の郵便番号（数字7桁、ハイフンや全角を含んでもよい）を7桁にそろえる。合わなければ null。 */
export function japanesePostalCode(value: string | undefined): string | null {
  const digits = (value ?? '').normalize('NFKC').trim().replace(/^〒\s*/u, '').replace('-', '')
  return /^\d{7}$/u.test(digits) ? digits : null
}

const MAX_MATCHES = 20

/**
 * zipcloud（`https://zipcloud.ibsnet.co.jp/api/search`）の応答を、住所の候補に読む。
 * Field の住所検索と同じ出所で、address1〜3 が都道府県・市区町村・町域にあたる。
 */
export function readZipcloud(body: unknown): PostalAddressMatch[] {
  if (body === null || typeof body !== 'object') return []
  const results = (body as { results?: unknown }).results
  if (!Array.isArray(results)) return []
  return results.slice(0, MAX_MATCHES).flatMap((entry): PostalAddressMatch[] => {
    if (entry === null || typeof entry !== 'object') return []
    const { address1, address2, address3 } = entry as Record<string, unknown>
    if (typeof address1 !== 'string' || typeof address2 !== 'string') return []
    return [{ state: address1, city: address2, address1: typeof address3 === 'string' ? address3 : '' }]
  })
}
