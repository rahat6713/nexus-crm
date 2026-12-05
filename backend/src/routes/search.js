import { Router } from 'express'
import { z } from 'zod'
import { Lead, Product, SupportTicket } from '../models/index.js'
import { authenticate, authorize } from '../middleware/auth.js'

export const search = Router()
search.get('/', authenticate, authorize('organization-admin', 'sales-manager', 'salesperson', 'support-agent', 'customer'), async (req, res) => {
  const { q } = z.object({ q: z.string().trim().min(2).max(80) }).parse(req.query)
  const expression = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  const salesperson = req.user.role === 'salesperson'
  const sales = ['organization-admin', 'sales-manager', 'salesperson'].includes(req.user.role)
  const support = sales || req.user.role === 'support-agent'
  const [products, leads, tickets] = await Promise.all([
    Product.find({
      ...req.tenant, archivedAt: null, ...(sales ? {} : { published: true }),
      $or: [{ title: expression }, { reference: expression }, { location: expression }]
    }).select('title reference').sort({ createdAt: -1 }).limit(6).lean(),
    sales ? Lead.find({
      ...req.tenant, archivedAt: null, ...(salesperson ? { assigneeId: req.user._id } : {}),
      $or: [{ name: expression }, { email: expression }, { phone: expression }]
    }).select('name').sort({ createdAt: -1 }).limit(6).lean() : [],
    support ? SupportTicket.find({
      ...req.tenant, ...(salesperson ? { createdBy: req.user._id } : {}),
      $or: [{ subject: expression }, { customerName: expression }, { reference: expression }, { propertyName: expression }]
    }).select('subject status reference').sort({ createdAt: -1 }).limit(6).lean() : []
  ])
  res.json({ data: [
    ...products.map(product => ({ id: product._id, label: product.title, detail: product.reference, type: 'Listing', link: '/catalog?search=' + encodeURIComponent(product.reference) })),
    ...leads.map(lead => ({ id: lead._id, label: lead.name, type: 'Lead', link: '/leads?search=' + encodeURIComponent(lead.name) })),
    ...tickets.map(ticket => ({ id: ticket._id, label: ticket.subject, detail: [ticket.reference, ticket.status].filter(Boolean).join(' · '), type: 'Support ticket', link: '/support?highlight=' + ticket._id }))
  ] })
})
