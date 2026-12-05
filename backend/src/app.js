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
import { auth } from './routes/auth.js'
import { leadDetails } from './routes/leadDetails.js'
import { crm } from './routes/crm.js'

export const app = express()
app.disable('x-powered-by')
app.use(helmet(), cors({ origin: env.FRONTEND_URL || 'http://localhost:5173', credentials: true }))
app.use((req, res, next) => {
  req.requestId = randomUUID()
  res.set('x-request-id', req.requestId)
  next()
})
app.use('/webhooks', webhooks)
app.use(express.json({ limit: '64kb' }))
app.get(['/health', '/health/live'], (_req, res) => res.json({ status: 'ok' }))
app.get('/health/ready', (_req, res) => {
  const ready = mongoose.connection.readyState === 1
  res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'unavailable' })
})
app.use('/api/v1', rateLimit({ windowMs: 60_000, limit: env.NODE_ENV === 'test' ? 1000 : 300, message: { error: 'Too many requests' } }))
app.use('/api/integrations/gmail', (req, res, next) => {
  if (req.path === '/callback') return gmailOAuth(req, res, next)
  next()
})
app.use('/api/v1/integrations/gmail', gmailOAuth)
app.use('/api/v1/auth', auth)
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
    return res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? 'Attachment exceeds the 5 MiB upload limit' : 'Invalid attachment upload' })
  }
  if (error instanceof ProviderError) return res.status(error.status).json({ error: error.message })
  if (error instanceof ZodError) return res.status(400).json({ error: error.issues[0].message })
  if (error.code === 11000) return res.status(409).json({ error: 'A record already uses this identifier' })
  if ([400, 413].includes(error.status)) return res.status(error.status).json({ error: 'Invalid request body' })
  console.error(JSON.stringify({ requestId: req.requestId, error: error.name }))
  return res.status(500).json({ error: 'Unexpected server error', requestId: req.requestId })
})
