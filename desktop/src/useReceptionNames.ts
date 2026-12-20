import { useEffect, useState } from 'react'
import { lookupReceptionNames, type ReceptionName } from './api'
import { useCurrentStore } from './auth/useCurrentStore'
import { PHONE_LOOKUP_DELAY_MS } from './receptionForm'

/** 照合は電話番号だけで行う。氏名の入力中には再送しない。 */
export function useReceptionNames(phone: string, immediate = false) {
  const storeId = useCurrentStore()?.id
  const [retry, setRetry] = useState(0)
  const [result, setResult] = useState<{
    phone: string; storeId?: string; names: ReceptionName[]; error: boolean
  }>()
  useEffect(() => {
    setResult(undefined)
    if (!phone) return
    const controller = new AbortController()
    const find = async () => {
      try {
        const names = await lookupReceptionNames(phone, controller.signal)
        if (!controller.signal.aborted) setResult({ phone, storeId, names, error: false })
      } catch {
        if (!controller.signal.aborted) setResult({ phone, storeId, names: [], error: true })
      }
    }
    const timer = window.setTimeout(find, immediate ? 0 : PHONE_LOOKUP_DELAY_MS)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [phone, storeId, immediate, retry])

  const current = result && result.phone === phone && result.storeId === storeId ? result : undefined
  return {
    names: current?.names ?? [],
    pending: Boolean(phone && !current),
    error: current?.error ?? false,
    retry: () => setRetry(count => count + 1),
  }
}
