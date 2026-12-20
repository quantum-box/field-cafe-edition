import { DurableObject } from 'cloudflare:workers'

const CONNECTION_MS = 10 * 60_000

/** Private binding. Only the Worker can issue tickets and signal a committed change. */
export class OrderBoard extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname
    if (path === '/changed' || path === '/settings') {
      const card = path === '/changed' && request.body ? await request.text() : null
      for (const socket of this.ctx.getWebSockets()) {
        if (this.expired(socket)) continue
        try { socket.send(card && this.ctx.getTags(socket).includes('cards') ? card : path.slice(1)) } catch { /* disconnected */ }
      }
      return new Response(null, { status: 204 })
    }

    const sql = this.ctx.storage.sql
    sql.exec('CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)')
    sql.exec('DELETE FROM tickets WHERE expires <= ?', Date.now())
    if (path === '/ticket' || path === '/ticket-v2') {
      const version = path === '/ticket-v2' ? 'board2' : 'board'
      const id = crypto.randomUUID()
      sql.exec('INSERT INTO tickets VALUES (?, ?)', version + '.' + id, Date.now() + 30_000)
      return Response.json({ ticket: `${version}.${this.ctx.id}.${id}` })
    }
    const ticket = request.headers.get('Sec-WebSocket-Protocol')
    if (path !== '/events' || !ticket ||
        !sql.exec('DELETE FROM tickets WHERE id = ? RETURNING id', ticket.split('.')[0] + '.' + ticket.split('.')[2]).toArray().length) {
      return new Response(null, { status: 403 })
    }
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server, ticket.startsWith('board2.') ? ['cards'] : [])
    const expires = Date.now() + CONNECTION_MS
    server.serializeAttachment(expires)
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(expires)
    server.send('ready')
    return new Response(null, { status: 101, webSocket: client, headers: { 'Sec-WebSocket-Protocol': ticket } })
  }

  private expired(socket: WebSocket) {
    if (socket.deserializeAttachment() > Date.now()) return false
    socket.close(1000, 'renew')
    return true
  }

  async alarm() {
    const active = this.ctx.getWebSockets().filter(socket => !this.expired(socket))
    if (active.length) await this.ctx.storage.setAlarm(Math.min(...active.map(socket => socket.deserializeAttachment())))
  }

  webSocketMessage(socket: WebSocket) { socket.close(1008, 'read only') }
  webSocketClose(socket: WebSocket) { socket.close(1000) }
}
