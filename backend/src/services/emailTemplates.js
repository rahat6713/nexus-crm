import { Appointment, Message, Organization, Quotation } from '../models/index.js'
import { quotationReference } from './quotationDocument.js'

export const emailGreeting = name => name?.trim() ? 'Hello ' + name.trim() + ',' : 'Hello,'
const lines = items => items.filter(Boolean).join('\n\n')

export function appointmentMessage(item, kind, organizationTimezone) {
  const title = item.productTitle?.trim()
  const appointment = item.kind?.trim().toLowerCase() || 'appointment'
  const label = 'Your ' + appointment + (title ? ' for ' + title : '')
  const action = { Confirmed: 'has been confirmed', Rescheduled: 'has been rescheduled',
    Cancelled: 'has been cancelled', Reminder: 'is coming up' }[kind]
  const timezone = item.timezone || organizationTimezone || 'UTC'
  const when = item.startsAt && new Intl.DateTimeFormat('en-AE', { dateStyle: 'full', timeStyle: 'short', timeZone: timezone }).format(item.startsAt)
  return {
    subject: [item.kind || 'Appointment', title, kind].filter(Boolean).join(' · ').slice(0, 100),
    body: lines([emailGreeting(item.customerName), label + ' ' + action + '.',
      [when && (kind === 'Cancelled' ? 'Previous date and time: ' : 'Date and time: ') + when + ' (' + timezone + ').',
        item.location && 'Location: ' + item.location + '.'].filter(Boolean).join(' ')])
  }
}

export function supportMessage(ticket, kind, reference) {
  const text = {
    Acknowledgement: 'We received your request and will review the details.',
    'Progress update': 'We are following up on your request. Please share any additional details that could help.',
    'Resolution confirmation': 'Please let us know if the issue persists or you have any questions.',
    'Satisfaction follow-up': 'We would appreciate your feedback on how your request was handled.'
  }
  const details = [reference, ticket.subject, ticket.propertyName].filter(Boolean).join(' · ')
  const customerResolution = ['Resolution confirmation', 'Satisfaction follow-up'].includes(kind) && ticket.customerResolution
  return lines([emailGreeting(ticket.customerName), details, text[kind],
    customerResolution && 'Resolution summary\n' + customerResolution])
}

export async function contextualInboxDraft(tenant, lead, kind, threadId, mailbox) {
  const greeting = emailGreeting(lead.name)
  if (kind === 'viewing') {
    const scheduled = await Appointment.find({ ...tenant, leadId: lead._id, active: true, status: 'Confirmed',
      startsAt: { $gte: new Date() } }).limit(2).lean()
    if (scheduled.length !== 1) return lines([greeting, 'Please share a convenient time for an appointment.'])
    const [item] = scheduled
    const org = item.timezone ? null : await Organization.findById(tenant.organizationId).select('timezone').lean()
    return appointmentMessage(item, 'Reminder', org?.timezone).body
  }
  const sent = await Message.find({ ...tenant, leadId: lead._id, channel: 'Email', direction: 'Outbound',
    providerId: { $type: 'string' }, quotationId: { $type: 'objectId' }, supportTicketId: null, gmailNegotiationReply: { $ne: true },
    deliveryStatus: { $in: ['Accepted', 'Delivered'] }, inboxArchivedAt: null, gmailDuplicateOf: null,
    ...(threadId ? { threadId, providerMailbox: mailbox } : {}) }).distinct('quotationId')
  const quotes = sent.length ? await Quotation.find({ ...tenant, leadId: lead._id, _id: { $in: sent }, status: 'Approved' }).limit(2).lean() : []
  if (quotes.length !== 1) return lines([greeting, 'Please let me know if you have questions about your quotation or would like to discuss your requirements.'])
  const [quote] = quotes
  return lines([greeting, 'I am following up on quotation ' + quotationReference(quote) +
    (quote.productTitle ? ' for ' + quote.productTitle : '') + '.', 'Please let me know if you have any questions.'])
}
