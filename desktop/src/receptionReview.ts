import { fetchReceptionMembership, type ReceptionMembershipView, type ReceptionRecord } from './api'

export type CredentialReview = { pending: number; total: number } | null
export type ReviewedReception = ReceptionRecord & { credentialReview: CredentialReview }

export function credentialReview(view: ReceptionMembershipView): Exclude<CredentialReview, null> {
  const active = view.credentials.filter(credential => !credential.archived && (
    !credential.subjectId || view.subjects.some(subject => subject.id === credential.subjectId && !subject.archived)
  ))
  return { total: active.length, pending: active.filter(credential => !credential.verifiedAt).length }
}

/** Reuse a customer's lookup within a scan and keep concurrent Field reads bounded. */
export async function readReceptionReviews(
  receptions: ReceptionRecord[],
  cache: Map<string, CredentialReview>,
  signal: AbortSignal,
): Promise<ReviewedReception[]> {
  const ids = [...new Set(receptions.map(reception => reception.customer.customerId))].filter(id => !cache.has(id))
  for (let offset = 0; offset < ids.length; offset += 4) {
    signal.throwIfAborted()
    await Promise.all(ids.slice(offset, offset + 4).map(async id => {
      try {
        cache.set(id, credentialReview(await fetchReceptionMembership(id, signal)))
      } catch (cause) {
        if (signal.aborted) throw cause
        cache.set(id, null)
      }
    }))
  }
  signal.throwIfAborted()
  return receptions.map(reception => ({ ...reception, credentialReview: cache.get(reception.customer.customerId) ?? null }))
}
