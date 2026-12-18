import { setTimeout as wait } from 'node:timers/promises'
import { env } from '../config/env.js'
import { Message, SupportTicket } from '../models/index.js'
import { findRewrittenSentMessage, findSentGmailMessage, readGmailSentMetadata, sendGmail } from '../providers/gmail.js'
import { ProviderError } from '../providers/http.js'
import { gmailForTenant, gmailLiveEnabled, privateGmailOrganization } from './gmailConnection.js'
import { recordQuotationSent } from './quotationDocument.js'
import { gmailIdentity, gmailProviderRows } from './gmailIdentity.js'
import { notifyInbox } from './inboxEvents.js'

export function replyAnchor(message) {
  const value = message?.gmailMessageId || (message?.direction === 'Outbound'
    ? message.outboundHeader || (!message.replyParentId ? message.replyHeader : null)
    : message?.replyHeader)
  return /^<[^<>\s]+>$/.test(value || '') ? value : null
}

export const gmailVerificationDelay = 5 * 60_000
export function canRetryOutgoingGmail(row, now = Date.now()) {
  const attemptedAt = row.gmailSendAttemptAt || row.gmailStartedAt || row.createdAt
  const previouslyMissing = row.gmailMissingAt && row.gmailMissingAt >= attemptedAt
  return row.deliveryStatus === 'Failed' || (row.deliveryStatus === 'Unknown' &&
    (row.gmailVerification === 'Missing' || previouslyMissing) && now - attemptedAt >= gmailVerificationDelay)
}

const verificationDelays = [60_000, 2 * 60_000, 4 * 60_000]
const timeout = (value, fallback) => /^\d+$/.test(value || '')
  ? Math.min(60_000, Math.max(5000, Number(value))) : fallback
export const gmailSendTimeout = () => timeout(env.GMAIL_SEND_TIMEOUT_MS, 25_000)
export const nextGmailCheck = (now, checks) => verificationDelays[checks] == null
  ? null : new Date(now.getTime() + verificationDelays[checks])

export function gmailDeliveryFailure(error) {
  if (error.providerStatus) return 'Google rejected the request (HTTP ' + error.providerStatus + ').'
  if (error.providerFailure === 'UND_ERR_CONNECT_TIMEOUT') return 'Could not connect to Google. Try checking Gmail Sent again when the connection is available.'
  if (error.providerFailure) return 'Google request failed (' + error.providerFailure + ').'
  return error.status === 409 ? error.message : 'Gmail could not prepare or verify the send. Check the connection.'
}

export async function checkGmailDelivery(tenant, gmail, header, originalMailbox, { fresh = false, intent } = {}) {
  const mailbox = gmail.GOOGLE_MAILBOX_ADDRESS?.trim().toLowerCase()
  const recorded = await Message.findOne({ ...tenant, channel: 'Email', direction: 'Outbound',
    ...(originalMailbox ? { providerMailbox: originalMailbox } : {}),
    providerId: { $type: 'string' }, deliveryStatus: { $in: ['Accepted', 'Delivered'] }, gmailDuplicateOf: null,
    $or: [{ outboundHeader: header }, { gmailMessageId: header }]
  }).select('providerId threadId occurredAt providerMailbox gmailMessageId')
  const known = recorded && { id: recorded.providerId, threadId: recorded.threadId, sentAt: recorded.occurredAt, mailbox: recorded.providerMailbox, gmailMessageId: recorded.gmailMessageId }
  if (known && !fresh) return known
  if (!mailbox || (originalMailbox && originalMailbox !== mailbox)) {
    throw new ProviderError('Reconnect the original Gmail mailbox before recovering this email.', 409)
  }
  const maxWait = timeout(env.GMAIL_SENT_LOOKUP_TIMEOUT_MS, 15_000)
  const found = await findSentGmailMessage(gmail, header, undefined, maxWait) || known
  if (found) return found
  if (fresh || (intent?.attemptedAt && Date.now() - intent.attemptedAt >= gmailVerificationDelay)) {
    return findRewrittenSentMessage(gmail, intent || {}, maxWait)
  }
  return null
}

// Only retry a POST when Gmail explicitly rejected it for rate limiting.
export async function deliverGmail(gmail, recipient, body, original, attachment) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await sendGmail(gmail, recipient, body, { ...original, timeoutMs: gmailSendTimeout(), returnMetadata: true }, undefined, attachment)
    } catch (error) {
      const safe = error.providerStatus === 429 || error.providerFailure === 'UND_ERR_CONNECT_TIMEOUT'
      if (!safe || error.providerOperation === 'token exchange' || error.gmailSendUncertain || attempt === 2) throw error
      await wait(500 * 2 ** attempt)
    }
  }
}

export async function finishOutgoingGmail(tenant, row, { gmail, attachment, reconcileOnly = false, verifyFirst = false, freshVerification = false, replacement } = {}) {
  const now = new Date()
  let metadata
  let resent = false
  let checking = reconcileOnly || verifyFirst
  let failure
  let verification
  let attemptAt
  let originalFailure
  const checks = reconcileOnly ? (row.gmailChecks || 0) + 1 : 0
  let deliveryStatus = 'Unknown'
  try {
    gmail ||= await gmailForTenant(tenant)
    if (checking) {
      const intent = { recipient: row.recipients[0], body: row.body, subject: row.subject, threadId: row.threadId,
        attemptedAt: row.gmailSendAttemptAt || row.gmailStartedAt || row.createdAt, hasAttachment: Boolean(row.attachments?.length) }
      metadata = await checkGmailDelivery(tenant, gmail, row.outboundHeader, row.providerMailbox, { fresh: freshVerification, intent })
      verification = metadata ? 'Found' : 'Missing'
    }
    if (!metadata && !reconcileOnly) {
      if (gmail.GOOGLE_MAILBOX_ADDRESS?.trim().toLowerCase() !== row.providerMailbox) {
        throw new ProviderError('Reconnect the original Gmail mailbox before recovering this email.', 409)
      }
      if (row.threadId && !row.gmailCompose && !/^<[^<>\s]+>$/.test(row.replyParentId || row.replyHeader || '')) {
        throw new ProviderError('The original reply reference is unavailable. Check Gmail before composing again.', 409)
      }
      checking = false
      const beforeSend = async () => {
        const attempted = new Date()
        const saved = await Message.updateOne({ ...tenant, _id: row._id, deliveryStatus: 'Sending', gmailStartedAt: row.gmailStartedAt || null },
          { $set: { gmailSendAttemptAt: attempted }, $unset: { gmailMissingAt: 1 } })
        if (!saved.matchedCount) throw new ProviderError('The approved email is no longer claimed for sending.', 409)
        attemptAt = attempted
      }
      metadata = await deliverGmail(gmail, row.recipients[0], replacement?.body || row.body, {
        subject: replacement?.subject || row.subject, compose: row.gmailCompose ?? !(row.replyParentId || row.replyHeader), replyHeader: row.replyParentId || row.replyHeader,
        threadId: row.threadId, messageId: row.outboundHeader, beforeSend
      }, attachment)
      resent = true
    }
    if (metadata) deliveryStatus = 'Accepted'
    else failure = 'Gmail Sent was checked and no matching message was found.'
  } catch (error) {
    failure = gmailDeliveryFailure(error)
    if (attemptAt && !row.gmailOriginalFailure) originalFailure = failure
    if (checking) verification = 'Error'
    if (!checking && !error.gmailSendUncertain) deliveryStatus = 'Failed'
  }
  let identity
  if (metadata) {
    const existing = await gmailProviderRows(tenant, row.providerMailbox, metadata.id)
    const echo = existing.find(item => !item._id.equals(row._id))
    if (echo?.eventId === 'gmail:' + row.providerMailbox + ':' + metadata.id && echo.leadId.equals(row.leadId) &&
        echo.direction === 'Outbound' && echo.recipients.includes(row.recipients[0])) {
      await Message.updateOne({ ...tenant, _id: echo._id }, { $set: { gmailDuplicateOf: row._id }, $unset: { gmailIdentity: 1 } })
    } else if (echo) {
      // Existing records remain available for an administrator to review.
      failure = 'Gmail provider identity already belongs to another CRM record. Review before retrying.'
      verification = 'Error'
      deliveryStatus = 'Unknown'
      checking = true
      attemptAt = undefined
      metadata = null
    }
    if (metadata) identity = gmailIdentity(row.providerMailbox, metadata.id)
  }
  const patch = metadata ? { providerId: metadata.id, gmailIdentity: identity,
    ...(metadata.gmailMessageId ? { gmailMessageId: metadata.gmailMessageId, gmailMetadataNextAt: null } : { gmailMetadataNextAt: new Date(Date.now() + 120_000) }), ...(metadata.threadId ? { threadId: metadata.threadId } : {}),
    occurredAt: metadata.sentAt || now, ...(resent && replacement ? replacement : {}), gmailFailure: null, gmailNextCheckAt: null }
    : { gmailFailure: failure, gmailNextCheckAt: deliveryStatus === 'Unknown' ? nextGmailCheck(now, checks) : null }
  const updated = await Message.findOneAndUpdate({ ...tenant, _id: row._id, deliveryStatus: 'Sending' }, {
    $set: { deliveryStatus, gmailChecks: checks, ...patch,
      ...(attemptAt ? { gmailSendAttemptAt: attemptAt, gmailMissingAt: null } : {}),
      ...(checking && verification === 'Missing' ? { gmailMissingAt: new Date() } : {}),
      ...(originalFailure ? { gmailOriginalFailure: originalFailure } : {}),
      gmailVerification: deliveryStatus === 'Unknown' ? (checking ? verification : null) : verification,
      gmailVerifiedAt: verification ? new Date() : null },
    ...(metadata ? { $unset: { gmailIntentKey: 1 } } : {})
  }, { new: true }) || await Message.findOne({ ...tenant, _id: row._id }).orFail()
  await recordAcceptedGmail(tenant, updated)
  notifyInbox(tenant)
  return updated
}

export async function recordAcceptedGmail(tenant, updated) {
  if (updated.supportTicketId && updated.providerId && updated.deliveryStatus === 'Accepted') {
    const at = updated.occurredAt || new Date()
    await SupportTicket.updateOne({ ...tenant, _id: updated.supportTicketId, ...(updated.supportCycle > 0 ? { cycle: updated.supportCycle } : { cycle: { $in: [0, null] } }), firstRespondedAt: null },
      { $set: { firstRespondedAt: at } })
    await SupportTicket.updateOne({ ...tenant, _id: updated.supportTicketId, 'audit.detail': { $ne: updated.id } },
      { $push: { audit: { action: 'Gmail accepted email', at, actorId: updated.sentBy, detail: updated.id } } })
  }
  await advanceQuotationFromDelivery(tenant, updated)
}

async function advanceQuotationFromDelivery(tenant, message) {
  if (!message.quotationId || message.quotationStageCheckedAt || !message.providerId ||
      !['Accepted', 'Delivered'].includes(message.deliveryStatus)) return
  await recordQuotationSent(tenant, message)
  await Message.updateOne({ ...tenant, _id: message._id }, { $set: { quotationStageCheckedAt: new Date() } })
}

export async function reconcileOutgoingGmail(now = new Date()) {
  const privateOrganization = env.PUBLIC_DEMO === 'true' ? await privateGmailOrganization() : null
  if (env.PUBLIC_DEMO === 'true' ? !privateOrganization : !gmailLiveEnabled()) return
  const scope = privateOrganization ? { organizationId: privateOrganization._id } : {}
  const metadataPending = await Message.find({ ...scope, channel: 'Email', direction: 'Outbound', deliveryStatus: 'Accepted',
    providerId: { $type: 'string' }, gmailMessageId: null, gmailMetadataNextAt: { $lte: now }, gmailDuplicateOf: null
  }).sort('gmailMetadataNextAt').limit(5)
  for (const row of metadataPending) {
    const tenant = { organizationId: row.organizationId }
    const filter = { ...tenant, _id: row._id, providerId: row.providerId, gmailMetadataNextAt: row.gmailMetadataNextAt }
    const claimed = await Message.updateOne(filter, { $set: { gmailMetadataNextAt: new Date(+now + 5 * 60_000) } })
    if (!claimed.matchedCount) continue
    try {
      const gmail = await gmailForTenant(tenant)
      if (gmail.GOOGLE_MAILBOX_ADDRESS !== row.providerMailbox) continue
      const gmailMessageId = await readGmailSentMetadata(gmail, row.providerId)
      await Message.updateOne({ ...tenant, _id: row._id, providerId: row.providerId }, { $set: { gmailMessageId, gmailMetadataNextAt: null } })
    } catch (error) {
      console.warn('Gmail Message-ID lookup deferred', error.providerStatus || error.providerFailure || error.status || 'unknown')
    }
  }
  const accepted = await Message.find({ ...scope, quotationId: { $type: 'objectId' }, quotationStageCheckedAt: null, gmailNegotiationReply: { $ne: true },
    providerId: { $type: 'string' }, deliveryStatus: { $in: ['Accepted', 'Delivered'] } }).limit(20)
  for (const row of accepted) {
    const tenant = { organizationId: row.organizationId }
    await advanceQuotationFromDelivery(tenant, row)
    notifyInbox(tenant)
  }
  const stale = new Date(now.getTime() - gmailVerificationDelay)
  const rows = await Message.find({ ...scope, channel: 'Email', direction: 'Outbound', providerMailbox: { $type: 'string' },
    outboundHeader: { $type: 'string' }, $or: [
      { deliveryStatus: 'Unknown', gmailNextCheckAt: { $lte: now } },
      { deliveryStatus: 'Unknown', gmailNextCheckAt: { $exists: false }, updatedAt: { $lte: stale } },
      { deliveryStatus: 'Sending', gmailStartedAt: { $lte: stale } },
      { deliveryStatus: 'Sending', gmailStartedAt: { $exists: false }, updatedAt: { $lte: stale } }
    ] }).limit(20)
  for (const row of rows) {
    const tenant = { organizationId: row.organizationId }
    const claimed = await Message.findOneAndUpdate({ ...tenant, _id: row._id, deliveryStatus: row.deliveryStatus,
      updatedAt: row.updatedAt, gmailStartedAt: row.gmailStartedAt || null
    }, { $set: { deliveryStatus: 'Sending', gmailStartedAt: new Date(),
      gmailSendAttemptAt: row.gmailSendAttemptAt || row.gmailStartedAt || row.createdAt } }, { new: true })
    if (claimed) await finishOutgoingGmail(tenant, claimed, { reconcileOnly: true })
  }
}
