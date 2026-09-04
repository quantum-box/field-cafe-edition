import { describe, expect, it } from 'vitest'

import { bindNamespaces, dropUnboundNamespaces } from './bind-kv.mjs'

describe('bind-kv', () => {
  it('replaces only placeholder ids, by the title known for the binding', () => {
    const { config, missing } = bindNamespaces(
      {
        name: 'fieldcafe',
        kv_namespaces: [
          { binding: 'PUBLIC_ORDER_SESSIONS', id: 'replace-with-the-public-order-sessions-namespace-id' },
          { binding: 'OTHER', id: 'already-real' },
        ],
      },
      { 'field-cafe-public-order-sessions': 'abc123' },
    )
    expect(config.kv_namespaces).toEqual([
      { binding: 'PUBLIC_ORDER_SESSIONS', id: 'abc123' },
      { binding: 'OTHER', id: 'already-real' },
    ])
    expect(missing).toEqual([])
  })

  it('reports a placeholder it has no title for instead of deploying it', () => {
    const { missing } = bindNamespaces(
      { kv_namespaces: [{ binding: 'UNKNOWN', id: 'replace-with-something' }] },
      {},
    )
    expect(missing).toEqual(['UNKNOWN'])
  })

  it('drops only the bindings still on a placeholder when they cannot be resolved', () => {
    const { config, dropped } = dropUnboundNamespaces({
      kv_namespaces: [
        { binding: 'PUBLIC_ORDER_SESSIONS', id: 'replace-with-the-public-order-sessions-namespace-id' },
        { binding: 'OTHER', id: 'already-real' },
      ],
    })
    expect(config.kv_namespaces).toEqual([{ binding: 'OTHER', id: 'already-real' }])
    expect(dropped).toEqual(['PUBLIC_ORDER_SESSIONS'])
  })
})
