import { expect, test, vi } from 'vitest'
import { credentialReview, readReceptionReviews } from './receptionReview'
import { fetchReceptionMembership } from './api'
import { RECEPTION } from './test/mockApi'

vi.mock('./api', () => ({ fetchReceptionMembership: vi.fn() }))

test('counts only active certificates and active dogs', () => {
  const credential = { id: 'cred_1', subjectId: null, kind: 'vaccination', label: '証明書', issuedOn: null, expiresOn: null, updatedAt: null, verifiedAt: null, archived: false }
  expect(credentialReview({ activePlan: null, subjects: [{ id: 'old_dog', subjectType: 'dog', name: '旧登録', archived: true }], credentials: [
    credential,
    { ...credential, id: 'confirmed', verifiedAt: '2026-11-10' },
    { ...credential, id: 'archived', archived: true },
    { ...credential, id: 'archived_dog', subjectId: 'old_dog' },
  ] })).toEqual({ pending: 1, total: 2 })
  expect(credentialReview({ activePlan: null, subjects: [], credentials: [] })).toEqual({ pending: 0, total: 0 })
})

test('looks up each customer once per scan and keeps failed lookups unknown', async () => {
  vi.mocked(fetchReceptionMembership).mockResolvedValueOnce({ activePlan: null, subjects: [], credentials: [] })
  vi.mocked(fetchReceptionMembership).mockRejectedValueOnce(new Error('offline'))
  const cache = new Map()
  const first = await readReceptionReviews([RECEPTION, RECEPTION], cache, new AbortController().signal)
  expect(first.map(row => row.credentialReview)).toEqual([{ pending: 0, total: 0 }, { pending: 0, total: 0 }])
  const second = await readReceptionReviews([{ ...RECEPTION, customer: { ...RECEPTION.customer, customerId: 'cus_other' } }, RECEPTION], cache, new AbortController().signal)
  expect(second[0].credentialReview).toBeNull()
  expect(fetchReceptionMembership).toHaveBeenCalledTimes(2)
})
