// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ env: { ORDER_BFF_BASE_URL: 'https://fieldcafe-order-bff.txcloud.app', TXCLOUD_PROXY: { fetch: vi.fn() } } }))
vi.mock('cloudflare:workers', () => ({ env: mocks.env }))
import { fetchUpstream } from './upstream'

afterEach(() => vi.unstubAllGlobals())

describe('txcloud proxy service binding', () => {
  it('passes the original URL, headers and body to the platform proxy', async () => {
    mocks.env.TXCLOUD_PROXY.fetch.mockResolvedValueOnce(new Response('ok'))
    await fetchUpstream('https://tachyon-field-api.txcloud.app/v1/example', {
      method: 'POST', headers: { Authorization: 'Bearer example' }, body: 'payload', redirect: 'manual',
    })
    const request = mocks.env.TXCLOUD_PROXY.fetch.mock.calls.at(-1)?.[0] as Request
    expect(request.url).toBe('https://tachyon-field-api.txcloud.app/v1/example')
    expect(request.headers.get('Authorization')).toBe('Bearer example')
    expect(await request.text()).toBe('payload')
    expect(request.redirect).toBe('manual')
  })

  it('does not route unrelated domains through the platform proxy', async () => {
    const external = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', external)
    await fetchUpstream('https://example.test/path')
    expect(external).toHaveBeenCalledOnce()
    expect(mocks.env.TXCLOUD_PROXY.fetch).not.toHaveBeenCalled()
  })

  it('uses public routing for the configured BFF including WebSocket upgrades', async () => {
    const direct = vi.fn().mockResolvedValue(new Response('ok'))
    vi.stubGlobal('fetch', direct)
    const init = { headers: { Upgrade: 'websocket' } }
    await fetchUpstream('https://fieldcafe-order-bff.txcloud.app/internal/tables/example/events', init)
    expect(direct).toHaveBeenCalledWith('https://fieldcafe-order-bff.txcloud.app/internal/tables/example/events', init)
    expect(mocks.env.TXCLOUD_PROXY.fetch).not.toHaveBeenCalled()
  })
})
