import { Server } from 'socket.io'
import { env } from '../config/env.js'
import { resolveSession } from '../middleware/auth.js'
import { InboxRevision } from '../models/index.js'
import { inboxEvents, inboxProcess } from './inboxEvents.js'

const staff = ['organization-admin', 'sales-manager', 'salesperson', 'support-agent']
const room = organizationId => 'gmail:' + organizationId

export function attachInboxSocket(server) {
  const origin = new URL(env.FRONTEND_URL || 'http://localhost:5173').origin
  const io = new Server(server, {
    cors: { origin },
    allowRequest: (req, callback) => callback(null, req.headers.origin === origin)
  })
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token
      const session = await resolveSession(token)
      if (!session || !staff.includes(session.user.role)) return next(new Error('Sign in to continue'))
      socket.data.token = token
      socket.data.organizationId = String(session.user.organizationId)
      socket.data.expiresAt = session.tokenExpiresAt
      next()
    } catch { next(new Error('Sign in to continue')) }
  })
  io.on('connection', socket => {
    socket.join(room(socket.data.organizationId))
    const timeout = setTimeout(() => socket.disconnect(true), Math.max(0, socket.data.expiresAt - Date.now()))
    socket.once('disconnect', () => clearTimeout(timeout))
  })
  async function changed(organizationId) {
    const sockets = await io.in(room(organizationId)).fetchSockets()
    await Promise.allSettled(sockets.map(async socket => {
      const session = await resolveSession(socket.data.token)
      if (session && staff.includes(session.user.role) && String(session.user.organizationId) === organizationId) {
        socket.emit('gmail:changed')
      } else socket.disconnect(true)
    }))
  }
  const listener = organizationId => { void changed(organizationId).catch(() => {}) }
  // Share invalidations with background workers without publishing customer data.
  const seen = new Map()
  let polling = false
  const timer = setInterval(async () => {
    if (polling) return
    const organizations = [...io.sockets.adapter.rooms.keys()].filter(key => key.startsWith('gmail:')).map(key => key.slice(6))
    const subscribed = new Set(organizations)
    for (const id of seen.keys()) if (!subscribed.has(id)) seen.delete(id)
    if (!organizations.length) return
    polling = true
    try {
      const rows = await InboxRevision.find({ organizationId: { $in: organizations } }).select('organizationId revision origin').lean()
      for (const row of rows) {
        const organizationId = String(row.organizationId)
        if (seen.get(organizationId) === row.revision) continue
        seen.set(organizationId, row.revision)
        if (row.origin !== inboxProcess) await changed(organizationId)
      }
    } catch { /* Local notifications remain available during a database interruption. */ }
    finally { polling = false }
  }, 2000)
  timer.unref()
  inboxEvents.on('change', listener)
  return () => {
    clearInterval(timer)
    inboxEvents.off('change', listener)
    io.disconnectSockets(true)
    io.engine.close()
  }
}
