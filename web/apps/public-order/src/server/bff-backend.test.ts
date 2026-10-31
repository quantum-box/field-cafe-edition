// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ resume: vi.fn(), context: vi.fn(), sync: vi.fn() }))
vi.mock('cloudflare:workers', () => ({ env: {} }))
vi.mock('./field-backend', () => ({ fieldOrderingBackend: () => ({ resumeSession: mocks.resume, context: mocks.context }) }))
vi.mock('./order-sync', () => ({ joinTable: vi.fn(), refreshSharedOrder: vi.fn(), syncRequest: mocks.sync }))
import { bffOrderingBackend } from './bff-backend'
import { PublicOrderApiError } from './upstream'
beforeEach(() => {
  vi.resetAllMocks()
  mocks.resume.mockResolvedValue(true)
  mocks.context.mockResolvedValue({ stored: { sync: { visitId: 'old-visit' } } })
})
it('does not silently create a new visit when a previous shared visit ended', async () => {
  mocks.sync.mockRejectedValue(new PublicOrderApiError(403, 'forbidden', 'ended'))
  await expect(bffOrderingBackend().resumeSession('same-qr')).rejects.toMatchObject({ code: 'visit_ended' })
})
it('resumes a live visit and allows a new session when no cookie exists', async () => {
  mocks.sync.mockResolvedValue({})
  expect(await bffOrderingBackend().resumeSession('same-qr')).toBe(true)
  mocks.resume.mockResolvedValue(false)
  expect(await bffOrderingBackend().resumeSession('same-qr')).toBe(false)
})
it('does not treat an unavailable sync service as an ended visit', async () => {
  mocks.sync.mockRejectedValue(new PublicOrderApiError(503, 'unavailable', 'retry'))
  await expect(bffOrderingBackend().resumeSession('same-qr')).rejects.toMatchObject({ code: 'unavailable' })
})
