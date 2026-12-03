import { useContext, useEffect, useState } from 'react'

import { signalingServerUrl } from 'config/signalingServer'
import { SettingsContext } from 'contexts/SettingsContext'
import { useTurnConfig } from 'hooks/useTurnConfig'
import {
  ConnectionTest,
  ConnectionTestEvent,
  ConnectionTestEvents,
  SignalingConnection,
} from 'lib/ConnectionTest'

export interface ConnectionTestResults {
  hasHost: boolean
  hasTURNServer: boolean
  signalingConnection: SignalingConnection
}

const rtcPollInterval = 20 * 1000
const signalingPollInterval = 30 * 1000

export const useConnectionTest = (enabled: boolean) => {
  const settingsContext = useContext(SettingsContext)
  const { isEnhancedConnectivityEnabled } = settingsContext.getUserSettings()

  const { turnConfig, isLoading: isConfigLoading } = useTurnConfig(
    enabled && isEnhancedConnectivityEnabled
  )

  const [hasHost, setHasHost] = useState(false)
  const [hasTURNServer, setHasTURNServer] = useState(false)
  const [signalingConnection, setSignalingConnection] = useState(
    SignalingConnection.SEARCHING
  )

  useEffect(() => {
    setHasHost(false)
    setHasTURNServer(false)
    setSignalingConnection(SignalingConnection.SEARCHING)
    if (!enabled || isConfigLoading) return

    let rtcTest: ConnectionTest
    let rtcListeners: AbortController
    let healthRequest: AbortController
    let healthTimer: ReturnType<typeof setTimeout>

    const checkRtcConnection = () => {
      rtcListeners?.abort()
      rtcTest?.destroyRtcPeerConnectionTest()

      rtcTest = new ConnectionTest(turnConfig, signalingServerUrl)
      rtcListeners = new AbortController()
      const { signal } = rtcListeners
      const listenerOptions = { signal, once: true }
      rtcTest.addEventListener(
        ConnectionTestEvents.HAS_HOST_CHANGED,
        ((event: ConnectionTestEvent) => {
          setHasHost(event.detail.hasHost)
        }) as EventListener,
        listenerOptions
      )
      rtcTest.addEventListener(
        ConnectionTestEvents.HAS_RELAY_CHANGED,
        ((event: ConnectionTestEvent) => {
          setHasTURNServer(event.detail.hasTURNServer)
        }) as EventListener,
        listenerOptions
      )

      void rtcTest.initRtcPeerConnectionTest().catch(error => {
        if (signal.aborted) return
        setHasHost(false)
        setHasTURNServer(false)
        console.error(error)
      })
    }

    let stopped = false
    const checkSignalingConnection = async () => {
      healthRequest = new AbortController()
      const connectionTest = new ConnectionTest(turnConfig, signalingServerUrl)
      const result = await connectionTest.testSignalingConnection(healthRequest)
      if (stopped) return
      setSignalingConnection(result)
      healthTimer = setTimeout(checkSignalingConnection, signalingPollInterval)
    }

    checkRtcConnection()
    const rtcTimer = setInterval(checkRtcConnection, rtcPollInterval)
    void checkSignalingConnection()

    return () => {
      stopped = true
      clearInterval(rtcTimer)
      clearTimeout(healthTimer)
      rtcListeners.abort()
      rtcTest.destroyRtcPeerConnectionTest()
      healthRequest.abort()
    }
  }, [enabled, turnConfig, isConfigLoading])

  return {
    connectionTestResults: { hasHost, hasTURNServer, signalingConnection },
  }
}
