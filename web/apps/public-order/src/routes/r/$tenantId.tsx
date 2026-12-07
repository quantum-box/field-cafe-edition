import { createFileRoute } from '@tanstack/react-router'
import { createClientOnlyFn } from '@tanstack/react-start'

import { ReceptionFlow } from '../../reception/ReceptionFlow'
import { bootstrapReception, lookupReceptionPostalCode, submitPreReception } from '../../server/reception.functions'

const scanCertificate = createClientOnlyFn(async (file: File) =>
  (await import('../../reception/read-certificate-photo')).readCertificatePhoto(file),
)

const lookupPostalCode = (postalCode: string) => lookupReceptionPostalCode({ data: { postalCode } })

/**
 * `/r/{tenant_id}` — the dog run reception a guest opens on their own phone.
 *
 * The tenant sits in the path the way it does in Field's own public
 * membership registration: it is not a secret, and the API confirms it names
 * a real store before the form is shown (ADR-0004).
 */
export const Route = createFileRoute('/r/$tenantId')({
  loader: ({ params }) => bootstrapReception({ data: { tenantId: params.tenantId } }),
  component: ReceptionPage,
})

function ReceptionPage() {
  const { tenantId } = Route.useParams()
  const form = Route.useLoaderData()
  return <ReceptionFlow tenantId={tenantId} form={form}
    onScanCertificate={scanCertificate}
    onLookupPostalCode={lookupPostalCode}
    onSubmitReception={(input) => submitPreReception({ data: { tenantId, ...input } })} />
}
