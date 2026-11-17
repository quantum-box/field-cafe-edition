import { Outlet, createFileRoute, useRouterState } from '@tanstack/react-router'

import { OrderFlow } from '../order-flow'
import { bootstrapPublicOrder } from '../../server/public-order.functions'
import { VisitEnded } from '../../public-order/VisitEnded'

export const Route = createFileRoute('/o/$publicToken')({
  loader: ({ params, location }) =>
    bootstrapPublicOrder({
      data: {
        publicToken: params.publicToken,
        // A direct status request must inspect the existing session instead
        // of replacing it with a new empty session in the parent loader.
        preserveSession: location.pathname.endsWith('/status'),
      },
    }),
  component: PublicOrderPage,
})

function PublicOrderPage() {
  const { publicToken } = Route.useParams()
  const { entry, realtime, visitEnded } = Route.useLoaderData()
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  if (pathname.endsWith('/status')) return <Outlet />
  if (visitEnded) return <VisitEnded publicToken={publicToken} />
  return <OrderFlow publicToken={publicToken} entry={entry} realtime={realtime} />
}
