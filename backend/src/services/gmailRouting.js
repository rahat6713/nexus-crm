import { Lead, Message } from '../models/index.js'

export function gmailParents(rows, mailboxMessages) {
  const actual = new Map(mailboxMessages.filter(message => message.direction === 'Outbound' && message.replyHeader)
    .map(message => [message.providerId, message.replyHeader]))
  return incoming => {
    const preceding = rows.filter(row => row.recipients.includes(incoming.address) &&
      (!incoming.occurredAt || (row.occurredAt || row.createdAt) <= incoming.occurredAt))
    const matches = (row, header) => header &&
      [row.outboundHeader, row.gmailMessageId, actual.get(row.providerId)].includes(header)
    return {
      direct: preceding.find(row => matches(row, incoming.inReplyTo)),
      referenced: preceding.find(row => incoming.references?.some(header => matches(row, header))),
      latest: preceding[0]
    }
  }
}

export async function gmailThreadOwnership(tenant, mailbox, threadId, messages) {
  const participants = new Set(messages.map(row => row.address))
  const addresses = message => message.direction === 'Inbound' ? [message.address] :
    [...new Set([...(message.recipients || []), ...(message.cc || []), message.address].filter(email => email && email !== mailbox))]
  for (const message of messages) for (const email of addresses(message)) participants.add(email)
  const [leads, rows] = await Promise.all([
    Lead.find({ ...tenant, email: { $in: [...participants] } }),
    Message.find({ ...tenant, channel: 'Email', providerMailbox: mailbox, threadId,
      inboxArchivedAt: null, gmailDuplicateOf: null, simulated: false
    }).select('providerId leadId direction recipients occurredAt createdAt outboundHeader gmailMessageId supportTicketId gmailRelevant deliveryStatus')
      .sort({ occurredAt: -1, createdAt: -1 })
  ])
  const byEmail = new Map(leads.map(lead => [lead.email, lead]))
  const existing = new Map()
  const conflictingIds = new Set()
  for (const row of rows.filter(row => row.providerId)) {
    if (existing.has(row.providerId)) conflictingIds.add(row.providerId)
    else existing.set(row.providerId, row)
  }
  const parents = gmailParents(rows.filter(row => row.direction === 'Outbound' && ['Accepted', 'Delivered'].includes(row.deliveryStatus)), messages)
  return {
    parents,
    resolve(message) {
      if (conflictingIds.has(message.providerId)) return { reason: 'Conflicting stored Gmail provider IDs' }
      const contacts = addresses(message)
      const previous = existing.get(message.providerId)
      const priorParent = message.direction === 'Inbound' ? parents(message).direct : null
      if (contacts.length !== 1) {
        const anchored = contacts.map(address => byEmail.get(address)).find(lead => lead && previous?.leadId.equals(lead._id) && !lead.archivedAt)
        return anchored ? { lead: anchored, email: anchored.email, tracked: true } : { reason: 'Multiple external recipients' }
      }
      const [email] = contacts
      const lead = byEmail.get(email)
      if (lead?.archivedAt) return { reason: 'Customer is archived' }
      if ((previous && !previous.leadId.equals(lead?._id)) || (priorParent && !priorParent.leadId.equals(lead?._id))) {
        return { reason: 'Gmail ownership conflicts with the recorded customer' }
      }
      if (!lead && participants.size > 1) return { reason: 'Unrecognized participant in a shared Gmail thread' }
      return { lead, email, tracked: Boolean(lead && rows.some(row => row.leadId.equals(lead._id) && row.gmailRelevant)) }
    }
  }
}
