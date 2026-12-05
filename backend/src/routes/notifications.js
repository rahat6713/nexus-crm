import { Router } from 'express'
import { z } from 'zod'
import { Appointment, Notification } from '../models/index.js'
import { authenticate, authorize } from '../middleware/auth.js'

export const notifications = Router()
notifications.use(authenticate, authorize('organization-admin', 'sales-manager', 'salesperson', 'support-agent'))
const scope = req => ({ ...req.tenant, employeeId: req.user._id })

notifications.get('/', async (req, res) => {
  const page = z.coerce.number().int().min(1).max(10000).default(1).parse(req.query.page)
  const filter = scope(req)
  const pageSize = 25
  const [data, total] = await Promise.all([
    Notification.find(filter).populate({
      path: 'appointmentId', model: Appointment, match: { ...req.tenant, employeeId: req.user._id },
      select: 'kind customerName productTitle startsAt status'
    }).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * pageSize).limit(pageSize),
    Notification.countDocuments(filter)
  ])
  res.json({ data, total, page, pageSize })
})
notifications.patch('/:id/read', async (req, res) => {
  const id = z.string().regex(/^[a-f0-9]{24}$/i).parse(req.params.id)
  const result = await Notification.updateOne({ ...scope(req), _id: id, readAt: null }, { readAt: new Date() })
  if (!result.matchedCount && !await Notification.exists({ ...scope(req), _id: id })) {
    return res.status(404).json({ error: 'Notification not found' })
  }
  res.sendStatus(204)
})
