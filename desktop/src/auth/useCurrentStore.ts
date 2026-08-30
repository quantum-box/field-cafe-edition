/**
 * いま名乗っている店舗を、React から読む。
 *
 * `session.ts` は React の外に状態を置いている（`api.ts` が要求ごとに読むため）。
 * 画面が直接 `currentStore()` を呼ぶと、店舗が変わっても描き直されない。
 * 購読と読み取りをここで結んで、変更が画面に届くようにする。
 */
import { useSyncExternalStore } from 'react'

import { currentStore, subscribe, type Store } from './session'

export function useCurrentStore(): Store | null {
  return useSyncExternalStore(subscribe, currentStore)
}
