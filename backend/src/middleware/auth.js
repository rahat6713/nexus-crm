import jwt from 'jsonwebtoken'
import { Organization, User, Session } from '../models/index.js'
import { env } from '../config/env.js'

export async function resolveSession(token) {
  let claims
  try {
    claims = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'], audience: 'nexus-api' })
  } catch { return null }
  const session = await Session.exists({ _id: claims.sid, userId: claims.sub, expiresAt: { $gt: new Date() } })
  const user = session && await User.findOne({ _id: claims.sub, active: true })
  if (user && env.PUBLIC_DEMO === 'true' && (user.role !== 'sales-manager' ||
      !await Organization.exists({ _id: user.organizationId, demoSlot: { $type: 'number' }, demoExpiresAt: { $gt: new Date() } }))) return null
  return user ? { user, sessionId: claims.sid, tokenExpiresAt: claims.exp * 1000 } : null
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
