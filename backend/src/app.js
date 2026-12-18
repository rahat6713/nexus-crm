import express from 'express'
import mongoose from 'mongoose'
import cors from 'cors'
import helmet from 'helmet'
import { rateLimit } from 'express-rate-limit'
import { randomUUID } from 'node:crypto'
import { ZodError } from 'zod'
import { env } from './config/env.js'
import { appointments } from './routes/appointments.js'
import { quotations } from './routes/quotations.js'
import { salesCompletion } from './routes/sales.js'
import { inbox } from './routes/inbox.js'
import { assistant } from './routes/assistant.js'
import { notifications } from './routes/notifications.js'
import { support } from './routes/support.js'
import { ProviderError } from './providers/http.js'
import { webhooks } from './routes/webhooks.js'
import { automation } from './routes/automation.js'
import { search } from './routes/search.js'
import { reports } from './routes/reports.js'
import { gmailOAuth } from './routes/gmailOAuth.js'
import { authenticate } from './middleware/auth.js'
import { auth } from './routes/auth.js'
import { leadDetails } from './routes/leadDetails.js'
import { gmailAvailableForTenant } from './services/gmailConnection.js'
import { crm } from './routes/crm.js'

export const app = express()
app.disable('x-powered-by')
if (env.PUBLIC_DEMO === 'true' && env.NODE_ENV === 'production') app.set('trust proxy', 1)
app.use(helmet(), cors({ origin: env.FRONTEND_URL || 'http://localhost:5173', credentials: true }))
app.use((req, res, next) => {
  req.requestId = randomUUID()
  res.set('x-request-id', req.requestId)
  next()
})
app.get(['/health', '/health/live'], (_req, res) => res.json({ status: 'ok' }))
const isReady = () => app.locals.initialized !== false && mongoose.connection.readyState === 1
app.get(['/health/ready', '/api/v1/health/ready'], (_req, res) => {
  const ready = isReady()
  res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable' })
})
app.use((req, res, next) => {
  if (app.locals.initialized === undefined || isReady()) return next()
  res.set('Retry-After', '2').status(503).json({ error: 'The CRM API is starting or reconnecting. Try again shortly.' })
})
app.use(['/webhooks', '/api/integrations', '/api/v1/integrations'], (req, res, next) => {
  if (env.PUBLIC_DEMO === 'true') {
    const path = req.originalUrl.split('?')[0]
    const oauthPath = path === '/api/integrations/gmail/callback' || /^\/api\/v1\/integrations\/gmail\/(status|connect|connection)$/.test(path)
    if (!env.PRIVATE_GMAIL_ORG_SLUG || !oauthPath) return res.status(404).json({ error: 'Integrations are disabled in the public demo' })
  }
  next()
})
app.use('/webhooks', webhooks)
app.use(express.json({ limit: '64kb' }))
app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: env.NODE_ENV === 'test' ? 1000 : 300, message: { error: 'Too many requests' } }))
app.use('/api/integrations/gmail', (req, res, next) => {
  if (req.path === '/callback') return gmailOAuth(req, res, next)
  next()
})
app.use('/api/v1/integrations/gmail', gmailOAuth)
app.use('/api/v1/auth', auth)
const demoWrites = rateLimit({ windowMs: 60 * 60_000, limit: 100,
  keyGenerator: req => String(req.user.organizationId), message: { error: 'This demo workspace has reached its write limit' } })
const demoFiles = rateLimit({ windowMs: 60 * 60_000, limit: 6,
  keyGenerator: req => String(req.user.organizationId), message: { error: 'This demo workspace has reached its upload limit' } })
app.use('/api/v1', async (req, res, next) => {
  if (env.PUBLIC_DEMO !== 'true') return next()
  res.set('Cache-Control', 'private, no-store')
  if (req.path.startsWith('/inbox/gmail/') || req.path.includes('/gmail-delivery')) {
    if (!env.PRIVATE_GMAIL_ORG_SLUG) return res.status(404).json({ error: 'Gmail is disabled in the public demo' })
    return authenticate(req, res, async () => {
      try {
        if (!await gmailAvailableForTenant(req.tenant)) return res.status(404).json({ error: 'Gmail is unavailable for this workspace' })
        if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
        return demoWrites(req, res, () => req.is('multipart/form-data') ? demoFiles(req, res, next) : next())
      } catch (error) { next(error) }
    })
  }
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next()
  return authenticate(req, res, () => demoWrites(req, res, () => {
    if (req.is('multipart/form-data')) return demoFiles(req, res, next)
    next()
  }))
})
app.use('/api/v1/appointments', appointments)
app.use('/api/v1/quotations', quotations)
app.use('/api/v1/inbox', inbox)
app.use('/api/v1/search', search)
app.use('/api/v1/reports', reports)
app.use('/api/v1/automation', automation)
app.use('/api/v1/assistant', assistant)
app.use('/api/v1/notifications', notifications)
app.use('/api/v1/support', support)
app.use('/api/v1/sales', salesCompletion)
app.use('/api/v1/leads', leadDetails)
app.use('/api/v1', crm)
app.use((_req, res) => res.status(404).json({ error: 'Route not found' }))
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error)
  if (error.name === 'MulterError') {
    const tooLarge = error.code === 'LIMIT_FILE_SIZE'
    return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? (env.PUBLIC_DEMO === 'true' ? 'Demo attachments are limited to 256 KiB' : 'Attachment exceeds the 5 MiB upload limit') : 'Invalid attachment upload' })
  }
  if (error instanceof ProviderError) return res.status(error.status).json({ error: error.message })
  if (error instanceof ZodError) return res.status(400).json({ error: error.issues[0].message })
  if (error.code === 11000) return res.status(409).json({ error: 'A record already uses this identifier' })
  if ([400, 413].includes(error.status)) return res.status(error.status).json({ error: 'Invalid request body' })
  console.error(JSON.stringify({ requestId: req.requestId, error: error.name }))
  return res.status(500).json({ error: 'Unexpected server error', requestId: req.requestId })
})
