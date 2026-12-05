import { linkQuotationReply } from './negotiation.js'
import { recordGmailEnquiry } from './leadEnquiries.js'
import { GmailReview, GmailSyncSettings, Lead, Message, Organization } from '../models/index.js'
import { env } from '../config/env.js'
import { gmailThreadClient } from '../providers/gmail.js'
import { ProviderError } from '../providers/http.js'
import { gmailForTenant } from './gmailConnection.js'
import { classifyGmailThread, defaultGmailPolicy, gmailMessageExcluded } from './gmailPolicy.js'
import { withGmailLease } from './gmailSyncLease.js'
import { notifyInbox } from './inboxEvents.js'
import { findOrCreateEnquiryLead, saveMessage } from './intake.js'
import { gmailIdentity, gmailProviderRows } from './gmailIdentity.js'
import { recordAcceptedGmail } from './gmailDelivery.js'
import { gmailThreadOwnership } from './gmailRouting.js'
import { captureSupportGmail } from './supportWorkflow.js'

export async function gmailSettings(tenant) {
  const [org, existing] = await Promise.all([
    Organization.findById(tenant.organizationId).select('industry').lean(),
    GmailSyncSettings.findOne(tenant).select('-_id -organizationId -__v -createdAt -updatedAt').lean()
  ])
  return { ...defaultGmailPolicy(org?.industry), ...existing, industry: org?.industry }
}

const ignoredLabels = ['SPAM', 'TRASH', 'DRAFT']
const external = message => message.address && !ignoredLabels.some(label => message.labels.includes(label))
const gmailScope = (tenant, mailbox, legacy) => ({
  ...tenant, channel: 'Email', simulated: false,
  ...(legacy ? { $or: [{ providerMailbox: mailbox }, { providerMailbox: { $exists: false } }] } : { providerMailbox: mailbox })
})

async function persistGmailMessage(tenant, scope, mailbox, threadId, message, leadId, approve, ticket, previousTicketId) {
  const { providerId, sender, recipients, cc, direction, subject, replyHeader, inReplyTo, references, occurredAt, body, attachments } = message
  const eventId = 'gmail:' + mailbox + ':' + providerId
  const updates = {
    sender, recipients, cc, direction, subject, gmailMessageId: replyHeader, ...(replyHeader ? { gmailMetadataNextAt: null } : {}), replyParentId: inReplyTo, inReplyTo, references, occurredAt, body, attachments, threadId,
    providerMailbox: mailbox, gmailRelevant: true, gmailIdentity: gmailIdentity(mailbox, providerId),
    gmailLabels: message.labels, gmailAutomated: message.automated,
    ...((approve || message.labeled) ? { gmailExplicit: true } : {}),
    ...(direction === 'Inbound' ? { senderAddress: sender, replyHeader } : {}),
    ...(ticket ? { supportTicketId: ticket._id } : {})
  }
  const providerRows = await gmailProviderRows(tenant, mailbox, providerId, Boolean(scope.$or))
  if (providerRows.length > 1) return 'Conflicting stored Gmail provider IDs'
  let existing = providerRows[0] ||
    (direction === 'Outbound' && replyHeader && await Message.findOne({ ...scope, direction, outboundHeader: replyHeader, gmailDuplicateOf: null }))
  if (!existing && direction === 'Outbound' && occurredAt) {
    const candidates = await Message.find({ ...scope, leadId, direction, recipients: message.address, providerId: null,
      gmailSendAttemptAt: { $gte: new Date(+occurredAt - 10 * 60_000), $lte: new Date(+occurredAt + 60_000) },
      $and: [{ $or: [{ threadId }, { gmailCompose: true }] }],
      deliveryStatus: { $in: ['Sending', 'Unknown'] }
    }).limit(30)
    const normalize = value => String(value || '').replace(/\r\n/g, '\n').trim()
    const normalizeSubject = value => normalize(value).replace(/^re:\s*/i, '').slice(0, 96).toLowerCase()
    const matching = candidates.filter(row => normalizeSubject(row.subject) === normalizeSubject(subject) &&
      normalize(row.body) === normalize(body))
    if (matching.length > 1 || (matching.length === 1 && (attachments?.length || matching[0].attachments.length))) {
      return 'A possible matching Gmail send needs manual reconciliation'
    }
    if (matching.length === 1) existing = matching[0]
  }
  if (existing) {
    if (!existing.leadId.equals(leadId) || existing.direction !== direction ||
        (ticket && existing.supportTicketId && !existing.supportTicketId.equals(ticket._id) && !existing.supportTicketId.equals(previousTicketId))) {
      return 'Stored Gmail message belongs to a different CRM record'
    }
    if (existing.inboxArchivedAt) return 'duplicate'
    const accepted = direction === 'Outbound' ? { deliveryStatus: 'Accepted', gmailFailure: null, gmailNextCheckAt: null } : {}
    const approvedSend = direction === 'Outbound' && existing.outboundHeader
    const persisted = approvedSend ? {
      providerId, gmailIdentity: updates.gmailIdentity, providerMailbox: mailbox, threadId, occurredAt,
      ...(replyHeader ? { gmailMessageId: replyHeader, gmailMetadataNextAt: null } : {}),
      ...(inReplyTo && !existing.replyParentId ? { replyParentId: inReplyTo } : {}),
      gmailLabels: message.labels, gmailRelevant: true
    } : { ...updates, providerId }
    const row = await Message.findOneAndUpdate({ ...tenant, _id: existing.id, inboxArchivedAt: null }, {
      $set: { ...persisted, ...accepted }, ...(direction === 'Outbound' ? { $unset: { gmailIntentKey: 1 } } : {})
    }, { new: true })
    if (row && direction === 'Outbound' && !['Accepted', 'Delivered'].includes(existing.deliveryStatus)) await recordAcceptedGmail(tenant, row)
    return 'duplicate'
  }
  let saved
  try {
    saved = await saveMessage(tenant, { ...updates, providerId, eventId, leadId, channel: 'Email', simulated: false,
      deliveryStatus: direction === 'Inbound' ? 'Received' : 'Accepted' })
  } catch (error) {
    const concurrent = await Message.findOne({ ...tenant, gmailIdentity: updates.gmailIdentity })
    if (!concurrent) throw error
    return concurrent.leadId.equals(leadId) && concurrent.direction === direction ? 'duplicate' : 'Conflicting stored Gmail provider IDs'
  }
  if (!saved.leadId.equals(leadId)) return 'Stored Gmail message belongs to a different CRM record'
  return 'imported'
}

async function syncThread(tenant, client, settings, threadId, labelId, counts, approve = false, legacy = false) {
  const all = (await client.thread(threadId, labelId)).filter(external)
  const messages = all.filter(message => !gmailMessageExcluded(message, settings))
  counts.skipped += all.length - messages.length
  if (!messages.length) return
  const scope = gmailScope(tenant, client.mailbox, legacy)
  if (await Message.exists({ ...tenant, channel: 'Email', threadId, gmailConversationArchived: true,
    $or: [{ providerMailbox: client.mailbox }, { providerMailbox: { $exists: false } }]
  })) { counts.skipped += messages.length; return }
  const reviewScope = { ...tenant, mailbox: client.mailbox, threadId }
  const review = await GmailReview.findOne(reviewScope).select('status')
  if (!approve && review?.status === 'Ignored') { counts.skipped += messages.length; return }
  const queued = new Map()
  const queueReview = (message, reason) => {
    queued.set(message.providerId, { providerId: message.providerId, address: message.address, subject: message.subject,
      preview: message.body.slice(0, 350), occurredAt: message.occurredAt, reason })
  }
  const ownership = await gmailThreadOwnership(tenant, client.mailbox, threadId, messages)
  const support = await captureSupportGmail(tenant, client.mailbox, threadId, messages,
    settings.mode !== 'label' || approve || messages.some(message => message.labeled), ownership)
  counts.imported += support.imported
  counts.review += support.review
  const groups = new Map()
  const persist = async (message, leadId, ticket, previousTicketId) => {
    const result = await persistGmailMessage(tenant, scope, client.mailbox, threadId, message, leadId, approve, ticket, previousTicketId)
    if (result === 'imported') { if (!support.newlyCaptured.has(message.providerId)) counts.imported++; return true }
    if (result === 'duplicate') { counts.duplicates++; return true }
    queueReview(message, result)
    return false
  }
  for (const message of messages) {
    const { ticket, previousTicketId } = support.captured.get(message.providerId) || {}
    if (support.captured.has(message.providerId)) {
      if (ticket?.leadId && !ticket.reviewPending && !ticket.reviewDismissed &&
          await Lead.exists({ ...tenant, _id: ticket.leadId, email: message.address, archivedAt: null })) {
        await persist(message, ticket.leadId, ticket, previousTicketId)
      }
      continue
    }
    if (support.ambiguous.has(message.providerId)) {
      queueReview(message, support.ambiguous.get(message.providerId))
      continue
    }
    const owner = ownership.resolve(message)
    if (owner.reason) {
      queueReview(message, owner.reason)
      continue
    }
    const group = groups.get(owner.email) || { ...owner, messages: [] }
    group.messages.push(message)
    groups.set(owner.email, group)
  }

  for (const group of groups.values()) {
    const known = settings.matchExisting && group.lead && (group.lead.source !== 'Email' || group.lead.gmailGenerated === false ||
      ['Qualified', 'Converted'].includes(group.lead.status))
    const decision = approve ? 'import' : classifyGmailThread(group.messages, settings, { known: Boolean(known), tracked: group.tracked })
    if (decision === 'skip') { counts.skipped += group.messages.length; continue }
    const first = group.messages.find(message => message.direction === 'Inbound') || group.messages[0]
    if (decision === 'review') { queueReview(first); continue }
    const lead = group.lead || await findOrCreateEnquiryLead(tenant, { ...first, address: group.email, customer: first.senderName || group.email })
    const salesMessages = []
    for (const message of group.messages) {
      if (!await persist(message, lead._id)) continue
      if (message.direction === 'Inbound') {
        const row = await Message.findOne({ ...scope, providerId: message.providerId, gmailDuplicateOf: null })
        if (row?.supportTicketId || (row && (row.quotationId || await linkQuotationReply(tenant, row, lead)))) continue
      }
      salesMessages.push(message)
    }
    await recordGmailEnquiry(tenant, lead, client.mailbox, threadId, salesMessages, settings, approve)
  }
  if (queued.size) {
    const ordered = [...queued.values()].sort((a, b) => (+b.occurredAt || 0) - (+a.occurredAt || 0))
    const { providerId, ...summary } = ordered[0]
    const issues = ordered.filter(message => message.reason).slice(0, 25).map(({ preview, ...issue }) => issue)
    const change = issues.length ? { $set: { ...summary, reason: issues[0].reason, issues, status: 'Pending' } }
      : { $setOnInsert: summary }
    await GmailReview.updateOne(reviewScope, change, { upsert: true })
    counts.review++
  } else if (approve || counts.imported || counts.duplicates) {
    await GmailReview.updateOne(reviewScope, { $set: { status: 'Approved' }, $unset: { issues: 1, reason: 1 } })
  }
}

async function listThreadPages(client, query, label, pageToken, pageSize = 12) {
  const lanes = ['INBOX', 'SENT', ...(label ? [label.id] : [])]
  let cursor
  if (pageToken) {
    try { cursor = JSON.parse(Buffer.from(pageToken, 'base64url').toString('utf8')) }
    catch { throw new ProviderError('Start a fresh Gmail sync to continue', 400) }
    if (cursor?.query !== query || cursor?.mailbox !== client.mailbox || (cursor.pageSize || 12) !== pageSize ||
        !Array.isArray(cursor.pages) || cursor.pages.length !== lanes.length ||
        cursor.pages.some(value => value !== null && typeof value !== 'string')) {
      throw new ProviderError('Start a fresh Gmail sync to continue', 400)
    }
  }
  const responses = await Promise.allSettled(lanes.map((lane, index) => {
    const token = cursor?.pages[index]
    return token === null ? {} : client.list(query, token, lane, pageSize)
  }))
  const failed = responses.find(response => response.status === 'rejected')
  if (failed) throw failed.reason
  const results = responses.map(response => response.value)
  const pages = results.map(result => result.nextPageToken || null)
  return {
    threads: [...new Set(results.flatMap(result => (result.threads || []).map(thread => thread.id)))].map(id => ({ id })),
    nextPageToken: pages.some(Boolean) ? Buffer.from(JSON.stringify({ mailbox: client.mailbox, query, pages, pageSize })).toString('base64url') : null
  }
}

export async function createGmailSyncContext(tenant, historical = false, expectedMailbox) {
  const gmail = await gmailForTenant(tenant)
  if (expectedMailbox && gmail.GOOGLE_MAILBOX_ADDRESS?.trim().toLowerCase() !== expectedMailbox) {
    throw new ProviderError('The connected Gmail mailbox changed. Start a fresh sync.', 409)
  }
  const client = await gmailThreadClient(gmail, undefined, { attempts: historical ? 3 : 2 })
  const settings = await gmailSettings(tenant)
  return { tenant, client, settings, confirmConnection: gmail.assertCurrent, legacy: Boolean(gmail.legacy), counts: { imported: 0, skipped: 0, duplicates: 0, review: 0 } }
}

export async function syncGmailThreads(context, threads, labelId, approve = false) {
  const { tenant, client, settings, counts, legacy } = context
  for (let offset = 0; offset < threads.length; offset += 4) {
    if (context.confirmConnection) await context.confirmConnection()
    const batch = await Promise.allSettled(threads.slice(offset, offset + 4).map(async thread => {
      try { await syncThread(tenant, client, settings, thread.id, labelId, counts, approve, legacy) }
      catch (error) { if (error.providerOperation === 'threads' && error.providerStatus === 404) counts.skipped++; else throw error }
    }))
    const failed = batch.find(item => item.status === 'rejected')
    if (failed) throw failed.reason
  }
}

export async function gmailSyncLabel({ settings, client }) {
  return settings.label && (await client.labels()).find(item => item.name === settings.label)
}

function gmailLookbackQuery(settings) {
  const cutoff = Math.floor(Date.now() / 86400000 - settings.days) * 86400
  return ['after:' + cutoff, '-in:spam -in:trash -in:drafts',
    settings.mode === 'label' ? 'label:"' + settings.label + '"' : ''].filter(Boolean).join(' ')
}

export async function importOlderGmailPage(tenant, pageToken) {
  const gmail = await gmailForTenant(tenant)
  const mailbox = gmail.GOOGLE_MAILBOX_ADDRESS?.trim().toLowerCase()
  const result = await withGmailLease(tenant, mailbox, async () => {
    const context = await createGmailSyncContext(tenant, true, mailbox)
    const { client, settings, counts } = context
    try {
      const label = await gmailSyncLabel(context)
      if (settings.mode === 'label' && !label) throw new ProviderError('Create the configured Gmail label before importing', 409)
      const page = await listThreadPages(client, gmailLookbackQuery(settings), label, pageToken, 1)
      await syncGmailThreads(context, page.threads, label?.id)
      return { ...counts, nextPageToken: page.nextPageToken }
    } catch (error) {
      if (error.providerFailure) throw new ProviderError(`Gmail ${error.providerOperation} request failed (${error.providerFailure}). Retry this batch.`)
      if (pageToken && error.providerStatus === 400) throw new ProviderError('The older Gmail cursor expired. Start a new historical import.', 400)
      throw error
    }
  })
  if (!result) throw new ProviderError('Automatic Gmail sync is running. Try this historical batch again shortly.', 409)
  if (result.imported || result.review) notifyInbox(tenant)
  return result
}

async function syncGmailPage(context, pageToken, reviewId) {
  const { tenant, client, settings, counts } = context
  try {
    const label = await gmailSyncLabel(context)
    if (!reviewId && settings.mode === 'label' && !label) throw new ProviderError('Create the configured Gmail label before running a label-only sync', 409)
    const query = gmailLookbackQuery(settings)
    let result
    if (reviewId) {
      const review = await GmailReview.findOne({ ...tenant, _id: reviewId, mailbox: client.mailbox, status: 'Pending' })
      if (!review) throw new ProviderError('Review item not found', 404)
      result = { threads: [{ id: review.threadId }] }
    } else {
      result = await listThreadPages(client, query, label, pageToken)
      if (!pageToken) {
        const tracked = await Message.aggregate([
          { $match: { ...tenant, channel: 'Email', providerMailbox: client.mailbox, gmailRelevant: true, inboxArchivedAt: null, threadId: { $type: 'string' } } },
          { $sort: { occurredAt: -1, createdAt: -1 } },
          { $group: { _id: '$threadId', latest: { $first: '$occurredAt' } } },
          { $sort: { latest: -1 } }, { $limit: 12 }
        ])
        result.threads = [...new Set([...(result.threads || []).map(thread => thread.id), ...tracked.map(thread => thread._id)])].map(id => ({ id }))
      }
    }
    await syncGmailThreads(context, result.threads || [], label?.id, Boolean(reviewId))
    if (!reviewId) await GmailSyncSettings.updateOne(tenant, { $set: { lastSync: { ...counts, status: 'Success', at: new Date() } } }, { upsert: true })
    return { ...counts, nextPageToken: result.nextPageToken || null }
  } catch (error) {
    if (!reviewId) await GmailSyncSettings.updateOne(tenant, { $set: { lastSync: { ...counts, status: 'Failed', at: new Date() } } }, { upsert: true })
    throw error
  }
}

export async function syncRelevantGmail(tenant, pageToken, reviewId) {
  const gmail = await gmailForTenant(tenant)
  const mailbox = gmail.GOOGLE_MAILBOX_ADDRESS?.trim().toLowerCase()
  const result = await withGmailLease(tenant, mailbox, async () =>
    syncGmailPage(await createGmailSyncContext(tenant, false, mailbox), pageToken, reviewId))
  if (!result) throw new ProviderError('Gmail synchronization is already running. Try again shortly.', 409)
  if (result.imported || result.review || reviewId) notifyInbox(tenant)
  return result
}
