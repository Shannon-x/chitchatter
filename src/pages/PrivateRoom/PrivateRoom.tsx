import { Room } from 'components/Room'
import { useContext, useEffect, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'

import { WholePageLoading } from 'components/Loading'
import { PasswordPrompt } from 'components/PasswordPrompt'
import { allowAdvancedRoomLinkSharing } from 'components/Shell/constants'
import { ShellContext } from 'contexts/ShellContext'
import { useThrottledRoomMount } from 'hooks/useThrottledRoomMount'
import { encryption } from 'services/Encryption'
import { notification } from 'services/Notification'

interface PrivateRoomProps {
  userId: string
}

export function PrivateRoom({ userId }: PrivateRoomProps) {
  const { roomId = '' } = useParams()

  return <PrivateRoomContent key={roomId} roomId={roomId} userId={userId} />
}

function PrivateRoomContent({
  roomId,
  userId,
}: PrivateRoomProps & { roomId: string }) {
  const { setTitle } = useContext(ShellContext)
  const { t } = useTranslation()
  const canMount = useThrottledRoomMount(roomId)

  const [linkParams] = useState(
    () => new URLSearchParams(window.location.hash.slice(1))
  )
  const linkPassword = linkParams.has('secret') ? null : linkParams.get('pwd')
  const [secret, setSecret] = useState(
    linkParams.get('secret') ?? (linkPassword ? null : '')
  )

  useEffect(() => {
    if (allowAdvancedRoomLinkSharing && window.location.hash.length > 0) {
      window.history.replaceState(window.history.state, '', '#')
    }
  }, [])

  useEffect(() => {
    if (!linkPassword) return

    let active = true
    encryption.encodePassword(roomId, linkPassword).then(
      value => {
        if (active) setSecret(value)
      },
      () => {
        if (active) setSecret('')
      }
    )
    return () => {
      active = false
    }
  }, [linkPassword, roomId])

  useEffect(() => {
    notification.requestPermission()
  }, [])

  useEffect(() => {
    setTitle(t('room.title', { roomId }))
  }, [roomId, setTitle, t])

  const handlePasswordEntered = async (password: string) => {
    if (password.length !== 0)
      setSecret(await encryption.encodePassword(roomId, password))
  }

  if (!canMount || secret === null) {
    return <WholePageLoading />
  }

  return secret.length === 0 ? (
    <PasswordPrompt isOpen onPasswordEntered={handlePasswordEntered} />
  ) : (
    <Room userId={userId} roomId={roomId} password={secret} />
  )
}
