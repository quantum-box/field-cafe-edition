import { describe, expect, it } from 'vitest'

import { bindNamespaces, dropUnboundNamespaces, firstJsonValue, idsByTitle } from './bind-kv.mjs'

describe('bind-kv', () => {
  it('reads the JSON out of wrangler output that carries a banner and trailing prose', () => {
    // What `wrangler kv namespace create` printed on 2026-09-05 (4.100.0):
    // the object is followed by instructions, which broke a whole-tail parse.
    const output = [
      ' ⛅️ wrangler 4.100.0 (update available 4.129.0)',
      '───────────────────────────────────────────────',
      '🌀 Creating namespace with title "field-cafe-public-order-sessions"',
      '✨ Success!',
      'Add the following to your configuration file in your kv_namespaces array:',
      '{',
      '  "kv_namespaces": [',
      '    { "binding": "field_cafe_public_order_sessions", "id": "f272bfa838714398af08f3e7c545f89b" }',
      '  ]',
      '}',
      'Then restart wrangler dev.',
      '',
    ].join('\n')
    expect(firstJsonValue(output)).toEqual({
      kv_namespaces: [{ binding: 'field_cafe_public_order_sessions', id: 'f272bfa838714398af08f3e7c545f89b' }],
    })
    expect(firstJsonValue('[{"id":"a","title":"t [x]"}]\n')).toEqual([{ id: 'a', title: 't [x]' }])
    expect(firstJsonValue('nothing here')).toBeUndefined()
  })

  it('maps a namespace list to ids by title, skipping malformed entries', () => {
    expect(
      idsByTitle([
        { id: 'abc', title: 'field-cafe-public-order-sessions' },
        { id: 'def', title: 'other' },
        { title: 'no-id' },
        'junk',
      ]),
    ).toEqual({ 'field-cafe-public-order-sessions': 'abc', other: 'def' })
    expect(idsByTitle(undefined)).toEqual({})
  })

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
