import { act, fireEvent, render, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { routes } from 'config/routes'
import { baseBackoff } from 'hooks/useThrottledRoomMount'
import { PublicRoom } from 'pages/PublicRoom'
import { encryption } from 'services/Encryption'

import { PrivateRoom } from './PrivateRoom'

const onLeave = vi.hoisted(() => vi.fn())

vi.mock('components/Room', () => ({
  Room: (props: { roomId: string; password?: string }) => {
    // The real Room creates its PeerRoom once for the lifetime of the mount.
    const [connection] = useState(props)
    useEffect(() => () => onLeave(connection.roomId), [connection])
    return (
      <output>
        {connection.roomId}|{connection.password}
      </output>
    )
  },
}))

vi.mock('services/Notification', () => ({
  notification: { requestPermission: vi.fn() },
}))

const renderRoutes = (initialPath: string, nextPath: string) => {
  window.history.replaceState(null, '', initialPath)
  render(
    <BrowserRouter>
      <Link to={nextPath}>Next room</Link>
      <Routes>
        <Route path={routes.PUBLIC_ROOM} element={<PublicRoom userId="me" />} />
        <Route
          path={routes.PRIVATE_ROOM}
          element={<PrivateRoom userId="me" />}
        />
      </Routes>
    </BrowserRouter>
  )
}

const navigate = (): void => {
  fireEvent.click(screen.getByRole('link', { name: 'Next room' }))
}

beforeEach(() => {
  vi.useFakeTimers()
  sessionStorage.clear()
  onLeave.mockClear()
})

afterEach(() => {
  vi.useRealTimers()
  window.history.replaceState(null, '', '/')
})

test('leaves the old public room before opening the next signaling connection', () => {
  renderRoutes('/public/first', '/public/second')
  expect(screen.getByRole('status')).toHaveTextContent('first|')

  navigate()

  expect(onLeave).toHaveBeenCalledWith('first')
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  act(() => {
    vi.advanceTimersByTime(baseBackoff)
  })
  expect(screen.getByRole('status')).toHaveTextContent('second|')
})

test('asks for a fresh password when navigating from a private invite to another room', async () => {
  const encode = vi
    .spyOn(encryption, 'encodePassword')
    .mockResolvedValue('new-secret')
  renderRoutes('/private/first#secret=old-secret', '/private/second')
  expect(screen.getByRole('status')).toHaveTextContent('first|old-secret')
  expect(window.location.hash).toBe('')

  navigate()
  act(() => {
    vi.advanceTimersByTime(baseBackoff)
  })

  expect(onLeave).toHaveBeenCalledWith('first')
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  fireEvent.change(screen.getByLabelText('Password'), {
    target: { value: 'second-password' },
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }))
  })
  expect(encode).toHaveBeenCalledWith('second', 'second-password')
  expect(screen.getByRole('status')).toHaveTextContent('second|new-secret')
})

test('resolves a private invite reached from a public room once and removes the password from the URL', async () => {
  const encode = vi
    .spyOn(encryption, 'encodePassword')
    .mockResolvedValue('new-secret')
  renderRoutes('/public/first', '/private/second#pwd=link-password')

  await act(async () => navigate())
  act(() => {
    vi.advanceTimersByTime(baseBackoff)
  })

  expect(onLeave).toHaveBeenCalledWith('first')
  expect(encode).toHaveBeenCalledTimes(1)
  expect(encode).toHaveBeenCalledWith('second', 'link-password')
  expect(screen.getByRole('status')).toHaveTextContent('second|new-secret')
  expect(window.location.hash).toBe('')
})

test('asks for the password if the link password cannot be derived', async () => {
  vi.spyOn(encryption, 'encodePassword').mockRejectedValue(
    new Error('Unavailable')
  )
  await act(async () =>
    renderRoutes('/private/first#pwd=password', '/private/second')
  )

  expect(screen.getByLabelText('Password')).toBeInTheDocument()
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})

test('ignores an earlier room password that finishes deriving after navigation', async () => {
  let finish: (secret: string) => void = () => {}
  const pending = new Promise<string>(resolve => {
    finish = resolve
  })
  vi.spyOn(encryption, 'encodePassword').mockReturnValue(pending)
  renderRoutes('/private/first#pwd=password', '/private/second')

  navigate()
  act(() => {
    vi.advanceTimersByTime(baseBackoff)
  })
  await act(async () => finish('old-secret'))

  expect(screen.getByLabelText('Password')).toBeInTheDocument()
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
})
