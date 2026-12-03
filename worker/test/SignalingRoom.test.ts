// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SignalingRoom } from '../src/SignalingRoom'

class TestSocket {
  static OPEN = 1
  readyState = TestSocket.OPEN
  messages: Record<string, unknown>[] = []
  attachment: string | null = null

  get socket(): WebSocket {
    return this as unknown as WebSocket
  }

  send(message: string) {
    this.messages.push(JSON.parse(message))
  }

  close = vi.fn(() => {
    this.readyState = 2
  })

  serializeAttachment(id: string | null) {
    this.attachment = id
  }

  deserializeAttachment() {
    return this.attachment
  }
}

const createRuntime = () => {
  const sockets: TestSocket[] = []
  const tags = new Map<TestSocket, string[]>()
  const keys = new Map<string, number[]>()
  const state = {
    getWebSockets: (tag?: string) =>
      tag ? sockets.filter(ws => tags.get(ws)?.includes(tag)) : sockets,
    acceptWebSocket: (ws: TestSocket, socketTags: string[]) => {
      sockets.push(ws)
      tags.set(ws, socketTags)
    },
    storage: {
      kv: { get: keys.get.bind(keys), put: keys.set.bind(keys) },
      setAlarm: vi.fn(async (_time: number) => {}),
      deleteAlarm: vi.fn(async () => {}),
      deleteAll: vi.fn(async () => keys.clear()),
    },
    waitUntil: vi.fn(),
  }
  // Recreating the handler discards instance memory while the runtime retains
  // its sockets, their tags and attachments, and the room's storage.
  const wake = () => new SignalingRoom(state as unknown as DurableObjectState)
  const join = (room: SignalingRoom) =>
    room.fetch(
      new Request('https://test.invalid/room/example', {
        headers: { Upgrade: 'websocket' },
      })
    )
  return { sockets, state, wake, join, keys }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', TestSocket)
  vi.stubGlobal(
    'WebSocketPair',
    class {
      0 = new TestSocket()
      1 = new TestSocket()
    }
  )
  // Node's Response constructor rejects WebSocket upgrade responses.
  vi.stubGlobal(
    'Response',
    class {
      status: number
      constructor(_body: unknown, init: { status: number }) {
        this.status = init.status
      }
    }
  )
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('SignalingRoom', () => {
  it('preserves membership and directed signaling when the room wakes', async () => {
    const { sockets, wake, join } = createRuntime()
    await join(wake())
    const [first] = sockets
    expect(first.messages[0]).toEqual({
      type: 'init',
      peerId: first.attachment,
      peerIds: [],
    })
    await join(wake())
    const second = sockets[1]
    expect(second.messages[0]).toEqual({
      type: 'init',
      peerId: second.attachment,
      peerIds: [first.attachment],
    })
    expect(first.messages[1]).toEqual({
      type: 'peer-joined',
      peerId: second.attachment,
    })

    for (const [type, payload] of [
      ['offer', { sdp: { type: 'offer' } }],
      ['answer', { sdp: { type: 'answer' } }],
      ['ice-candidate', { candidate: { candidate: 'ice' } }],
    ] as const) {
      wake().webSocketMessage(
        first.socket,
        JSON.stringify({
          type,
          targetPeerId: second.attachment,
          fromPeerId: 'stale',
          ...payload,
        })
      )
      expect(second.messages.at(-1)).toEqual({
        type,
        ...payload,
        fromPeerId: first.attachment,
      })
    }
    expect(first.messages).toHaveLength(2)
  })

  it('only announces a departure once and excludes closing peers from init', async () => {
    const { sockets, wake, join } = createRuntime()
    await join(wake())
    await join(wake())
    const [observer, leaving] = sockets
    const peerId = leaving.attachment
    wake().webSocketError(leaving.socket)
    wake().webSocketClose(leaving.socket, 1006, '')

    expect(observer.messages.filter(msg => msg.type === 'peer-left')).toEqual([
      { type: 'peer-left', peerId },
    ])
    expect(leaving.close).toHaveBeenLastCalledWith()
    await join(wake())
    expect(sockets[2].messages[0].peerIds).toEqual([observer.attachment])
    wake().webSocketClose(observer.socket, 1000, 'done')
    expect(observer.close).toHaveBeenLastCalledWith(1000, 'done')
  })

  it('counts admissions across disconnects and wakeups, then expires them', async () => {
    const { sockets, state, wake, join, keys } = createRuntime()
    const start = Date.now()
    for (let i = 0; i < 20; i++) {
      if (i === 1) vi.setSystemTime(start + 1000)
      await join(wake())
      wake().webSocketClose(sockets[i].socket, 1000, '')
    }
    expect((await join(wake())).status).toBe(429)
    expect(state.storage.setAlarm).toHaveBeenCalledTimes(1)

    vi.setSystemTime(start + 60_000)
    await wake().alarm()
    expect(state.storage.setAlarm).toHaveBeenLastCalledWith(start + 61_000)
    expect((await join(wake())).status).toBe(101)
    expect((await join(wake())).status).toBe(429)

    vi.setSystemTime(start + 120_000)
    await wake().alarm()
    expect(state.storage.deleteAlarm).toHaveBeenCalledOnce()
    expect(keys.size).toBe(0)
    expect((await join(wake())).status).toBe(101)
  })

  it('enforces capacity after wake and only admits websocket upgrades', async () => {
    const { wake, join } = createRuntime()
    expect(
      (await wake().fetch(new Request('https://test.invalid'))).status
    ).toBe(426)
    for (let i = 0; i < 50; i++) {
      vi.setSystemTime(Date.now() + 4000)
      await join(wake())
    }
    expect((await join(wake())).status).toBe(503)
  })

  it('ignores malformed signaling and closes oversized UTF-8 text', async () => {
    const { sockets, wake, join } = createRuntime()
    await join(wake())
    await join(wake())
    const [sender, recipient] = sockets
    const room = wake()
    for (const data of [
      '{',
      'null',
      JSON.stringify({ type: 'unknown', targetPeerId: recipient.attachment }),
      new ArrayBuffer(1),
    ]) {
      room.webSocketMessage(sender.socket, data)
    }
    expect(recipient.messages).toHaveLength(1)
    room.webSocketMessage(sender.socket, '房'.repeat(22000))
    expect(sender.close).toHaveBeenCalledWith(1009, 'Message too large')
  })
})
