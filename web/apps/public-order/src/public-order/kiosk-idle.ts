import { useEffect, useRef, useState } from 'react'

export interface KioskIdleOptions {
  enabled: boolean
  idleTimeoutSecs: number
  warningSecs?: number
  onExpire: () => void | Promise<void>
}

export interface KioskIdleState {
  warningSecondsRemaining: number | null
  markActivity: () => void
}

/**
 * A memory-only idle policy for a shared kiosk.  It deliberately has no
 * storage or browser-history integration: a browser restart must not restore a
 * previous customer's cart or name.
 */
export function useKioskIdleReset({
  enabled,
  idleTimeoutSecs,
  warningSecs = 30,
  onExpire,
}: KioskIdleOptions): KioskIdleState {
  const callbackRef = useRef(onExpire)
  const [warningSecondsRemaining, setWarningSecondsRemaining] = useState<number | null>(null)
  callbackRef.current = onExpire

  useEffect(() => {
    if (!enabled) {
      setWarningSecondsRemaining(null)
      return undefined
    }

    let lastActivity = Date.now()
    let expired = false
    const timeoutSeconds = Math.max(1, idleTimeoutSecs)
    const warningSeconds = Math.max(1, warningSecs)

    const markActivity = () => {
      if (expired) return
      lastActivity = Date.now()
      setWarningSecondsRemaining(null)
    }

    window.addEventListener('pointerdown', markActivity, { passive: true })
    window.addEventListener('keydown', markActivity)
    window.addEventListener('touchstart', markActivity, { passive: true })

    const timer = window.setInterval(() => {
      if (expired) return
      const elapsed = (Date.now() - lastActivity) / 1000
      if (elapsed >= timeoutSeconds + warningSeconds) {
        expired = true
        setWarningSecondsRemaining(null)
        void callbackRef.current()
        return
      }
      if (elapsed >= timeoutSeconds) {
        setWarningSecondsRemaining(Math.max(1, Math.ceil(timeoutSeconds + warningSeconds - elapsed)))
      }
    }, 1000)

    return () => {
      window.clearInterval(timer)
      window.removeEventListener('pointerdown', markActivity)
      window.removeEventListener('keydown', markActivity)
      window.removeEventListener('touchstart', markActivity)
    }
  }, [enabled, idleTimeoutSecs, warningSecs])

  return {
    warningSecondsRemaining,
    markActivity: () => {
      // A button in the warning dialog may be used without a pointer event
      // reaching the window listener first.
      window.dispatchEvent(new Event('pointerdown'))
    },
  }
}
