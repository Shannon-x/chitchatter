const MAX_CONNECTIONS_PER_ROOM = 50
const MAX_MESSAGE_BYTES = 65536
const RATE_LIMIT_WINDOW_MS = 60000
const MAX_CONNECTIONS_PER_WINDOW = 20
const CONNECTION_TIMES = 'connectionTimes'

const getPeerId = (socket: WebSocket): string | null =>
  socket.deserializeAttachment()

export class SignalingRoom {
  constructor(private state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 })
    }

    const peers = this.state
      .getWebSockets()
      .filter(socket => socket.readyState === WebSocket.OPEN)
    if (peers.length >= MAX_CONNECTIONS_PER_ROOM) {
      return new Response('Room is full', { status: 503 })
    }

    // Disconnected sockets also count toward the rolling admission limit.
    const { storage } = this.state
    const now = Date.now()
    const recent = (storage.kv.get<number[]>(CONNECTION_TIMES) ?? []).filter(
      time => now - time < RATE_LIMIT_WINDOW_MS
    )
    if (recent.length >= MAX_CONNECTIONS_PER_WINDOW) {
      return new Response('Rate limit exceeded', { status: 429 })
    }

    storage.kv.put(CONNECTION_TIMES, [...recent, now])
    if (!recent.length) {
      this.state.waitUntil(storage.setAlarm(now + RATE_LIMIT_WINDOW_MS))
    }

    const [client, server] = Object.values(new WebSocketPair())
    const peerId = crypto.randomUUID()
    this.state.acceptWebSocket(server, [peerId])
    server.serializeAttachment(peerId)
    server.send(
      JSON.stringify({ type: 'init', peerId, peerIds: peers.map(getPeerId) })
    )
    this.broadcast(peers, { type: 'peer-joined', peerId })

    return new Response(null, { status: 101, webSocket: client })
  }

  async alarm(): Promise<void> {
    const { storage } = this.state
    const times = storage.kv.get<number[]>(CONNECTION_TIMES) ?? []
    const expiresAt = (times[times.length - 1] ?? 0) + RATE_LIMIT_WINDOW_MS
    if (expiresAt > Date.now()) {
      await storage.setAlarm(expiresAt)
      return
    }
    // On this compatibility date deleteAll() does not clear the running alarm.
    // Queue both writes in the same turn, before another admission can arrive.
    // Admission timestamps are the only data written to room storage.
    await Promise.all([storage.deleteAlarm(), storage.deleteAll()])
  }

  webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): void {
    if (typeof message !== 'string' || socket.readyState !== WebSocket.OPEN)
      return
    if (
      message.length > MAX_MESSAGE_BYTES ||
      new TextEncoder().encode(message).byteLength > MAX_MESSAGE_BYTES
    ) {
      socket.close(1009, 'Message too large')
      return
    }

    let data: Record<string, unknown>
    try {
      data = JSON.parse(message)
    } catch {
      return
    }
    if (!data || typeof data !== 'object') return
    const { type, targetPeerId, ...payload } = data
    if (
      (type !== 'offer' && type !== 'answer' && type !== 'ice-candidate') ||
      typeof targetPeerId !== 'string' ||
      targetPeerId.length !== 36
    )
      return

    const fromPeerId = getPeerId(socket)
    const [target] = this.state.getWebSockets(targetPeerId)
    if (fromPeerId && target?.readyState === WebSocket.OPEN) {
      this.send(target, JSON.stringify({ ...payload, type, fromPeerId }))
    }
  }

  webSocketClose(socket: WebSocket, code: number, reason: string): void {
    this.notifyDeparture(socket)
    // The Worker's compatibility date requires us to finish the close handshake.
    if ([1004, 1005, 1006, 1015].includes(code)) socket.close()
    else socket.close(code, reason)
  }

  webSocketError(socket: WebSocket): void {
    this.notifyDeparture(socket)
    socket.close(1011, 'WebSocket error')
  }

  private notifyDeparture(socket: WebSocket): void {
    const peerId = getPeerId(socket)
    if (!peerId) return
    socket.serializeAttachment(null)
    const peers = this.state.getWebSockets().filter(peer => peer !== socket)
    this.broadcast(peers, { type: 'peer-left', peerId })
  }

  private broadcast(
    peers: WebSocket[],
    event: { type: string; peerId: string }
  ): void {
    const message = JSON.stringify(event)
    for (const peer of peers) {
      if (peer.readyState === WebSocket.OPEN) this.send(peer, message)
    }
  }

  private send(socket: WebSocket, message: string): void {
    try {
      socket.send(message)
    } catch {
      // A concurrent disconnect must not interrupt deliveries to the other peers.
      socket.close(1011, 'Unable to send')
    }
  }
}
