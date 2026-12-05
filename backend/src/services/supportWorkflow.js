import { splitEmailReply } from '../../../shared/emailReply.mjs'
import { Types } from 'mongoose'
import { Lead, Message, Notification, Organization, Quotation, SupportMail, SupportTicket, User, supportStatuses } from '../models/index.js'

export const supportManagers = ['organization-admin', 'sales-manager', 'support-agent']
export const slaManagers = ['organization-admin', 'sales-manager']
export const activeSupport = ['Open', 'Assigned', 'In Progress', 'In progress', 'Waiting for Customer']
export const supportTransitions = {
  Open: ['Assigned', 'In Progress', 'Resolved'],
  Assigned: ['Open', 'In Progress', 'Waiting for Customer', 'Resolved'],
  'In Progress': ['Waiting for Customer', 'Resolved'],
  'Waiting for Customer': ['In Progress', 'Resolved'],
  Resolved: ['Closed', 'Open', 'In Progress'],
  Closed: ['Open']
}

export const referenceFor = id => 'SUP-' + String(id).toUpperCase()
export const auditSupport = (action, actorId, detail) => ({ action, actorId, detail, at: new Date() })
export const normalizeStatus = status => status === 'In progress' ? 'In Progress' : status
export async function currentSupportStatusCounts(scope) {
  const rows = await SupportTicket.aggregate([{ $match: scope }, { $group: { _id: '$status', total: { $sum: 1 } } }])
  const counts = Object.fromEntries(supportStatuses.map(status => [status, 0]))
  for (const row of rows) {
    const status = normalizeStatus(row._id) || 'Unknown'
    counts[status] = (counts[status] || 0) + row.total
  }
  return counts
}

export const supportSettings = async tenant => {
  const org = await Organization.findById(tenant.organizationId).select('supportSettings').lean()
  return { autoAssign: true, responseHours: 24, resolutionHours: 72, reminderHours: 4, ...org?.supportSettings }
}
export const clockSupport = (settings, now) => ({
  cycleStartedAt: now,
  responseDueAt: new Date(+now + settings.responseHours * 3600000),
  resolutionDueAt: new Date(+now + settings.resolutionHours * 3600000)
})

export async function chooseSupportStaff(tenant) {
  const staff = await User.find({ ...tenant, role: 'support-agent', active: true, available: true }).sort('_id').select('_id').lean()
  if (!staff.length) return
  const loads = await SupportTicket.aggregate([
    { $match: { ...tenant, assigneeId: { $in: staff.map(user => user._id) }, status: { $in: activeSupport } } },
    { $group: { _id: '$assigneeId', count: { $sum: 1 } } }
  ])
  const counts = new Map(loads.map(row => [String(row._id), row.count]))
  const count = user => counts.get(String(user._id)) || 0
  return staff.reduce((best, user) => count(user) < count(best) ? user : best)._id
}

export async function createSupportTicket(tenant, fields, originKey) {
  const id = new Types.ObjectId()
  const settings = await supportSettings(tenant)
  const assigneeId = fields.assigneeId || (settings.autoAssign && !fields.reviewPending ? await chooseSupportStaff(tenant) : undefined)
  const values = { ...tenant, ...fields, _id: id, reference: referenceFor(id), assigneeId,
    status: assigneeId ? 'Assigned' : 'Open', ...clockSupport(settings, new Date()),
    audit: [auditSupport('Created', fields.createdBy, fields.source || 'Manual'),
      ...(assigneeId ? [auditSupport('Assigned', fields.createdBy, String(assigneeId))] : [])] }
  if (!originKey) return SupportTicket.create(values)
  try {
    return await SupportTicket.findOneAndUpdate({ ...tenant, originKey }, { $setOnInsert: values }, { upsert: true, new: true })
  } catch (failure) {
    if (failure.code !== 11000) throw failure
    return SupportTicket.findOne({ ...tenant, originKey }).orFail()
  }
}

export async function customerSales(tenant, lead) {
  const opportunities = [{ opportunity: lead.opportunity }, ...lead.enquiries.map(row => ({ enquiryId: row._id, title: row.title, opportunity: row.opportunity }))]
  const completed = opportunities.filter(row => row.opportunity?.stage === 'Closed Won' && row.opportunity.sale?.quotationId)
  const quotes = await Quotation.find({ ...tenant, leadId: lead._id, _id: { $in: completed.map(row => row.opportunity.sale.quotationId) } })
    .select('productId productTitle enquiryId').lean()
  return completed.flatMap(row => {
    const { sale } = row.opportunity
    const quote = quotes.find(candidate => candidate._id.equals(sale.quotationId))
    return quote && quote.productId?.equals(sale.productId) &&
      String(quote.enquiryId || '') === String(row.enquiryId || '') ? [{
        enquiryId: row.enquiryId, enquiryTitle: row.title, productId: quote.productId, propertyName: quote.productTitle,
        quotationId: quote._id, saleCompletedAt: sale.completedAt
      }] : []
  })
}

export const latestSupportText = body => splitEmailReply(body).reply
export function suggestSupport(subject, body) {
  const text = subject + '\n' + latestSupportText(body)
  const rules = [
    ['Handover', /\b(handover|keys? collection|vehicle delivery)\b/i],
    ['Maintenance', /\b(warranty|repair|broken|defect|leak(?:ing)?|maintenance|not working)\b/i],
    ['Billing', /\b(refund|overcharg\w+|duplicate charge|incorrect invoice|billing issue)\b/i],
    ['Documentation', /\b(missing (?:document|deed)|title deed|registration certificate)\b/i],
    ['Complaint', /\b(complaint|escalat\w+|compensation)\b/i]
  ]
  const category = rules.find(([, regex]) => regex.test(text))?.[0] || 'General'
  const priority = /\b(unsafe|emergency|flooding|fire)\b/i.test(text) ? 'Urgent' : category === 'Complaint' ? 'High' : 'Normal'
  return { category, priority, intent: category === 'General' ? 'Needs review' : 'Support request',
    summary: latestSupportText(body).slice(0, 500), action: 'Verify the issue and check the linked records before responding.',
    response: 'Thank you for contacting us. We are reviewing your request and will share an update once we have more information.' }
}

export async function captureSupportGmail(tenant, mailbox, threadId, messages, allowNew, ownership) {
  const inbound = messages.filter(row => row.direction === 'Inbound' && !row.automated)
  const captured = new Map()
  const newlyCaptured = new Set()
  if (!inbound.length) return { captured, newlyCaptured, ambiguous: new Map(), imported: 0, review: 0 }
  const tickets = await SupportTicket.find({ ...tenant, mailbox, threadId }).sort('-createdAt')
  const ambiguous = new Map()
  let imported = 0
  let review = 0
  for (const mail of inbound.sort((a, b) => a.occurredAt - b.occurredAt)) {
    const owner = ownership.resolve(mail)
    const seen = await SupportMail.findOne({ ...tenant, mailbox, providerId: mail.providerId }).select('ticketId previousTicketId')
    const candidates = tickets.filter(ticket => ticket.customerEmail === mail.address && !ticket.reviewDismissed)
    if (owner.reason && (!seen || candidates.length)) {
      ambiguous.set(mail.providerId, owner.reason)
      continue
    }
    let ticket
    let directTicket
    let uncertainSupportReply
    const newIssue = /\b(?:new|separate|another|unrelated) (?:request|issue|problem|complaint)\b/i.test(latestSupportText(mail.body))
    if (candidates.length) {
      const { direct, referenced, latest } = ownership.parents(mail)
      directTicket = direct?.supportTicketId && candidates.find(row => row._id.equals(direct.supportTicketId))
      const parent = direct || referenced || (newIssue || candidates.length !== 1 ? null : latest)
      uncertainSupportReply = !parent && Boolean(latest?.supportTicketId)
      ticket = parent?.supportTicketId && candidates.find(row => row._id.equals(parent.supportTicketId))
      if (!ticket && !parent && candidates.length === 1 && candidates[0].nativeGmailThread) {
        const issue = suggestSupport(mail.subject, mail.body)
        if (!newIssue && (issue.category === 'General' || issue.category === candidates[0].category)) ticket = candidates[0]
      }
    }
    if (seen) {
      const prior = tickets.find(row => row._id.equals(seen.ticketId))
      if (prior?.customerEmail === mail.address && directTicket && !seen.ticketId.equals(directTicket._id) &&
          directTicket.leadId && (!prior.leadId || prior.leadId.equals(directTicket.leadId))) {
        const corrected = await SupportMail.updateOne({ ...tenant, _id: seen._id, ticketId: prior._id },
          { $set: { ticketId: directTicket._id, previousTicketId: prior._id } })
        if (corrected.modifiedCount) {
          await SupportTicket.updateOne({ ...tenant, _id: directTicket._id },
            { $push: { audit: auditSupport('Corrected Gmail reply association', null, mail.subject) } })
          imported++
          newlyCaptured.add(mail.providerId)
        }
        captured.set(mail.providerId, { ticket: directTicket, previousTicketId: prior._id })
      } else {
        captured.set(mail.providerId, { ticket: prior, previousTicketId: seen.previousTicketId })
      }
      continue
    }
    if (!ticket) {
      if (uncertainSupportReply) {
        ambiguous.set(mail.providerId, 'The reply could not be matched to one support ticket on this thread')
        continue
      }
      if (!allowNew) continue
      const suggested = suggestSupport(mail.subject, mail.body)
      const references = [mail.inReplyTo, ...(mail.references || [])].filter(Boolean)
      const quoted = references.length && await Message.exists({ ...tenant, providerMailbox: mailbox, threadId,
        quotationId: { $type: 'objectId' }, supportTicketId: null, deliveryStatus: { $in: ['Accepted', 'Delivered'] },
        $or: [{ outboundHeader: { $in: references } }, { gmailMessageId: { $in: references } }] })
      const supportLanguage = /\b(customer support|support request|post[- ]sales|help with my purchase)\b/i.test(mail.subject + '\n' + latestSupportText(mail.body))
      const salesLanguage = /\b(looking to buy|interested in (?:buying|purchasing|renting)|arrange a viewing|new quotation|test drive|available listings)\b/i.test(latestSupportText(mail.body))
      if ((suggested.category === 'General' || quoted) && !supportLanguage) continue
      const { reason, lead } = owner
      if (reason || candidates.length) {
        ambiguous.set(mail.providerId, reason || 'This customer already has a support ticket on this thread. Review whether this is a new issue.')
        continue
      }
      const sales = lead ? await customerSales(tenant, lead) : []
      const text = mail.subject + '\n' + latestSupportText(mail.body)
      const identified = sales.filter(sale => sale.propertyName && text.toLowerCase().includes(sale.propertyName.toLowerCase()))
      const sale = identified.length === 1 ? identified[0] : sales.length === 1 ? sales[0] : null
      const reviewPending = !sale || salesLanguage || suggested.category === 'General'
      ticket = await createSupportTicket(tenant, {
        leadId: lead?._id, ...(!reviewPending ? sale : {}), customerName: lead?.name || mail.senderName || mail.address,
        customerEmail: mail.address, subject: (mail.subject || 'Gmail support request').slice(0, 140),
        description: (latestSupportText(mail.body) || mail.subject || 'Gmail support request').slice(0, 3000),
        source: 'Email', category: suggested.category, priority: suggested.priority, reviewPending,
        nativeGmailThread: true, mailbox, threadId
      }, mailbox + ':' + threadId + ':' + mail.address)
      tickets.push(ticket)
    }
    try {
      const result = await SupportMail.updateOne({ ...tenant, mailbox, providerId: mail.providerId }, { $setOnInsert: {
        ticketId: ticket._id, mailbox, threadId, providerId: mail.providerId, sender: mail.address,
        subject: mail.subject, body: mail.body?.slice(0, 40000), replyHeader: mail.replyHeader,
        occurredAt: mail.occurredAt, attachments: mail.attachments
      } }, { upsert: true })
      if (result.upsertedCount) {
        if (ticket.reviewPending) review++
        else {
          imported++
          newlyCaptured.add(mail.providerId)
        }
        await SupportTicket.updateOne({ ...tenant, _id: ticket._id }, { $push: { audit: auditSupport('Gmail message received', null, mail.subject) } })
        if (ticket.assigneeId) await supportNotification(tenant, ticket, ticket.assigneeId, 'Support customer reply', mail.providerId, mail.occurredAt, new Date())
      }
    } catch (failure) { if (failure.code !== 11000) throw failure }
    captured.set(mail.providerId, { ticket })
  }
  return { captured, newlyCaptured, ambiguous, imported, review }
}

export async function supportNotification(tenant, ticket, employeeId, kind, milestone, due, now) {
  const key = { ...tenant, supportKey: [ticket._id, ticket.cycle || 0, employeeId, kind, milestone].join(':') }
  try {
    await Notification.updateOne(key, { $setOnInsert: { ...key, employeeId, kind,
      supportTicketId: ticket._id, startsAt: due, createdAt: now, updatedAt: now } }, { upsert: true, timestamps: false })
  } catch (failure) { if (failure.code !== 11000) throw failure }
}

export async function runSupportSla(now = new Date()) {
  const configs = new Map()
  const cursor = SupportTicket.find({ status: { $in: activeSupport }, reviewPending: { $ne: true }, resolutionDueAt: { $type: 'date' } }).lean().cursor()
  for await (const ticket of cursor) {
    const tenant = { organizationId: ticket.organizationId }
    const key = String(ticket.organizationId)
    if (!configs.has(key)) configs.set(key, await supportSettings(tenant))
    const config = configs.get(key)
    if (ticket.assigneeId) await supportNotification(tenant, ticket, ticket.assigneeId, 'Support assignment', 'assignment', ticket.resolutionDueAt, now)
    const milestones = [['response', !ticket.firstRespondedAt && ticket.responseDueAt], ['resolution', ticket.resolutionDueAt]]
    const near = milestones.filter(([, due]) => due && due > now && +due - +now <= config.reminderHours * 3600000)
    if (ticket.assigneeId) for (const [name, due] of near) {
      await supportNotification(tenant, ticket, ticket.assigneeId, 'Support SLA reminder', name, due, now)
    }
    const overdue = milestones.filter(([, due]) => due && due <= now)
    if (!overdue.length) continue
    const managers = await User.find({ ...tenant, role: { $in: slaManagers }, active: true }).select('_id').lean()
    const recipients = new Set([...managers.map(row => String(row._id)), ...(ticket.assigneeId ? [String(ticket.assigneeId)] : [])])
    for (const employeeId of recipients) for (const [name, due] of overdue) {
      await supportNotification(tenant, ticket, employeeId, 'Support escalation', name, due, now)
    }
  }
}
