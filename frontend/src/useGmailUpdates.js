import { useEffect } from 'react'
import { io } from 'socket.io-client'
import { api, refreshSession } from './api'

export function useGmailUpdates(onChange) {
  useEffect(() => {
    let disposed = false
    let refreshed = false
    let pending
    const update = () => {
      clearTimeout(pending)
      pending = setTimeout(() => { if (!disposed) onChange() }, 100)
    }
    const origin = new URL(import.meta.env.VITE_SOCKET_URL || api.defaults.baseURL, window.location.origin).origin
    const socket = io(origin, {
      autoConnect: false,
      auth: done => done({ token: api.defaults.headers.common.Authorization?.replace(/^Bearer /, '') })
    })
    async function reconnect() {
      if (disposed || refreshed) return
      refreshed = true
      try {
        await refreshSession()
        if (!disposed) socket.connect()
      } catch { /* The HTTP session handler owns sign-in errors. */ }
    }
    socket.on('connect', () => { refreshed = false; update() })
    socket.on('connect_error', error => {
      if (error.message === 'Sign in to continue') void reconnect()
    })
    socket.on('disconnect', reason => {
      if (reason === 'io server disconnect') void reconnect()
    })
    socket.on('gmail:changed', update)
    window.addEventListener('focus', update)
    const fallback = setInterval(() => { if (document.visibilityState === 'visible' && !socket.connected) update() }, 30000)
    socket.connect()
    return () => {
      disposed = true
      clearInterval(fallback)
      clearTimeout(pending)
      window.removeEventListener('focus', update)
      socket.removeAllListeners()
      socket.disconnect()
    }
  }, [onChange])
}
