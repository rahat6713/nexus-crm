import { Appointment, Lead, Message, Quotation, SupportTicket } from '../models/index.js'
import { conversationKey } from './inboxConversations.js'
import { gmailSettings } from './gmailSync.js'
import { classifyGmailThread, gmailMessageExcluded } from './gmailPolicy.js'

const activeGmail = tenant => ({ ...tenant, channel: 'Email', simulated: false, inboxArchivedAt: null })
const byKeys = keys => ({ $in: [conversationKey, { $literal: keys }] })
const established = lead => lead && (
  (lead.source !== 'Email' && lead.gmailGenerated !== true) || lead.gmailGenerated === false ||
  ['Qualified', 'Converted'].includes(lead.status)
)
const dto = message => ({ ...message, labels: message.gmailLabels, automated: message.gmailAutomated })

async function candidates(tenant, keys) {
  const settings = await gmailSettings(tenant)
  const records = await Message.aggregate([
    { $match: { ...activeGmail(tenant), $expr: byKeys(keys) } },
    { $sort: { createdAt: -1, _id: -1 } }, { $set: { conversation: conversationKey } },
    { $project: { conversation: 1, leadId: 1, subject: 1, body: 1, sender: 1, senderAddress: 1, eventId: 1,
      gmailRelevant: 1, gmailExplicit: 1, gmailLabels: 1, gmailAutomated: 1, direction: 1, createdAt: 1 } }
  ])
  const leadIds = [...new Set(records.map(record => String(record.leadId)))]
  const linked = { ...tenant, leadId: { $in: leadIds } }
  const [leads, appointments, quotations, tickets] = await Promise.all([
    Lead.find({ ...tenant, _id: { $in: leadIds } }).select('name status source gmailGenerated').lean(),
    Appointment.find(linked).distinct('leadId'),
    Quotation.find(linked).distinct('leadId'),
    SupportTicket.find(linked).distinct('leadId')
  ])
  const protectedLeadIds = new Set([...appointments, ...quotations, ...tickets].map(String))
  const leadMap = new Map(leads.map(lead => [String(lead._id), lead]))
  const groups = new Map(keys.map(key => [key, []]))
  for (const record of records) groups.get(record.conversation).push(record)
  const result = []
  for (const [conversation, messages] of groups) {
    if (!messages.length) continue
    const normalized = messages.map(dto)
    const known = messages.some(message => established(leadMap.get(String(message.leadId))))
    const hasProtectedActivity = messages.some(message => message.gmailExplicit || message.eventId?.startsWith('out:') || protectedLeadIds.has(String(message.leadId)))
    const relevance = classifyGmailThread(normalized, { ...settings, mode: 'conservative', matchExisting: true }, { known })
    const explicitlyIrrelevant = normalized.every(message => gmailMessageExcluded(message, settings))
    const unaffiliatedOlderImport = !known && messages.every(message => !message.gmailRelevant && message.direction === 'Inbound')
    if (hasProtectedActivity || relevance !== 'skip' || (!explicitlyIrrelevant && !unaffiliatedOlderImport)) continue
    const latest = messages[0]
    result.push({
      _id: conversation, subject: latest.subject, body: latest.body, sender: latest.sender, senderAddress: latest.senderAddress,
      leadId: leadMap.get(String(latest.leadId)), messageCount: messages.length, ids: messages.map(message => message._id)
    })
  }
  return result
}

export async function previewGmailCleanup(tenant, page) {
  const pageSize = 25
  const [result] = await Message.aggregate([
    { $match: activeGmail(tenant) }, { $group: { _id: conversationKey, latest: { $max: '$createdAt' } } },
    { $sort: { latest: -1, _id: 1 } }, { $facet: {
      rows: [{ $skip: (page - 1) * pageSize }, { $limit: pageSize }], count: [{ $count: 'total' }]
    } }
  ])
  const data = (await candidates(tenant, result.rows.map(row => row._id))).map(({ ids, ...preview }) => preview)
  return { data, page, pageSize, total: result.count[0]?.total || 0 }
}

export async function archiveGmailConversations(tenant, keys) {
  const eligible = await candidates(tenant, [...new Set(keys)])
  const result = await Message.updateMany({
    ...activeGmail(tenant), _id: { $in: eligible.flatMap(item => item.ids) }
  }, { $set: { inboxArchivedAt: new Date(), gmailConversationArchived: true } })
  return { archived: result.modifiedCount, conversations: eligible.length, leadsArchived: 0 }
}
