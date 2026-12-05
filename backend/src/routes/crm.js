import { Router } from 'express'
import { z } from 'zod'
import { Appointment, Lead, Organization, Product, stages } from '../models/index.js'
import { authenticate, authorize } from '../middleware/auth.js'
import { bookedSalesForReport, leadDeals } from '../services/bookedSales.js'
import { selectAssignee } from '../services/assignment.js'
import { expiredReservation } from '../services/reservations.js'
import { pipelines, storedStages, terminalStages } from '../services/pipeline.js'

export const crm = Router()
const managers = ['organization-admin', 'sales-manager']
const sales = [...managers, 'salesperson']
const salesAccess = authorize(...sales)
const objectId = z.string().regex(/^[a-f0-9]{24}$/i)
const leadScope = req => ({
  ...req.tenant, archivedAt: null,
  ...(req.user.role === 'salesperson' ? { assigneeId: req.user._id } : {})
})
const productScope = req => ({
  ...req.tenant, archivedAt: null,
  ...(sales.includes(req.user.role) ? {} : { published: true })
})
const escaped = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const missing = res => res.status(404).json({ error: 'Record not found' })

function list(Model, scope, fields) {
  return async (req, res) => {
    const input = z.object({
      page: z.coerce.number().int().min(1).max(10000).default(1),
      search: z.string().trim().max(100).default(''),
      status: Model === Lead ? z.enum(stages).optional() : z.never().optional()
    }).parse(req.query)
    const filter = scope(req)
    if (input.status) filter.status = input.status
    if (input.search) filter.$or = fields.map(field => ({ [field]: { $regex: escaped(input.search), $options: 'i' } }))
    const [data, total] = await Promise.all([
      Model.find(filter).select(Model === Product && !sales.includes(req.user.role) ? '-reservation' : '')
        .sort({ createdAt: -1, _id: -1 }).skip((input.page - 1) * 20).limit(20).lean(),
      Model.countDocuments(filter)
    ])
    if (Model === Product && req.user.role === 'salesperson') {
      const held = data.flatMap(product => product.reservation?.leadId ? [product.reservation.leadId] : [])
      const owned = await Lead.find({ ...leadScope(req), _id: { $in: held } }).distinct('_id')
      const allowed = new Set(owned.map(String))
      for (const product of data) {
        if (product.reservation && !allowed.has(String(product.reservation.leadId))) delete product.reservation.leadId
      }
    }
    res.json({ data, total, page: input.page, pageSize: 20 })
  }
}

const leadInput = z.object({
  name: z.string().trim().min(1).max(120),
  email: z.string().trim().toLowerCase().email().optional(),
  phone: z.string().trim().transform(value => value.replace(/[ .()-]/g, '')).pipe(z.string().regex(/^\+[1-9]\d{7,14}$/)).optional(),
  budget: z.number().nonnegative().optional(),
  source: z.enum(['Manual', 'Website', 'WhatsApp', 'Email', 'Call', 'Referral']).default('Manual'),
  requirements: z.string().trim().max(2000).optional()
}).refine(value => value.email || value.phone, 'An email or international phone number is required')

crm.use(authenticate)
crm.get('/leads', salesAccess, list(Lead, leadScope, ['name', 'email', 'phone']))
crm.post('/leads', salesAccess, async (req, res) => {
  const data = leadInput.parse(req.body)
  const assigneeId = req.user.role === 'salesperson' ? req.user._id : await selectAssignee(req.user.organizationId)
  const doc = await Lead.create({
    gmailGenerated: false,
    ...data, ...req.tenant, assigneeId, status: assigneeId ? 'Assigned' : 'New'
  })
  res.status(201).json({ data: doc })
})
crm.patch('/leads/:id/status', salesAccess, async (req, res) => {
  const { status } = z.object({ status: z.enum(stages.filter(stage => stage !== 'Converted')) }).parse(req.body)
  const data = await Lead.findOneAndUpdate({
    ...leadScope(req), _id: objectId.parse(req.params.id), status: { $ne: 'Converted' }
  }, { status }, { new: true })
  return data ? res.json({ data }) : missing(res)
})
crm.post('/leads/:id/convert', salesAccess, async (req, res) => {
  const scope = { ...leadScope(req), _id: objectId.parse(req.params.id) }
  const { title, value } = z.object({ title: z.string().trim().min(1).max(120), value: z.number().nonnegative() }).parse(req.body)
  const data = await Lead.findOneAndUpdate({ ...scope, status: 'Qualified' }, {
    status: 'Converted', opportunity: { title, value, stage: 'Qualified', convertedAt: new Date() }
  }, { new: true }) || await Lead.findOne({ ...scope, status: 'Converted' })
  return data ? res.json({ data }) : res.status(409).json({ error: 'Conversion requires an accessible, qualified lead' })
})
crm.get('/pipeline', salesAccess, async (req, res) => {
  const organization = await Organization.findById(req.user.organizationId).orFail()
  const pipeline = pipelines[organization.industry]
  const { page } = z.object({
    page: z.coerce.number().int().min(1).max(10000).default(1)
  }).parse(req.query)
  const pageSize = 100
  const [result] = await Lead.aggregate([
    { $match: leadScope(req) },
    { $project: { name: 1, deals: { $concatArrays: [
      [{ _id: '$_id', opportunity: '$opportunity' }], { $ifNull: ['$enquiries', []] }
    ] } } },
    { $unwind: '$deals' },
    { $match: { 'deals.opportunity.stage': { $in: pipeline.flatMap(storedStages) } } },
    { $project: { _id: '$deals._id', leadId: '$_id', name: 1, opportunity: '$deals.opportunity' } },
    { $sort: { 'opportunity.convertedAt': -1, _id: -1 } },
    { $facet: { data: [{ $skip: (page - 1) * pageSize }, { $limit: pageSize }], count: [{ $count: 'total' }] } }
  ])
  res.json({ data: result.data, total: result.count[0]?.total || 0, page, pageSize, stages: pipeline })
})
crm.patch('/pipeline/:id', salesAccess, async (req, res) => {
  const organization = await Organization.findById(req.user.organizationId).orFail()
  const pipeline = pipelines[organization.industry]
  const { from, to, enquiryId } = z.object({ from: z.enum(pipeline), to: z.enum(pipeline), enquiryId: objectId.optional() }).parse(req.body)
  if (terminalStages.includes(from) || to === 'Closed Won') {
    return res.status(409).json({ error: 'Closing a sale as won requires the sales completion workflow' })
  }
  const scope = { ...leadScope(req), _id: objectId.parse(req.params.id) }
  const stage = { $in: storedStages(from) }
  const prefix = enquiryId ? 'enquiries.$.opportunity' : 'opportunity'
  const filter = { ...scope, ...(enquiryId
    ? { enquiries: { $elemMatch: { _id: enquiryId, 'opportunity.stage': stage } } }
    : { status: 'Converted', 'opportunity.stage': stage }) }
  if (from === to) {
    const data = await Lead.findOne(filter)
    return data ? res.json({ data }) : missing(res)
  }
  const data = await Lead.findOneAndUpdate(filter, {
    $set: { [prefix + '.stage']: to },
    $push: { [prefix + '.history']: { from, to, userId: req.user.id, changedAt: new Date() } }
  }, { new: true, runValidators: true })
  if (data) return res.json({ data })
  if (await Lead.exists(scope)) return res.status(409).json({ error: 'The stage was updated. Reload and try again.' })
  return missing(res)
})
crm.get('/products', list(Product, productScope, ['title', 'reference', 'location']))
crm.post('/products/:id/reservation', salesAccess, async (req, res) => {
  const { leadId, hours } = z.object({
    leadId: objectId, hours: z.number().int().min(1).max(168)
  }).parse(req.body)
  const id = objectId.parse(req.params.id)
  const lead = await Lead.findOne({
    ...leadScope(req), _id: leadId,
    $or: [
      { status: 'Converted', 'opportunity.stage': { $exists: true, $nin: terminalStages } },
      { enquiries: { $elemMatch: { 'opportunity.stage': { $exists: true, $nin: terminalStages } } } }
    ]
  }).select('_id')
  if (!lead) return missing(res)

  const now = new Date()
  const scope = { ...productScope(req), _id: id }
  const filter = { ...scope, $or: [{ status: 'Available' }, expiredReservation(now)] }
  const reserved = await Product.findOneAndUpdate(filter, {
    $set: {
      status: 'Reserved',
      reservation: { leadId: lead._id, createdAt: now, expiresAt: new Date(now.getTime() + hours * 3600000) }
    }
  }, { new: true, runValidators: true })
  if (reserved) return res.status(201).json({ data: reserved })

  const existing = await Product.findOne(scope)
  if (!existing) return missing(res)
  if (existing.status === 'Reserved' && String(existing.reservation?.leadId) === leadId.toLowerCase() && existing.reservation.expiresAt > now) {
    return res.json({ data: existing })
  }
  return res.status(409).json({ error: 'This listing is unavailable for reservation' })
})

crm.delete('/products/:id/reservation', salesAccess, async (req, res) => {
  const { leadId, expiresAt } = z.object({ leadId: objectId, expiresAt: z.string().datetime() }).parse(req.body)
  const id = objectId.parse(req.params.id)
  if (req.user.role === 'salesperson' && !await Lead.exists({ ...leadScope(req), _id: leadId })) return missing(res)
  const result = await Product.updateOne({
    ...productScope(req), _id: id, status: 'Reserved',
    'reservation.leadId': leadId, 'reservation.expiresAt': new Date(expiresAt), 'reservation.workflowId': null
  }, { $set: { status: 'Available' }, $unset: { reservation: 1 } })
  if (!result.modifiedCount) return res.status(409).json({ error: 'The reservation changed or is managed from its accepted quotation.' })
  return res.sendStatus(204)
})
const productInput = z.object({
  reference: z.string().trim().min(1).max(40).transform(value => value.toUpperCase()),
  title: z.string().trim().min(1).max(120),
  location: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000),
  price: z.number().min(0).max(1_000_000_000),
  published: z.boolean(),
  detail: z.enum(['Sale', 'Rent', 'Investment', 'New', 'Used'])
})

async function parseProduct(req) {
  const { detail, ...fields } = productInput.parse(req.body)
  const organization = await Organization.findById(req.user.organizationId).orFail()
  const property = organization.industry === 'real-estate'
  const field = property ? 'purpose' : 'condition'
  const allowed = property ? ['Sale', 'Rent', 'Investment'] : ['New', 'Used']
  return { ...fields, attributes: { [field]: z.enum(allowed).parse(detail) } }
}

const catalogAdmin = authorize('organization-admin')
crm.post('/products', catalogAdmin, async (req, res) => {
  const data = await Product.create({ ...await parseProduct(req), ...req.tenant })
  res.status(201).json({ data })
})
crm.put('/products/:id', catalogAdmin, async (req, res) => {
  const fields = await parseProduct(req)
  const data = await Product.findOneAndUpdate({
    ...productScope(req), _id: objectId.parse(req.params.id)
  }, { $set: fields }, { new: true, runValidators: true })
  return data ? res.json({ data }) : missing(res)
})
crm.delete('/products/:id', catalogAdmin, async (req, res) => {
  const data = await Product.findOneAndUpdate({
    ...productScope(req), _id: objectId.parse(req.params.id), status: { $ne: 'Reserved' }
  }, { archivedAt: new Date(), published: false })
  return data ? res.sendStatus(204) : missing(res)
})

const pipelineValue = { $sum: { $map: {
  input: leadDeals, as: 'deal',
  in: { $cond: [
    { $and: [{ $ne: [{ $ifNull: ['$$deal.stage', null] }, null] }, { $not: [{ $in: ['$$deal.stage', terminalStages] }] }] },
    { $ifNull: ['$$deal.value', 0] }, 0
  ] }
} } }

crm.get('/dashboard', salesAccess, async (req, res) => {
  const [leads, inventory, recent, revenueBreakdown, inReservation, upcomingAppointments] = await Promise.all([
    Lead.aggregate([{ $match: leadScope(req) }, { $group: { _id: { status: '$status', source: '$source' }, count: { $sum: 1 }, pipeline: { $sum: pipelineValue } } }]),
    Product.aggregate([{ $match: productScope(req) }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    Lead.find(leadScope(req)).sort({ createdAt: -1 }).limit(5).lean(),
    bookedSalesForReport(leadScope(req)),
    Lead.aggregate([
      { $match: leadScope(req) }, { $project: { deals: leadDeals } }, { $unwind: '$deals' },
      { $match: { 'deals.stage': 'Reservation' } }, { $count: 'count' }
    ]),
    Appointment.countDocuments({
      ...req.tenant, active: true, startsAt: { $gt: new Date() },
      ...(req.user.role === 'salesperson' ? { employeeId: req.user._id } : {})
    })
  ])
  const byCurrency = new Map()
  for (const line of revenueBreakdown) {
    const currency = line._id.currency
    const total = byCurrency.get(currency) || { _id: currency, count: 0, bookedTotalMinor: 0 }
    total.count += line.count
    total.bookedTotalMinor += line.bookedTotalMinor
    byCurrency.set(currency, total)
  }
  res.json({ data: { leads, inventory, recent, bookedSales: [...byCurrency.values()], revenueBreakdown,
    upcomingAppointments, inReservation: inReservation[0]?.count ?? 0 } })
})
