import { act, cleanup, render, screen } from '@testing-library/react'
import { useKioskIdleReset } from './kiosk-idle'
import { afterEach, describe, expect, it, vi } from 'vitest'

function Harness({ onExpire }: { onExpire: () => void }) {
  const { warningSecondsRemaining, markActivity } = useKioskIdleReset({
    enabled: true,
    idleTimeoutSecs: 90,
    warningSecs: 30,
    onExpire,
  })
  return (
    <>
      <output data-testid="warning">{warningSecondsRemaining ?? 'none'}</output>
      <button type="button" onClick={markActivity}>continue</button>
    </>
  )
}

describe('kiosk idle policy', () => {
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it('warns after 90 seconds and expires 30 seconds later', () => {
    vi.useFakeTimers()
    const onExpire = vi.fn()
    render(<Harness onExpire={onExpire} />)

    act(() => vi.advanceTimersByTime(90_000))
    expect(screen.getByTestId('warning')).toHaveTextContent('30')
    expect(onExpire).not.toHaveBeenCalled()

    act(() => vi.advanceTimersByTime(30_000))
    expect(onExpire).toHaveBeenCalledOnce()
  })

  it('resets the countdown on an explicit continue action', () => {
    vi.useFakeTimers()
    const onExpire = vi.fn()
    render(<Harness onExpire={onExpire} />)

    act(() => vi.advanceTimersByTime(90_000))
    act(() => screen.getByRole('button', { name: 'continue' }).click())
    expect(screen.getByTestId('warning')).toHaveTextContent('none')
    act(() => vi.advanceTimersByTime(30_000))
    expect(onExpire).not.toHaveBeenCalled()
  })
})
