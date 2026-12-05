import { findQuotationReply } from './negotiation.js'
import { emailActivity } from './emailActivity.js'
import { Lead, Message } from '../models/index.js'

export const conversationKey = {
  $cond: [
    { $and: [{ $eq: ['$channel', 'Email'] }, { $ne: [{ $ifNull: ['$threadId', ''] }, ''] }] },
    { $concat: ['gmail:', { $ifNull: ['$providerMailbox', ''] }, ':', '$threadId'] },
    { $concat: ['$channel', ':', { $toString: '$leadId' }] }
  ]
}
const time = { $ifNull: ['$occurredAt', '$createdAt'] }

async function scope(req) {
  const leads = await Lead.find({
    ...req.tenant, archivedAt: null,
    ...(req.user.role === 'salesperson' ? { assigneeId: req.user._id } : {})
  }).distinct('_id')
  return { ...req.tenant, leadId: { $in: leads }, inboxArchivedAt: null, gmailDuplicateOf: null }
}

export async function listConversations(req, { page, channel, tab, search }) {
  const filter = await scope(req)
  if (channel) filter.channel = channel
  const pipeline = [{ $match: filter }, { $set: { sortTime: time } }, { $sort: { sortTime: -1, _id: -1 } }]
  const searchExpr = search && new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
  let matchingLeads = []
  if (searchExpr) {
    matchingLeads = await Lead.find({ ...req.tenant, _id: filter.leadId, $or: [{ name: searchExpr }, { email: searchExpr }] }).distinct('_id')
  }
  pipeline.push({ $group: {
    _id: conversationKey, leadId: { $first: '$leadId' }, channel: { $first: '$channel' },
    threadId: { $first: '$threadId' }, providerMailbox: { $first: '$providerMailbox' },
    subject: { $first: '$subject' }, preview: { $first: { $substrCP: ['$body', 0, 200] } },
    outgoing: { $max: { $cond: [{ $eq: ['$direction', 'Outbound'] },
      { at: '$sortTime', status: '$deliveryStatus' }, null] } },
    latest: { $first: '$sortTime' }, directions: { $addToSet: '$direction' },
    unread: { $sum: { $cond: [{ $and: [
      { $eq: ['$direction', 'Inbound'] }, { $not: [{ $in: [req.user._id, { $ifNull: ['$readBy', []] }] }] }
    ] }, 1, 0] } },
    ...(searchExpr ? { hit: { $max: { $or: [
      { $in: ['$leadId', matchingLeads] },
      ...['sender', 'senderAddress', 'subject'].map(field => ({ $regexMatch: { input: { $ifNull: ['$' + field, ''] }, regex: searchExpr } }))
    ] } } } : {})
  } })
  const grouped = {}
  if (tab !== 'all') grouped.directions = tab === 'sent' ? 'Outbound' : 'Inbound'
  if (searchExpr) grouped.hit = true
  const pageSize = 20
  pipeline.push({ $match: grouped }, { $sort: { latest: -1, _id: 1 } }, { $facet: {
    rows: [{ $skip: (page - 1) * pageSize }, { $limit: pageSize }],
    count: [{ $count: 'total' }]
  } })
  const [result] = await Message.aggregate(pipeline)
  const data = await Message.populate(result.rows, { path: 'leadId', model: Lead, match: req.tenant, select: 'name email phone status' })
  return { data, total: result.count[0]?.total || 0, page, pageSize }
}

export async function conversationDetails(req, conversation, page) {
  const filter = { ...await scope(req), $expr: { $eq: [conversationKey, { $literal: conversation }] } }
  const pageSize = 50
  const [data, total] = await Promise.all([
    Message.aggregate([
      { $match: filter }, { $set: { sortTime: time } }, { $sort: { sortTime: -1, _id: -1 } },
      { $skip: (page - 1) * pageSize }, { $limit: pageSize },
      { $unset: ['readBy'] }
    ]),
    Message.countDocuments(filter)
  ])
  const eligible = data.filter(message => message.direction === 'Inbound' && message.channel === 'Email' &&
    !message.simulated && !message.supportTicketId && !message.gmailAutomated)
  const leads = eligible.length ? await Lead.find({ ...req.tenant, _id: { $in: eligible.map(message => message.leadId) } })
    .select('email').lean() : []
  const byId = new Map(leads.map(lead => [String(lead._id), lead]))
  const reviewed = new Map()
  for (let offset = 0; offset < eligible.length; offset += 5) {
    await Promise.all(eligible.slice(offset, offset + 5).map(async message => {
      const lead = byId.get(String(message.leadId))
      const quote = lead ? await findQuotationReply(req.tenant, message, lead) : null
      if (quote) reviewed.set(String(message._id), quote._id)
    }))
  }
  return { data: data.reverse().map(message => {
    const activity = emailActivity(req.user.role, message)
    const quotationReplyId = reviewed.get(String(message._id))
    return { ...activity, ...(quotationReplyId ? { quotationReplyId } : {}) }
  }), total, page, pageSize }
}

export async function markConversationRead(req, conversation) {
  await Message.updateMany({
    ...await scope(req), direction: 'Inbound', $expr: { $eq: [conversationKey, { $literal: conversation }] }
  }, { $addToSet: { readBy: req.user._id } })
}
