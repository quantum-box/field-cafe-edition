import { useEffect, useRef, useState } from 'react'
import { DEFAULT_ORDER_APPEARANCE, normalizeOrderAppearance, type OrderAppearance } from '../../shared/order-design'
import { fetchOrderAppearance, putOrderAppearance } from './api'
import { useCurrentStore } from './auth/useCurrentStore'
export { ORDER_DESIGN_PRESETS, selectedOrderDesign, type OrderAppearance } from '../../shared/order-design'

export function useOrderAppearance(editable = false) {
  const tenantId = useCurrentStore()?.id
  const requestVersion = useRef(0)
  const [appearance, setAppearance] = useState<OrderAppearance>(DEFAULT_ORDER_APPEARANCE)
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    requestVersion.current += 1
    setSaving(false)
    setLoading(true)
    setAppearance(DEFAULT_ORDER_APPEARANCE)
    setError(null)
    setSaved(false)
    let refreshing = false
    const refresh = async () => {
      if (refreshing) return
      refreshing = true
      try {
        const settings = await fetchOrderAppearance(controller.signal)
        if (controller.signal.aborted) return
        setAppearance(normalizeOrderAppearance(settings))
        setRevision(settings.revision)
        setError(null)
        setLoading(false)
      } catch {
        if (!controller.signal.aborted) {
          setError('表示設定を取得できませんでした。画面を再読み込みしてください。')
          setLoading(false)
        }
      } finally {
        refreshing = false
      }
    }
    void refresh()
    if (!editable) {
      window.addEventListener('focus', refresh)
      const timer = window.setInterval(refresh, 30_000)
      return () => {
        controller.abort()
        window.removeEventListener('focus', refresh)
        window.clearInterval(timer)
      }
    }
    return () => controller.abort()
  }, [tenantId, editable])
  const update = (next: OrderAppearance) => {
    setAppearance(next)
    setSaved(false)
  }
  const save = async () => {
    if (loading || saving) return
    const version = requestVersion.current
    setSaving(true)
    setSaved(false)
    setError(null)
    try {
      const result = await putOrderAppearance({ ...appearance, expectedRevision: revision })
      if (requestVersion.current !== version) return
      setAppearance(normalizeOrderAppearance(result))
      setRevision(result.revision)
      setSaved(true)
    } catch {
      if (requestVersion.current === version) setError('保存できませんでした。他の担当者が変更した場合は、再読み込みして設定し直してください。')
    } finally {
      if (requestVersion.current === version) setSaving(false)
    }
  }
  return [appearance, update, { loading, saving, error, saved, save }] as const
}
