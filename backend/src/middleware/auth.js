import jwt from 'jsonwebtoken'
import { Organization, User, Session } from '../models/index.js'
import { env } from '../config/env.js'

export async function sessionWorkspace(user) {
  const workspace = await Organization.findById(user.organizationId)
    .select('name industry currency timezone demoSlot demoExpiresAt').lean()
  if (!workspace) return null
  if (workspace.demoSlot != null || workspace.demoExpiresAt != null) {
    if (env.PUBLIC_DEMO !== 'true' || typeof workspace.demoSlot !== 'number' ||
        user.role !== 'sales-manager' || !(workspace.demoExpiresAt > new Date())) return null
  }
  return workspace
}

export async function resolveSession(token) {
  let claims
  try {
    claims = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'], audience: 'nexus-api' })
  } catch { return null }
  const session = await Session.exists({ _id: claims.sid, userId: claims.sub, expiresAt: { $gt: new Date() } })
  const user = session && await User.findOne({ _id: claims.sub, active: true })
  if (!user || !await sessionWorkspace(user)) return null
  return { user, sessionId: claims.sid, tokenExpiresAt: claims.exp * 1000 }
}

export async function authenticate(req, res, next) {
  if (req.user && req.sessionId) return next()
  const resolved = await resolveSession(req.get('authorization')?.replace(/^Bearer /, ''))
  if (!resolved) return res.status(401).json({ error: 'Sign in to continue' })
  req.sessionId = resolved.sessionId
  req.user = resolved.user
  req.tenant = { organizationId: resolved.user.organizationId }
  next()
}

export const authorize = (...roles) => (req, res, next) => {
  if (!roles.includes(req.user.role)) return res.status(403).json({ error: 'Access denied' })
  next()
}
