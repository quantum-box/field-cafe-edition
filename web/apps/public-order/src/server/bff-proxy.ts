/** Same-origin public API transport. Never accept an upstream URL from the request. */
export async function proxyOrderRequest(request: Request, base: string): Promise<Response> {
  const url = new URL(request.url)
  const origin = request.headers.get('Origin')
  const websocket = request.headers.get('Upgrade')?.toLowerCase() === 'websocket'
  if ((request.method !== 'GET' || websocket) && origin !== url.origin) {
    return Response.json({ message: 'この接続元から注文できません。' }, { status: 403 })
  }
  const upstream = new URL(base)
  if (upstream.protocol !== 'https:' && upstream.hostname !== '127.0.0.1') {
    return Response.json({ message: '注文サービスの設定が正しくありません。' }, { status: 503 })
  }
  upstream.pathname = `/v1/${url.pathname.slice('/api/order/'.length)}`
  upstream.search = url.search
  const headers = new Headers()
  for (const name of ['Content-Type', 'Origin', 'Upgrade', 'Sec-WebSocket-Protocol']) {
    const value = request.headers.get(name)
    if (value) headers.set(name, value)
  }
  // Preserve duplicate session cookies so the BFF can reject ambiguity.
  const cookies = request.headers.get('Cookie')?.split(';').filter(part => part.trim().startsWith('__Host-field_order_session='))
  if (cookies?.length) headers.set('Cookie', cookies.join(';'))
  const response = await fetch(upstream, {
    method: request.method, headers, redirect: 'manual',
    ...(request.method === 'GET' || request.method === 'HEAD' ? {} : { body: request.body }),
  })
  return response
}
