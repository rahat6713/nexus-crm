import { Router } from 'express'
import { createHash, randomUUID } from 'node:crypto'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import { z } from 'zod'
import { rateLimit } from 'express-rate-limit'
import { User, Organization, Session } from '../models/index.js'
import { authenticate } from '../middleware/auth.js'
import { env } from '../config/env.js'

export const auth = Router()
const hash = token => createHash('sha256').update(token).digest('hex')
const expiresAt = () => new Date(Date.now() + 7 * 86400000)
const viewUser = async user => ({
  id: user.id, name: user.name, email: user.email, username: user.username, role: user.role,
  organization: await Organization.findById(user.organizationId).select('name industry currency timezone')
})
function tokens(user, sessionId) {
  const claims = { sub: user.id, sid: String(sessionId) }
  return {
    accessToken: jwt.sign(claims, env.JWT_ACCESS_SECRET, { audience: 'nexus-api', expiresIn: '15m' }),
    refreshToken: jwt.sign(claims, env.JWT_REFRESH_SECRET, { audience: 'nexus-refresh', expiresIn: '7d', jwtid: randomUUID() })
  }
}
function respond(res, pair, user) {
  res.cookie('nexus-refresh', pair.refreshToken, {
    httpOnly: true, sameSite: 'strict', secure: env.NODE_ENV === 'production',
    path: '/api/v1/auth', maxAge: 7 * 86400000
  })
  return res.json({ data: { accessToken: pair.accessToken, user } })
}
const limit = rateLimit({ windowMs: 60_000, limit: 15, message: { error: 'Please try again in one minute' } })
const emailInput = z.string().trim().toLowerCase().email()
const usernameInput = z.string().trim().toLowerCase().regex(/^[a-z0-9][a-z0-9_.-]{2,63}$/)
const accountInput = z.union([emailInput, usernameInput], { errorMap: () => ({ message: 'Enter a valid email or username' }) })
const loginInput = z.preprocess(input => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  return { identifier: input.identifier ?? input.email, password: input.password }
}, z.object({ identifier: accountInput, password: z.string().min(1).max(128) }))

auth.post('/login', limit, async (req, res) => {
  const { identifier: account, password } = loginInput.parse(req.body)
  const filter = account.includes('@') ? { email: account } : { username: account }
  const user = await User.findOne({ ...filter, active: true }).select('+passwordHash')
  if (!user || !await bcrypt.compare(password, user.passwordHash)) return res.status(401).json({ error: 'Invalid sign-in details' })
  const session = new Session({ userId: user.id, expiresAt: expiresAt() })
  const pair = tokens(user, session.id)
  session.digest = hash(pair.refreshToken)
  await session.save()
  return respond(res, pair, await viewUser(user))
})
auth.post('/refresh', limit, async (req, res) => {
  const token = req.get('cookie')?.match(/(?:^|;\s*)nexus-refresh=([^;]+)/)?.[1]
  let claims
  try {
    claims = jwt.verify(token, env.JWT_REFRESH_SECRET, { audience: 'nexus-refresh', algorithms: ['HS256'] })
  } catch {
    return res.status(401).json({ error: 'Session expired' })
  }
  const user = await User.findOne({ _id: claims.sub, active: true })
  if (!user) return res.status(401).json({ error: 'Session expired' })
  const pair = tokens(user, claims.sid)
  const result = await Session.updateOne({
    _id: claims.sid, userId: user.id, digest: hash(token), expiresAt: { $gt: new Date() }
  }, { digest: hash(pair.refreshToken), expiresAt: expiresAt() })
  if (!result.modifiedCount) return res.status(401).json({ error: 'Session expired' })
  return respond(res, pair, await viewUser(user))
})
auth.post('/logout', authenticate, async (req, res) => {
  await Session.deleteOne({ _id: req.sessionId, userId: req.user.id })
  res.clearCookie('nexus-refresh', { path: '/api/v1/auth' }).sendStatus(204)
})
