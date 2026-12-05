import { emailActivity } from '../services/emailActivity.js'
import { notifyInbox } from '../services/inboxEvents.js'
import { Router } from 'express'
import { z } from 'zod'
import { Appointment, Lead, Message, Product, Quotation, SupportTicket, User } from '../models/index.js'
import { authenticate, authorize } from '../middleware/auth.js'
import { gmailSettings } from '../services/gmailSync.js'
import { classifyGmailThread, gmailMessageExcluded } from '../services/gmailPolicy.js'

export const leadDetails = Router()
const id = z.string().regex(/^[a-f\d]{24}$/i)
const eligible = tenant => ({
  ...tenant, source: 'Email', gmailGenerated: { $ne: false }, archivedAt: null,
  status: { $in: ['New', 'Assigned'] }, 'opportunity.stage': { $exists: false },
  'enquiries.0': { $exists: false }, 'activities.0': { $exists: false }
})
const messageFields = 'subject body direction channel inboxArchivedAt gmailExplicit gmailRelevant gmailLabels gmailAutomated sender eventId'
async function cleanupCandidates(tenant, leads, settings) {
  if (!leads.length) return []
  const links = { ...tenant, leadId: { $in: leads.map(lead => lead._id) } }
  const [messages, bookings, quotes, tickets, holds] = await Promise.all([
    Message.aggregate([
      { $match: links }, { $project: { leadId: 1, ...Object.fromEntries(messageFields.split(' ').map(field => [field, 1])) } },
      { $group: { _id: '$leadId', activity: { $firstN: { input: '$$ROOT', n: 101 } } } }
    ]),
    Appointment.distinct('leadId', links), Quotation.distinct('leadId', links), SupportTicket.distinct('leadId', links),
    Product.distinct('reservation.leadId', { ...tenant, 'reservation.leadId': links.leadId })
  ])
  const protectedIds = new Set([...bookings, ...quotes, ...tickets, ...holds].map(String))
  const activity = new Map(messages.map(row => [String(row._id), row.activity]))
  return leads.map(lead => {
    const leadId = String(lead._id)
    return protectedIds.has(leadId) ? null : assess(lead, activity.get(leadId) || [], settings)
  }).filter(Boolean)
}

function assess(lead, messages, settings) {
  if (!messages.length || messages.length > 100 ||
      messages.some(message => message.channel !== 'Email' || message.gmailExplicit || message.eventId?.startsWith('out:'))) return null
  const unarchived = messages.filter(message => !message.inboxArchivedAt).map(message => ({ ...message, labels: message.gmailLabels, automated: message.gmailAutomated }))
  if (unarchived.some(message => message.gmailRelevant && !gmailMessageExcluded(message, settings))) return null
  if (classifyGmailThread(unarchived, { ...settings, mode: 'conservative', matchExisting: false }) !== 'skip') return null
  if (!messages.some(message => message.inboxArchivedAt) && !unarchived.every(message => gmailMessageExcluded(message, settings))) return null
  return {
    _id: lead._id, name: lead.name, email: lead.email, source: lead.source, createdAt: lead.createdAt,
    activity: messages.length + ' imported emails',
    reason: unarchived.length ? 'Archived or excluded email activity with no qualifying enquiry' : 'All associated email activity was archived'
  }
}

leadDetails.use(authenticate, authorize('organization-admin', 'sales-manager', 'salesperson'))
leadDetails.get('/cleanup', authorize('organization-admin'), async (req, res) => {
  const page = z.coerce.number().int().min(1).max(10000).default(1).parse(req.query.page)
  const archived = req.query.archived === 'true'
  const filter = archived ? { ...req.tenant, archivedAt: { $ne: null }, 'archiveHistory.action': 'Archive' } : eligible(req.tenant)
  const [rows, total, settings] = await Promise.all([
    Lead.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 20).limit(20).lean(),
    Lead.countDocuments(filter), gmailSettings(req.tenant)
  ])
  const data = archived ? rows : await cleanupCandidates(req.tenant, rows, settings)
  res.json({ data, total, page, pageSize: 20 })
})
leadDetails.post('/cleanup', authorize('organization-admin'), async (req, res) => {
  const { ids, confirmed } = z.object({ ids: z.array(id).min(1).max(20), confirmed: z.literal(true) }).parse(req.body)
  const settings = await gmailSettings(req.tenant)
  const rows = await Lead.find({ ...eligible(req.tenant), _id: { $in: ids } }).lean()
  let archived = 0
  for (const lead of rows) {
    const [candidate] = await cleanupCandidates(req.tenant, [lead], settings)
    if (!candidate || !confirmed) continue
    const at = new Date()
    const result = await Lead.updateOne({ ...eligible(req.tenant), _id: lead._id, updatedAt: lead.updatedAt }, {
      $set: { archivedAt: at }, $push: { archiveHistory: { action: 'Archive', actorId: req.user._id, at, reason: candidate.reason } }
    })
    archived += result.modifiedCount
  }
  res.json({ data: { archived } })
})
leadDetails.post('/:id/restore', authorize('organization-admin'), async (req, res) => {
  const result = await Lead.updateOne({
    ...req.tenant, _id: id.parse(req.params.id), archivedAt: { $ne: null }, 'archiveHistory.action': 'Archive'
  }, { $unset: { archivedAt: 1 }, $push: { archiveHistory: { action: 'Restore', actorId: req.user._id, at: new Date() } } })
  return result.modifiedCount ? res.sendStatus(204) : res.status(404).json({ error: 'Archived lead not found' })
})
const scope = req => ({
  ...req.tenant, _id: id.parse(req.params.id), archivedAt: null,
  ...(req.user.role === 'salesperson' ? { assigneeId: req.user._id } : {})
})
leadDetails.get('/:id', async (req, res) => {
  const lead = await Lead.findOne(scope(req)).lean()
  if (!lead) return res.status(404).json({ error: 'Lead not found' })
  const links = { ...req.tenant, leadId: lead._id }
  const [assignee, messages, appointments, quotations] = await Promise.all([
    lead.assigneeId ? User.findOne({ ...req.tenant, _id: lead.assigneeId }).select('name').lean() : null,
    Message.find({ ...links, inboxArchivedAt: null, gmailDuplicateOf: null }).select('channel direction subject body occurredAt createdAt simulated deliveryStatus providerMailbox gmailFailure gmailVerification gmailMissingAt gmailSendAttemptAt gmailStartedAt attachments enquiryId quotationId supportTicketId +attachmentDigest').sort({ occurredAt: -1, createdAt: -1 }).limit(50).lean(),
    Appointment.find(links).sort({ startsAt: -1 }).limit(25).lean(),
    Quotation.find(links).sort({ createdAt: -1 }).limit(25).lean()
  ])
  res.set('Cache-Control', 'private, no-store').json({ data: { ...lead, assignee, messages: messages.map(message => emailActivity(req.user.role, message)), appointments, quotations } })
})
const enquiry = z.object({
  requestId: z.string().uuid(),
  title: z.string().trim().min(1).max(120), requirements: z.string().trim().max(2000).optional(),
  budget: z.number().nonnegative().optional(), createOpportunity: z.boolean().default(false)
})
leadDetails.post('/:id/enquiries', async (req, res) => {
  const { requestId, createOpportunity, ...values } = enquiry.parse(req.body)
  const sourceKey = 'manual:' + requestId
  const createdAt = new Date()
  const document = {
    ...values, sourceKey, createdAt, status: createOpportunity ? 'Converted' : 'New',
    ...(createOpportunity ? { opportunity: { title: values.title, value: values.budget, stage: 'Qualified', convertedAt: createdAt } } : {})
  }
  const data = await Lead.findOneAndUpdate({ ...scope(req), 'enquiries.sourceKey': { $ne: sourceKey } }, {
    $push: { enquiries: document }
  }, { new: true }) || await Lead.findOne({ ...scope(req), 'enquiries.sourceKey': sourceKey })
  return data ? res.status(201).json({ data }) : res.status(404).json({ error: 'Lead not found' })
})
leadDetails.patch('/:id/enquiries/:enquiryId', async (req, res) => {
  const { status, ...details } = z.object({
    status: z.enum(['New', 'Qualified', 'Closed', 'Converted']).optional(),
    title: z.string().trim().min(1).max(120).optional(), requirements: z.string().trim().max(2000).optional(),
    budget: z.number().nonnegative().nullable().optional(),
    location: z.string().trim().max(120).nullable().optional(),
    propertyType: z.string().trim().max(80).nullable().optional(),
    bedrooms: z.number().int().min(0).max(99).nullable().optional(),
    intent: z.string().trim().max(80).nullable().optional()
  }).refine(value => Object.keys(value).length > 0, 'Enter an enquiry update').parse(req.body)
  const enquiryId = id.parse(req.params.enquiryId)
  const lead = await Lead.findOne({ ...scope(req), 'enquiries._id': enquiryId })
  const entry = lead?.enquiries.id(enquiryId)
  if (!entry) return res.status(404).json({ error: 'Enquiry not found' })
  const gmailQualification = status === 'Qualified' && entry.sourceKey?.startsWith('gmail:')
  if (entry.status === 'Converted' && (status === 'Converted' || gmailQualification) && !Object.keys(details).length) {
    return res.json({ data: lead })
  }
  if ((entry.status === 'Converted' && status) || (status === 'Converted' && entry.status !== 'Qualified')) {
    return res.status(409).json({ error: 'Qualify the enquiry before conversion' })
  }
  const updates = Object.fromEntries(Object.entries(details).map(([key, value]) => ['enquiries.$.' + key, value]))
  if (status) updates['enquiries.$.status'] = gmailQualification ? 'Converted' : status
  if (entry.opportunity?.stage && !['Closed Won', 'Closed Lost'].includes(entry.opportunity.stage)) {
    if (details.title !== undefined) updates['enquiries.$.opportunity.title'] = details.title
    if (details.budget !== undefined) updates['enquiries.$.opportunity.value'] = details.budget
  }
  if ((status === 'Converted' || gmailQualification) && !entry.opportunity?.stage) updates['enquiries.$.opportunity'] = {
    title: details.title ?? entry.title, value: details.budget === undefined ? entry.budget : details.budget, stage: 'Qualified', convertedAt: new Date()
  }
  const data = await Lead.findOneAndUpdate({
    ...scope(req), updatedAt: lead.updatedAt, enquiries: { $elemMatch: { _id: enquiryId, status: entry.status } }
  }, { $set: updates }, { new: true })
  if (data && gmailQualification) notifyInbox(req.tenant)
  return data ? res.json({ data }) : res.status(409).json({ error: 'Enquiry changed. Refresh and try again.' })
})
leadDetails.post('/:id/activities', async (req, res) => {
  const values = z.object({
    text: z.string().trim().min(1).max(2000), kind: z.enum(['Note', 'Follow-up']),
    dueAt: z.string().datetime().optional(), enquiryId: id.optional()
  }).parse(req.body)
  const filter = { ...scope(req), ...(values.enquiryId ? { 'enquiries._id': values.enquiryId } : {}) }
  const data = await Lead.findOneAndUpdate(filter, { $push: { activities: { ...values, actorId: req.user._id, createdAt: new Date() } } }, { new: true })
  return data ? res.status(201).json({ data }) : res.status(404).json({ error: 'Lead or enquiry not found' })
})
leadDetails.patch('/:id/activities/:activityId', async (req, res) => {
  const data = await Lead.findOneAndUpdate({
    ...scope(req), activities: { $elemMatch: { _id: id.parse(req.params.activityId), kind: 'Follow-up' } }
  }, { $set: { 'activities.$.completedAt': new Date() } })
  if (data) notifyInbox(req.tenant)
  return data ? res.sendStatus(204) : res.status(404).json({ error: 'Follow-up not found' })
})
