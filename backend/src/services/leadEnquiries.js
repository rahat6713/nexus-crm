import { Types } from 'mongoose'
import { Lead, Message } from '../models/index.js'
import { classifyGmailThread, gmailMessageExcluded } from './gmailPolicy.js'
import { splitEmailReply } from '../../../shared/emailReply.mjs'

export function extractRequirements(text) {
  const result = {}
  const budget = text.match(/(?:\bAED\s*([\d,]+(?:\.\d+)?)|([\d,]+(?:\.\d+)?)\s*AED\b)\s*(million|m|k|thousand)?\b/i)
  if (budget) {
    const amount = Number((budget[1] || budget[2]).replaceAll(',', '')) * (/^m/i.test(budget[3] || '') ? 1000000 : /^(k|thousand)/i.test(budget[3] || '') ? 1000 : 1)
    if (Number.isFinite(amount) && amount > 0 && amount <= Number.MAX_SAFE_INTEGER / 100) result.budget = amount
  }
  const bedrooms = text.match(/\b(\d{1,2})[ -]*(?:bedrooms?|bhk|bed)\b/i)
  if (bedrooms) result.bedrooms = Number(bedrooms[1])
  const type = text.match(/\b(apartment|villa|townhouse|studio|penthouse)\b/i)
  if (type) result.propertyType = type[1].toLowerCase()
  const location = text.match(/\b(Dubai Marina|Downtown Dubai|Arabian Ranches|Dubai|Abu Dhabi|Sharjah)\b/i)
  if (location) result.location = location[1]
  if (/\b(rent|rental|renting|lease|leasing)\b/i.test(text)) result.intent = 'Rent'
  else if (/\b(buy|purchase|purchasing|buying)\b/i.test(text)) result.intent = 'Purchase'
  return result
}

function enquiryText(message) {
  return [message.subject, splitEmailReply(message.body).reply].filter(Boolean).join('\n')
}

export function propertyEnquiryEvidence(message) {
  if (message.direction !== 'Inbound' || message.simulated || message.gmailAutomated || message.automated || message.supportTicketId) return null
  const text = enquiryText(message)
  const requirements = extractRequirements(text)
  if (!requirements.propertyType || !requirements.location || (!requirements.intent && requirements.budget == null)) return null
  const separate = /\b(?:new|separate|different|another|additional|also looking for)\s+(?:(?:\d{1,2}[- ](?:bedrooms?|bhk|bed))\s+)?(?:enquir\w+|inquir\w+|apartment|villa|townhouse|studio|penthouse|property|purchase|rental|investment)\b/i.test(text)
  const request = /\b(interested in|looking for|would like to|would prefer|please (?:send|share)|could you (?:send|share)|(?:property|apartment|villa) (?:enquiry|inquiry))\b/i.test(text)
  const priorContext = /\b(?:QT-\d{8}-[0-9A-F]{10}|counteroffer|following up|follow-up|still interested|revised quotation|i accept|i agree to|my (?:current |existing )?(?:reservation|booking)|warranty|handover|repair|refund)\b/i.test(text)
  if (!request || (priorContext && !separate)) return null
  const hasParent = Boolean(message.inReplyTo || message.replyParentId || message.references?.length || /^\s*(?:re|fw|fwd)\s*:/i.test(message.subject || ''))
  return { requirements, separate, fresh: separate || !hasParent }
}

const threadKeyFor = (mailbox, threadId) => 'gmail:' + mailbox + ':' + threadId

async function messageEnquiries(tenant, lead, mailbox, messages) {
  const ids = messages.map(message => message.providerId).filter(Boolean)
  if (!ids.length) return new Map()
  const rows = await Message.find({ ...tenant, leadId: lead._id, providerMailbox: mailbox, providerId: { $in: ids },
    channel: 'Email', direction: 'Inbound', gmailDuplicateOf: null, inboxArchivedAt: null }).select('providerId enquiryId opportunityId').lean()
  return new Map(rows.map(row => [row.providerId, row]))
}

async function replyEnquiry(tenant, lead, mailbox, threadId, message) {
  const direct = message.inReplyTo || message.replyParentId
  const headers = [...new Set([direct, ...(message.references || []).slice().reverse()].filter(Boolean))]
  if (!headers.length) return null
  const earlier = await Message.find({ ...tenant, leadId: lead._id, providerMailbox: mailbox, threadId,
    channel: 'Email', gmailDuplicateOf: null, inboxArchivedAt: null, enquiryId: { $type: 'objectId' },
    $or: [{ gmailMessageId: { $in: headers } }, { outboundHeader: { $in: headers } },
      { direction: 'Inbound', replyHeader: { $in: headers } }]
  }).select('enquiryId direction gmailMessageId outboundHeader replyHeader').lean()
  for (const header of headers) {
    const parent = earlier.find(row => [row.gmailMessageId, row.outboundHeader, row.direction === 'Inbound' ? row.replyHeader : null].includes(header))
    const enquiry = parent && lead.enquiries.id(parent.enquiryId)
    if (enquiry) return enquiry
  }
  return null
}

async function linkEnquiry(tenant, lead, mailbox, threadId, message, enquiry) {
  if (!message.providerId) return
  await Message.updateOne({ ...tenant, leadId: lead._id, providerMailbox: mailbox, threadId, providerId: message.providerId,
    channel: 'Email', direction: 'Inbound', simulated: false, gmailDuplicateOf: null, inboxArchivedAt: null,
    supportTicketId: null, quotationId: null, $or: [{ enquiryId: null }, { enquiryId: enquiry._id }]
  }, { $set: { enquiryId: enquiry._id, ...(enquiry.opportunity?.stage ? { opportunityId: enquiry._id } : {}) } })
}

export async function recordGmailEnquiry(tenant, customer, mailbox, threadId, messages, settings, approved) {
  const inbound = messages.filter(message => message.direction === 'Inbound' &&
    !message.supportTicketId && !message.quotationId && !message.simulated && !message.gmailAutomated &&
    !gmailMessageExcluded(message, settings))
  if (!inbound.length) return
  const leadFilter = { ...tenant, _id: customer._id, archivedAt: null }
  let lead = await Lead.findOne(leadFilter)
  if (!lead) return
  const threadKey = threadKeyFor(mailbox, threadId)
  const linked = await messageEnquiries(tenant, lead, mailbox, inbound)
  for (const message of inbound.sort((a, b) => Number(a.occurredAt || 0) - Number(b.occurredAt || 0))) {
    const property = propertyEnquiryEvidence(message)
    const canRecord = classifyGmailThread([message], { ...settings, mode: 'conservative' }) === 'import' ||
      message.labeled || approved || (property?.fresh && settings.industry !== 'automotive')
    const separateKey = property?.separate && message.providerId ? threadKey + ':requirement:' + message.providerId : null
    const threadEnquiries = lead.enquiries.filter(item => item.sourceKey === threadKey || item.sourceKey?.startsWith(threadKey + ':requirement:'))
    let enquiry = lead.enquiries.id(linked.get(message.providerId)?.enquiryId)
    if (!enquiry && separateKey) enquiry = threadEnquiries.find(item => item.sourceKey === separateKey)
    if (!enquiry && !separateKey) enquiry = await replyEnquiry(tenant, lead, mailbox, threadId, message) ||
      (threadEnquiries.length === 1 ? threadEnquiries[0] : null)
    if (!enquiry) {
      if (!canRecord || (!separateKey && threadEnquiries.length)) continue
      const sourceKey = separateKey || threadKey
      const title = message.subject?.slice(0, 120) || 'Gmail enquiry'
      const text = enquiryText(message)
      const requirements = property?.requirements || extractRequirements(text)
      const createdAt = message.occurredAt || new Date()
      const item = { _id: new Types.ObjectId(), title, requirements: text.slice(0, 2000), ...requirements,
        sourceKey, status: 'New', createdAt
      }
      lead = await Lead.findOneAndUpdate({ ...leadFilter, 'enquiries.sourceKey': { $ne: sourceKey } },
        { $push: { enquiries: item } }, { new: true }) || await Lead.findOne(leadFilter)
      enquiry = lead?.enquiries.find(row => row.sourceKey === sourceKey)
    }
    if (!lead) return
    if (enquiry) {
      await linkEnquiry(tenant, lead, mailbox, threadId, message, enquiry)
      if (canRecord && message.senderName && message.address === lead.email && lead.name === lead.email) {
        await Lead.updateOne({ ...leadFilter, name: lead.email }, { $set: { name: message.senderName } })
      }
    }
  }
}

