/** 郵便番号から引いた住所（都道府県・市区町村・町域）。番地は含まない。 */
export interface PostalAddressMatch {
  state: string
  city: string
  address1: string
}

interface AddressFields {
  state?: string
  city?: string
  address1?: string
}

/**
 * 郵便番号の検索結果を、入力済みの住所に重ねる。
 *
 * 検索結果の `address1` は町域（例「千代田」）だけで、番地を持たない。
 * すでに入っている番地がその町域で始まる（例「千代田1-1」）なら、
 * お客さまが番地まで書いたものなので残す。
 */
export function mergePostalAddress<T extends AddressFields>(current: T, found: PostalAddressMatch): T {
  const typed = (current.address1 ?? '').trim()
  const keepStreet = typed !== '' && found.address1 !== '' && typed.startsWith(found.address1) && typed !== found.address1
  return { ...current, state: found.state, city: found.city, address1: keepStreet ? typed : found.address1 }
}
