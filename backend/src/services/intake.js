import { z } from 'zod'
import { Lead, Message } from '../models/index.js'
import { ProviderError } from '../providers/http.js'
import { selectAssignee } from './assignment.js'

export async function saveMessage(tenant, event) {
  try {
    return await Message.findOneAndUpdate({ ...tenant, eventId: event.eventId }, {
      $setOnInsert: { ...tenant, ...event }
    }, { upsert: true, new: true, setDefaultsOnInsert: true })
  } catch (error) {
    if (error.code !== 11000) throw error
    return Message.findOne({ ...tenant, eventId: event.eventId }).orFail()
  }
}

export async function findOrCreateEnquiryLead(tenant, { channel, address, customer, body }) {
  const identity = channel === 'Email' ? { email: address } : { phone: address }
  const scope = { ...tenant, ...identity }
  const assigneeId = await selectAssignee(tenant.organizationId)
  let lead
  try {
    lead = await Lead.findOneAndUpdate(scope, {
      $setOnInsert: {
        name: customer.slice(0, 120), source: channel, status: assigneeId ? 'Assigned' : 'New',
        assigneeId, gmailGenerated: channel === 'Email', requirements: body.slice(0, 2000)
      }
    }, { upsert: true, new: true })
  } catch (error) {
    if (error.code !== 11000) throw error
    lead = await Lead.findOne(scope).orFail()
  }
  if (lead.archivedAt) throw new ProviderError('This contact belongs to an archived lead', 409)
  return lead
}

export async function captureEnquiry(tenant, event) {
  const { channel, address, customer, body, eventId, providerId, providerTime, threadId, subject, replyHeader, providerMailbox, attachments, simulated = false } = event
  const identity = channel === 'Email'
    ? { email: z.string().email().max(254).parse(address.toLowerCase()) }
    : { phone: z.string().regex(/^\+[1-9]\d{7,14}$/).parse(address.replace(/[ .()-]/g, '')) }
  const scope = { ...tenant, ...identity }
  const previous = await Message.findOne({ ...tenant, eventId })
  if (previous) {
    const matched = previous.channel === channel && previous.body === body && await Lead.exists({ ...scope, _id: previous.leadId })
    if (!matched) throw new ProviderError('This event ID is already used by another message', 409)
    return previous
  }
  const lead = await findOrCreateEnquiryLead(tenant, { ...event, address: identity.email || identity.phone })
  const message = await saveMessage(tenant, {
    eventId, channel, body, leadId: lead._id, direction: 'Inbound', simulated,
    providerId, providerTime, senderAddress: identity.email || identity.phone, providerMailbox, attachments, threadId, subject: subject?.slice(0, 300), replyHeader: replyHeader?.slice(0, 300),
    deliveryStatus: simulated ? 'Simulated' : 'Received'
  })
  if (!message.leadId.equals(lead._id) || message.channel !== channel || message.body !== body) {
    throw new ProviderError('This event ID is already used by another message', 409)
  }
  return message
}
