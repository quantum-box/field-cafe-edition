import { describe, expect, it } from 'vitest'

import { findApp, isOurs, MARKER, readCloudApps, toWranglerConfig } from './wrangler-config.mjs'

/** tachyon.yml の fieldcafe が持っている形だけを写したもの。 */
const app = {
  name: 'fieldcafe',
  worker: {
    generateConfig: true,
    main: '@tanstack/react-start/server-entry',
    compatibilityDate: '2026-08-26',
    compatibilityFlags: ['nodejs_compat'],
    observability: { enabled: true },
    services: [{ binding: 'TXCLOUD_PROXY', service: 'txcloud-proxy' }],
  },
  kvNamespaces: [{ binding: 'PUBLIC_ORDER_SESSIONS', title: 'field-cafe-public-order-sessions' }],
  envVars: [
    { name: 'TACHYON_FIELD_API_BASE_URL', value: 'https://tachyon-field-api.txcloud.app' },
    { name: 'FIELD_CAFE_API_BASE_URL', value: 'https://fieldcafe-api.txcloud.app' },
  ],
}

describe('wrangler-config', () => {
  it('reads the Cloud Apps document even when other documents follow it', () => {
    const text = [
      'kind: CloudApps',
      'spec:',
      '  apps:',
      '    - name: fieldcafe',
      '---',
      'kind: OAuth2Client',
      'metadata:',
      '  name: fieldcafe-console-cognito',
    ].join('\n')
    expect(findApp(readCloudApps(text)).name).toBe('fieldcafe')
  })

  it('spells the worker declaration the way wrangler reads it', () => {
    const config = toWranglerConfig(app)
    expect(config.name).toBe('fieldcafe')
    expect(config.main).toBe('@tanstack/react-start/server-entry')
    expect(config.compatibility_date).toBe('2026-08-26')
    expect(config.compatibility_flags).toEqual(['nodejs_compat'])
    expect(config.observability).toEqual({ enabled: true })
    expect(config.services).toEqual([{ binding: 'TXCLOUD_PROXY', service: 'txcloud-proxy' }])
  })

  /// 型は binding 名から生まれる。id は配備時に control plane が入れるので、
  /// ここが本物を持つ必要はない——持てば、また食い違う先が1つ増える。
  it('binds the KV namespace by name and leaves the id to the platform', () => {
    expect(toWranglerConfig(app).kv_namespaces).toEqual([
      { binding: 'PUBLIC_ORDER_SESSIONS', id: '00000000000000000000000000000000' },
    ])
  })

  it('carries the plain envVars across as vars', () => {
    expect(toWranglerConfig(app).vars).toEqual({
      TACHYON_FIELD_API_BASE_URL: 'https://tachyon-field-api.txcloud.app',
      FIELD_CAFE_API_BASE_URL: 'https://fieldcafe-api.txcloud.app',
    })
  })

  /// 払い出される値は手元では持ちようがない。vars に空で置くと、Worker が
  /// 「設定されている空文字」を読むことになる。
  it('leaves out the envVars whose value is issued at deploy time', () => {
    const config = toWranglerConfig({
      ...app,
      envVars: [...app.envVars, { name: 'SOME_SECRET', valueFrom: { oauth2ClientRef: {} } }],
    })
    expect(config.vars).not.toHaveProperty('SOME_SECRET')
  })

  it('says which app it could not find', () => {
    expect(() => findApp({ spec: { apps: [app] } }, 'nope')).toThrow(/nope/u)
    expect(() => findApp({ spec: { apps: [app] } })).not.toThrow()
  })

  /// builder が置いた設定には本物の KV id が入っている。上書きしてはいけない。
  it('claims only the file it wrote itself', () => {
    expect(isOurs(`${MARKER}\n{}\n`)).toBe(true)
    expect(isOurs('{ "name": "fieldcafe", "kv_namespaces": [] }')).toBe(false)
  })
})

it('declares the Rust SQLite Durable Object and migration in Wrangler format', () => {
  const config = toWranglerConfig({ ...app, worker: { ...app.worker,
    durableObjects: [{ binding: 'ORDER_GROUPS', className: 'OrderGroup' }],
    migrations: [{ tag: 'v1', newSqliteClasses: ['OrderGroup'] }],
  } })
  expect(config.durable_objects).toEqual({ bindings: [{ name: 'ORDER_GROUPS', class_name: 'OrderGroup' }] })
  expect(config.migrations).toEqual([{ tag: 'v1', new_sqlite_classes: ['OrderGroup'] }])
})
