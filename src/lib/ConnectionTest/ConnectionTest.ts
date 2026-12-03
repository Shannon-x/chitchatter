import { parseCandidate } from 'sdp'

export enum ConnectionTestEvents {
  CONNECTION_TEST_RESULTS_UPDATED = 'CONNECTION_TEST_RESULTS_UPDATED',
  HAS_HOST_CHANGED = 'HAS_HOST_CHANGED',
  HAS_RELAY_CHANGED = 'HAS_RELAY_CHANGED',
  SIGNALING_CONNECTION_CHANGED = 'SIGNALING_CONNECTION_CHANGED',
}

export enum SignalingConnection {
  SEARCHING = 'SEARCHING',
  CONNECTED = 'CONNECTED',
  FAILED = 'FAILED',
}

export type ConnectionTestEvent = CustomEvent<ConnectionTest>

const checkExpirationTime = 10 * 1000

export class ConnectionTest extends EventTarget {
  signalingConnection = SignalingConnection.SEARCHING
  hasHost = false
  hasTURNServer = false
  hasPeerReflexive = false
  hasServerReflexive = false

  rtcPeerConnection?: RTCPeerConnection
  private cleanupRtcTest?: () => void
  rtcConfig: RTCConfiguration
  private signalingServerUrl: string

  constructor(rtcConfig: RTCConfiguration, signalingServerUrl: string) {
    super()
    this.rtcConfig = rtcConfig
    this.signalingServerUrl = signalingServerUrl
  }

  async initRtcPeerConnectionTest() {
    if (typeof RTCPeerConnection === 'undefined') return

    const { iceServers } = this.rtcConfig

    const pc = new RTCPeerConnection({
      iceServers,
    })

    this.rtcPeerConnection = pc

    const hasHostCheckTimeout = setTimeout(() => {
      this.hasHost = false

      this.dispatchEvent(
        new CustomEvent(ConnectionTestEvents.HAS_HOST_CHANGED, {
          detail: this,
        })
      )
    }, checkExpirationTime)

    const hasTURNServerCheckTimeout = setTimeout(() => {
      this.hasTURNServer = false

      this.dispatchEvent(
        new CustomEvent(ConnectionTestEvents.HAS_RELAY_CHANGED, {
          detail: this,
        })
      )
    }, checkExpirationTime)

    pc.onicecandidate = event => {
      if (event.candidate?.candidate.length) {
        const parsedCandidate = parseCandidate(event.candidate.candidate)
        let eventType: ConnectionTestEvents | undefined

        switch (parsedCandidate.type) {
          case 'host':
            clearTimeout(hasHostCheckTimeout)
            this.hasHost = window.navigator.onLine
            eventType = ConnectionTestEvents.HAS_HOST_CHANGED
            break

          case 'relay':
            clearTimeout(hasTURNServerCheckTimeout)
            this.hasTURNServer = window.navigator.onLine
            eventType = ConnectionTestEvents.HAS_RELAY_CHANGED
            break
        }

        if (typeof eventType !== 'undefined') {
          this.dispatchEvent(
            new CustomEvent(eventType, {
              detail: this,
            })
          )
        }

        this.dispatchEvent(
          new Event(ConnectionTestEvents.CONNECTION_TEST_RESULTS_UPDATED)
        )
      }
    }

    this.cleanupRtcTest = () => {
      clearTimeout(hasHostCheckTimeout)
      clearTimeout(hasTURNServerCheckTimeout)
      pc.onicecandidate = null
      pc.close()
    }

    try {
      const rtcSessionDescription = await pc.createOffer({
        offerToReceiveAudio: true,
      })

      if (this.rtcPeerConnection === pc) {
        await pc.setLocalDescription(rtcSessionDescription)
      }
    } catch (_e) {}
  }

  destroyRtcPeerConnectionTest() {
    this.cleanupRtcTest?.()
    this.cleanupRtcTest = undefined
    this.rtcPeerConnection = undefined
  }

  async testSignalingConnection(
    controller = new AbortController()
  ): Promise<SignalingConnection> {
    const httpUrl = this.signalingServerUrl
      .replace('wss://', 'https://')
      .replace('ws://', 'http://')

    const timeout = setTimeout(() => controller.abort(), 5000)
    try {
      const resp = await fetch(`${httpUrl}/health`, {
        signal: controller.signal,
      })

      this.signalingConnection = resp.ok
        ? SignalingConnection.CONNECTED
        : SignalingConnection.FAILED
    } catch {
      this.signalingConnection = SignalingConnection.FAILED
    } finally {
      clearTimeout(timeout)
    }

    this.dispatchEvent(
      new CustomEvent(ConnectionTestEvents.SIGNALING_CONNECTION_CHANGED, {
        detail: this,
      })
    )

    return this.signalingConnection
  }
}
