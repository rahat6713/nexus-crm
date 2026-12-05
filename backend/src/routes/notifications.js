import { Router } from 'express'
import { z } from 'zod'
import { Appointment, Notification, SupportTicket } from '../models/index.js'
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
  const ids = data.map(entry => entry.supportTicketId).filter(Boolean)
  const tickets = ids.length ? await SupportTicket.find({ ...req.tenant, _id: { $in: ids },
    ...(req.user.role === 'salesperson' ? { createdBy: req.user._id } : {}) })
    .select('customerName subject').lean() : []
  const byId = new Map(tickets.map(ticket => [String(ticket._id), ticket]))
  res.json({ data: data.map(entry => {
    const ticket = byId.get(String(entry.supportTicketId))
    return ticket ? { ...entry.toObject(), supportContext: { customerName: ticket.customerName, subject: ticket.subject } } : entry
  }), total, page, pageSize })
})
notifications.patch('/:id/read', async (req, res) => {
  const id = z.string().regex(/^[a-f0-9]{24}$/i).parse(req.params.id)
  const result = await Notification.updateOne({ ...scope(req), _id: id, readAt: null }, { readAt: new Date() })
  if (!result.matchedCount && !await Notification.exists({ ...scope(req), _id: id })) {
    return res.status(404).json({ error: 'Notification not found' })
  }
  res.sendStatus(204)
})
