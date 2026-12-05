import { appointmentMessage } from './emailTemplates.js'
import { Appointment, Lead, Message } from '../models/index.js'
import { env } from '../config/env.js'
import { checkGmailDelivery, deliverGmail, gmailDeliveryFailure, gmailVerificationDelay, nextGmailCheck } from './gmailDelivery.js'
import { gmailForTenant, gmailLiveEnabled } from './gmailConnection.js'
import { gmailIdentity, gmailProviderRows } from './gmailIdentity.js'
import { notifyInbox } from './inboxEvents.js'

export const appointmentDraft = appointmentMessage

export function supersedeAppointmentEmails(item) {
  for (const job of item.emailJobs) if (['Pending', 'Failed'].includes(job.status)) job.status = 'Superseded'
}

export function queueAppointmentEmail(item, recipient, kind, body, organizationTimezone) {
  supersedeAppointmentEmails(item)
  const now = new Date()
  const draft = appointmentDraft(item, kind, organizationTimezone)
  item.emailJobs.push({ kind, recipient, status: 'Pending', dueAt: now, ...draft, ...(body ? { body } : {}) })
  const hours = item.emailOptions.reminderHours
  if (hours && kind !== 'Cancelled') {
    const dueAt = new Date(item.startsAt.getTime() - hours * 3600000)
    if (dueAt > now) item.emailJobs.push({
      kind: 'Reminder', recipient, status: 'Pending', dueAt, ...appointmentDraft(item, 'Reminder', organizationTimezone)
    })
  }
}

export function retryableAppointmentEmail(item, job, now = new Date()) {
  const eligible = job.kind === 'Cancelled' ? item.status === 'Cancelled' : item.status === 'Confirmed' && item.startsAt > now
  if (!eligible) return false
  if (job.status === 'Unknown') {
    return gmailLiveEnabled() && job.verification === 'Missing' && now.getTime() - (job.sendAttemptAt || job.startedAt || job.dueAt).getTime() >= gmailVerificationDelay
  }
  return job.status === 'Failed' || (job.status === 'Simulated' && gmailLiveEnabled())
}

async function recordAppointmentEmail(tenant, item, job, gmail, header, metadata, sentAt) {
  const mailbox = metadata.mailbox || gmail.GOOGLE_MAILBOX_ADDRESS.trim().toLowerCase()
  const matches = await gmailProviderRows(tenant, mailbox, metadata.id)
  if (matches.length > 1 || (matches.length === 1 && (!matches[0].leadId.equals(item.leadId) || matches[0].direction !== 'Outbound'))) {
    throw new Error('Conflicting Gmail message identity')
  }
  const identity = matches.length ? { ...tenant, _id: matches[0]._id } : { ...tenant, eventId: 'gmail:' + mailbox + ':' + metadata.id }
  const outgoing = {
    leadId: item.leadId, channel: 'Email', direction: 'Outbound', body: job.body, subject: job.subject,
    sender: mailbox, recipients: [job.recipient], occurredAt: sentAt, providerId: metadata.id,
    threadId: metadata.threadId, providerMailbox: mailbox, outboundHeader: header, gmailIdentity: gmailIdentity(mailbox, metadata.id),
    ...(metadata.gmailMessageId ? { gmailMessageId: metadata.gmailMessageId } : { gmailMetadataNextAt: new Date(Date.now() + 120_000) }),
    gmailRelevant: true, simulated: false, deliveryStatus: 'Accepted'
  }
  try {
    await Message.updateOne(identity, { $set: outgoing }, { upsert: true })
  } catch (error) {
    if (error.code !== 11000) throw error
    await Message.updateOne(identity, { $set: outgoing })
  }
}

const jobFilter = (item, job, status, extra = {}) => ({
  organizationId: item.organizationId, _id: item._id,
  emailJobs: { $elemMatch: { _id: job._id, status, ...extra } }
})
const headerFor = job => '<appointment-' + job.id + '@nexus-crm.invalid>'

export async function sendAppointmentEmails(now = new Date(), organizationId) {
  const scope = organizationId ? { organizationId } : {}
  const stale = new Date(now.getTime() - gmailVerificationDelay)
  const candidates = await Appointment.find({ ...scope, emailJobs: { $elemMatch: { $or: [
    { status: 'Pending', dueAt: { $lte: now } },
    ...(gmailLiveEnabled() ? [
      { status: 'Unknown', nextCheckAt: { $lte: now } },
      { status: 'Unknown', nextCheckAt: { $exists: false }, dueAt: { $lte: stale } },
      { status: 'Sending', $or: [{ startedAt: { $lte: stale } }, { startedAt: { $exists: false } }] }
    ] : [])
  ] } } }).limit(30)
  for (const item of candidates) {
    const tenant = { organizationId: item.organizationId }
    for (const job of item.emailJobs) {
      const reconcile = gmailLiveEnabled() && (
        (job.status === 'Sending' && (!job.startedAt || job.startedAt <= stale)) ||
        (job.status === 'Unknown' && (job.nextCheckAt ? job.nextCheckAt <= now
          : job.nextCheckAt === undefined && (job.startedAt || job.dueAt) <= stale))
      )
      if (!reconcile && (job.status !== 'Pending' || job.dueAt > now)) continue
      const claim = reconcile ? { startedAt: job.startedAt || null, checks: job.checks ?? null } : {}
      const claimed = await Appointment.findOneAndUpdate(jobFilter(item, job, job.status, claim), {
        $set: { 'emailJobs.$.status': 'Sending', 'emailJobs.$.startedAt': reconcile ? job.startedAt || job.dueAt : now,
          ...(reconcile ? { 'emailJobs.$.checks': (job.checks || 0) + 1,
            'emailJobs.$.sendAttemptAt': job.sendAttemptAt || job.startedAt || job.dueAt } : {}) }, $inc: { __v: 1 }
      }, { new: true })
      if (!claimed) continue

      let outcome
      let failure
      let sentAt
      let accepted = false
      let verification
      let providerMetadata
      let checking = reconcile || Boolean(job.verifyBeforeSend)
      const checks = reconcile ? (job.checks || 0) + 1 : 0
      try {
        if (!reconcile && (!claimed.emailOptions?.approved || (job.kind === 'Cancelled' ? claimed.status !== 'Cancelled' :
          claimed.status !== 'Confirmed' || !claimed.active || claimed.startsAt <= now))) outcome = 'Superseded'
        else if (gmailLiveEnabled()) {
          const gmail = await gmailForTenant(tenant)
          const header = headerFor(job)
          let metadata = checking ? await checkGmailDelivery(tenant, gmail, header, job.attemptedMailbox, {
            fresh: !reconcile, intent: { recipient: job.recipient, subject: job.subject, body: job.body, attemptedAt: job.sendAttemptAt || job.startedAt || job.dueAt }
          }) : null
          if (checking) verification = metadata ? 'Found' : 'Missing'
          if (!metadata && !reconcile) {
            checking = false
            let version = claimed.__v
            const beforeSend = async () => {
              const recipientMatches = await Lead.exists({ ...tenant, _id: claimed.leadId, archivedAt: null, email: job.recipient })
              const gate = recipientMatches && await Appointment.updateOne({
                ...jobFilter(claimed, job, 'Sending'), __v: version, 'emailOptions.approved': true,
                ...(job.kind === 'Cancelled' ? { status: 'Cancelled' } : { status: 'Confirmed', active: true, startsAt: { $gt: new Date() } })
              }, {
                $set: { 'emailJobs.$.attemptedMailbox': gmail.GOOGLE_MAILBOX_ADDRESS.trim().toLowerCase(), 'emailJobs.$.sendAttemptAt': new Date() },
                $inc: { __v: 1 }
              })
              if (!gate?.matchedCount) {
                const error = new Error('The appointment or approved recipient changed before sending')
                error.appointmentSuperseded = true
                throw error
              }
              version++
            }
            metadata = await deliverGmail(gmail, job.recipient, job.body, { compose: true, subject: job.subject, messageId: header, beforeSend })
          }
          if (metadata) {
            accepted = true
            providerMetadata = metadata
            sentAt = metadata.sentAt || new Date()
            await recordAppointmentEmail(tenant, item, job, gmail, header, metadata, sentAt)
            outcome = 'Sent'
          } else if (!outcome) {
            outcome = 'Unknown'
            failure = 'Gmail Sent was checked and no matching message was found.'
          }
        } else if ((env.EMAIL_PROVIDER || 'mock') === 'mock') outcome = 'Simulated'
        else {
          outcome = 'Failed'
          failure = 'Gmail sending is disabled in this environment.'
        }
      } catch (error) {
        outcome = error.appointmentSuperseded ? 'Superseded' : accepted || checking || error.gmailSendUncertain ? 'Unknown' : 'Failed'
        failure = accepted ? 'Gmail accepted the email, but recording it failed.' : gmailDeliveryFailure(error)
        if (checking) verification = 'Error'
      }
      await Appointment.updateOne(jobFilter(item, job, 'Sending', reconcile ? { checks } : {}), {
        $set: { 'emailJobs.$.status': outcome, 'emailJobs.$.checks': checks,
          'emailJobs.$.verification': outcome === 'Unknown' && !checking ? null : verification || null,
          'emailJobs.$.nextCheckAt': outcome === 'Unknown' ? nextGmailCheck(new Date(Math.max(now.getTime(), Date.now())), checks) : null,
          ...(sentAt ? { 'emailJobs.$.sentAt': sentAt } : {}),
          ...(providerMetadata?.id ? { 'emailJobs.$.providerId': providerMetadata.id } : {}),
          ...(providerMetadata?.gmailMessageId ? { 'emailJobs.$.gmailMessageId': providerMetadata.gmailMessageId } : {}), ...(failure ? { 'emailJobs.$.failure': failure } : {}) },
        ...(outcome === 'Sent' ? { $unset: { 'emailJobs.$.verifyBeforeSend': '', 'emailJobs.$.failure': '' } } : {}),
        $inc: { __v: 1 }
      })
      notifyInbox(tenant)
    }
  }
}
