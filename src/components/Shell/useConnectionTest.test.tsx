import { act, renderHook } from '@testing-library/react'
import { vi } from 'vitest'

import { useTurnConfig } from 'hooks/useTurnConfig'
import { SignalingConnection } from 'lib/ConnectionTest'

import { useConnectionTest } from './useConnectionTest'

vi.mock('hooks/useTurnConfig', () => ({ useTurnConfig: vi.fn() }))
vi.mock('config/signalingServer', () => ({
  signalingServerUrl: 'wss://signaling.example.test',
}))

const peers: TestPeer[] = []
class TestPeer {
  async createOffer(): Promise<{ type: string }> {
    return { type: 'offer' }
  }
  setLocalDescription = vi.fn(async () => {})
  close = vi.fn()
  onicecandidate:
    | ((event: { candidate: { candidate: string } }) => void)
    | null = null

  constructor(readonly config: RTCConfiguration) {
    peers.push(this)
  }
}

const fetchHealth = vi.fn<typeof fetch>()
const setTurnConfig = (turnConfig: RTCConfiguration, isLoading = false) => {
  vi.mocked(useTurnConfig).mockReturnValue({
    turnConfig,
    isLoading,
    isError: false,
    error: null,
    sfuEnabled: false,
  })
}

const advanceTime = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe('Cloudflare connection diagnostics', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    peers.length = 0
    fetchHealth.mockReset().mockResolvedValue(new Response(null))
    vi.stubGlobal('fetch', fetchHealth)
    vi.stubGlobal('RTCPeerConnection', TestPeer)
    setTurnConfig({ iceServers: [] })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  test('only probes while visible and starts fresh when reopened', async () => {
    const { result, rerender, unmount } = renderHook(
      (visible: boolean) => useConnectionTest(visible),
      { initialProps: false }
    )
    await advanceTime(60_000)
    expect(useTurnConfig).toHaveBeenLastCalledWith(false)
    expect(peers).toHaveLength(0)
    expect(fetchHealth).not.toHaveBeenCalled()

    rerender(true)
    await advanceTime(0)
    expect(useTurnConfig).toHaveBeenLastCalledWith(true)
    expect(fetchHealth).toHaveBeenCalledWith(
      'https://signaling.example.test/health',
      {
        signal: expect.any(AbortSignal),
      }
    )
    act(() => {
      for (const type of ['host', 'relay']) {
        peers[0].onicecandidate?.({
          candidate: {
            candidate: `candidate:1 1 UDP 1 192.0.2.1 1234 typ ${type}`,
          },
        })
      }
    })
    expect(result.current.connectionTestResults).toEqual({
      hasHost: true,
      hasTURNServer: true,
      signalingConnection: SignalingConnection.CONNECTED,
    })

    rerender(false)
    expect(peers[0].close).toHaveBeenCalledTimes(1)
    expect(peers[0].onicecandidate).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
    await advanceTime(60_000)
    expect(peers).toHaveLength(1)
    expect(fetchHealth).toHaveBeenCalledTimes(1)

    rerender(true)
    expect(result.current.connectionTestResults).toEqual({
      hasHost: false,
      hasTURNServer: false,
      signalingConnection: SignalingConnection.SEARCHING,
    })
    await advanceTime(0)
    expect(peers).toHaveLength(2)
    expect(fetchHealth).toHaveBeenCalledTimes(2)
    unmount()
    expect(peers[1].close).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('reports a timed-out health request and retries on the next poll', async () => {
    fetchHealth.mockImplementationOnce(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Request aborted', 'AbortError'))
          })
        })
    )
    const { result, unmount } = renderHook(() => useConnectionTest(true))

    await advanceTime(5_000)
    expect(result.current.connectionTestResults.signalingConnection).toBe(
      SignalingConnection.FAILED
    )
    await advanceTime(30_000)
    expect(result.current.connectionTestResults.signalingConnection).toBe(
      SignalingConnection.CONNECTED
    )
    unmount()
    expect(vi.getTimerCount()).toBe(0)
  })

  test('config changes retire in-flight probes and leave one polling loop', async () => {
    setTurnConfig({}, true)
    let finishStaleHealth!: (response: Response) => void
    fetchHealth.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishStaleHealth = resolve
        })
    )
    let finishStaleOffer!: (offer: { type: string }) => void
    const createOffer = vi
      .spyOn(TestPeer.prototype, 'createOffer')
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishStaleOffer = resolve
          })
      )
    const { result, rerender, unmount } = renderHook(() =>
      useConnectionTest(true)
    )
    expect(fetchHealth).not.toHaveBeenCalled()
    setTurnConfig({ iceServers: [] })
    rerender()
    const firstRequest = fetchHealth.mock.calls[0][1]?.signal

    const nextConfig = { iceServers: [{ urls: 'turn:turn.example.test' }] }
    setTurnConfig(nextConfig)
    rerender()
    await advanceTime(0)
    expect(firstRequest?.aborted).toBe(true)
    expect(peers[0].close).toHaveBeenCalledTimes(1)
    expect(peers[1].config).toEqual(nextConfig)
    expect(result.current.connectionTestResults.signalingConnection).toBe(
      SignalingConnection.CONNECTED
    )

    await act(async () => {
      finishStaleOffer({ type: 'offer' })
      finishStaleHealth(new Response(null, { status: 503 }))
    })
    expect(peers[0].setLocalDescription).not.toHaveBeenCalled()
    expect(result.current.connectionTestResults.signalingConnection).toBe(
      SignalingConnection.CONNECTED
    )

    await advanceTime(60_000)
    expect(createOffer).toHaveBeenCalledTimes(5)
    expect(fetchHealth).toHaveBeenCalledTimes(4)
    unmount()
    await advanceTime(60_000)
    expect(createOffer).toHaveBeenCalledTimes(5)
    expect(fetchHealth).toHaveBeenCalledTimes(4)
  })
})
