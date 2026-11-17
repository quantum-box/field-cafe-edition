import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { VisitEnded } from './VisitEnded'
import { createGuestSession } from '../server/public-order.functions'
vi.mock('../server/public-order.functions', () => ({ createGuestSession: vi.fn() }))
beforeEach(() => vi.resetAllMocks())
it('does not join a new visit until explicitly requested and shows failures', async () => {
  vi.mocked(createGuestSession).mockRejectedValue(new Error('注文を開始できません'))
  render(<VisitEnded publicToken="test-qr" />)
  expect(createGuestSession).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: '新しく注文を始める' }))
  await waitFor(() => expect(createGuestSession).toHaveBeenCalledWith({ data: { publicToken: 'test-qr' } }))
  expect(await screen.findByRole('alert')).toHaveTextContent('注文を開始できません')
})
