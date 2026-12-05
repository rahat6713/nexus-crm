import { attachmentPartPattern, attachmentUpload, documentTypes, sendAttachment, validateAttachment } from '../services/emailAttachments.js'
import { gmailForTenant } from '../services/gmailConnection.js'
import { readGmailAttachment } from '../providers/gmail.js'
import mongoose from 'mongoose'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { DocumentationFile, Lead, Message, Product, ReservationWorkflow } from '../models/index.js'
import { ProviderError } from '../providers/http.js'
import { bookingPaymentSatisfied, configuredDocumentation, documentNameKey, documentationReady, missingDocumentationItems, outstandingMandatoryDocuments, remainingSaleMinor } from '../services/reservations.js'
import { findQuotationReply, analyseQuotationReply } from '../services/negotiation.js'
import { notifyInbox } from '../services/inboxEvents.js'
import { localAppointmentTime } from '../services/appointmentDetails.js'

const id = z.string().regex(/^[a-f0-9]{24}$/i)
const upload = attachmentUpload('file', 1, documentTypes)
const conflict = message => new ProviderError(message, 409)
const manager = req => ['organization-admin', 'sales-manager'].includes(req.user.role)
const scope = (req, row) => ({ ...req.tenant, workflowId: row._id })
const approval = z.object({ approved: z.literal(true) })

const attachmentId = z.string().regex(/^[a-f0-9]{24}:[\w.-]{1,100}$/i)
const words = value => value.toLowerCase().replace(/\.[a-z0-9]+$/i, '').match(/[a-z0-9]+/g) || []

function suggestedItem(name, checklist) {
  const filename = new Set(words(name))
  const matches = checklist.filter(item => {
    const labels = words(item.name).filter(word => !['if', 'applicable', 'and', 'the', 'of', 'copy', 'signed'].includes(word))
    return labels.length && labels.every(word => filename.has(word))
  })
  return matches.length === 1 ? matches[0].id : undefined
}

async function candidates(req, { row, quote, lead }) {
  const acceptance = await Message.findOne({ ...req.tenant, _id: quote.acceptance.messageId, leadId: lead._id })
  const thread = acceptance?.threadId && { threadId: acceptance.threadId, providerMailbox: acceptance.providerMailbox }
  const emails = await Message.find({ ...req.tenant, leadId: lead._id, channel: 'Email', direction: 'Inbound',
    inboxArchivedAt: null, gmailDuplicateOf: null, 'attachments.0': { $exists: true }, $or: [{ quotationId: quote._id }, ...(thread ? [thread] : [])]
  }).sort({ occurredAt: -1, _id: -1 }).limit(30)
  const matched = await Promise.all(emails.map(async message => {
    if (!(await findQuotationReply(req.tenant, message, lead))?._id.equals(quote._id)) return null
    if (['paymentSubmission', 'payment', 'cancellation'].includes(analyseQuotationReply(message.body, quote, row).type)) return null
    const attachments = message.attachments.filter(file => file.key && message.attachments.filter(part => part.key === file.key).length === 1)
      .map(file => ({ ...file.toObject(), attachmentId: message.id + ':' + file.key,
        suggestedItemId: suggestedItem(file.name, row.documentation?.checklist || []) }))
    return { messageId: message.id, subject: message.subject, occurredAt: message.occurredAt, attachments }
  }))
  return matched.filter(Boolean)
}

export function mountDocumentation(router, { reservationContext, isHoldActive }) {
  const endpoint = '/:id/reservation/documentation'
  async function contextFor(req) {
    const context = await reservationContext(req)
    if (!context) throw new ProviderError('Reservation not found', 404)
    return context
  }
  function requireStarted(context) {
    if (!context.row.documentation?.startedAt || !isHoldActive(context)) throw conflict('Start documentation on an active reservation')
  }
  router.get(endpoint, async (req, res) => {
    const context = await contextFor(req)
    const { row, org, lead } = context
    const started = Boolean(row.documentation?.startedAt)
    const [files, submissions] = started ? await Promise.all([
      DocumentationFile.find(scope(req, row)).sort({ createdAt: -1 }),
      candidates(req, context)
    ]) : [[], []]
    const checklist = row.documentation?.checklist || []
    res.json({ data: { documentation: row.documentation, started, ready: documentationReady(row, org.reservationSettings), files, submissions,
      missingConfigured: missingDocumentationItems(checklist, org.reservationSettings),
      outstandingMandatory: outstandingMandatoryDocuments(checklist, org.reservationSettings),
      activity: lead.activities.filter(item => item.quotationId?.equals(row.quotationId) &&
        ['Documentation', 'Follow-up'].includes(item.kind)).slice(-50).reverse(),
      remainingMinor: remainingSaleMinor(row), currency: row.currency, timezone: org.timezone,
      active: isHoldActive(context), canStart: isHoldActive(context) && bookingPaymentSatisfied(row) } })
  })
  router.post(endpoint, async (req, res) => {
    approval.parse(req.body)
    const context = await contextFor(req)
    const { row, org, lead } = context
    if (row.documentation?.startedAt) return res.sendStatus(204)
    if (!isHoldActive(context) || !bookingPaymentSatisfied(row)) throw conflict('Approve the active reservation and verify its required booking payment')
    const checklist = new Map(row.documents.map(item => [documentNameKey(item.name),
      { name: item.name, required: true, status: item.received ? 'Submitted' : 'Pending' }]))
    for (const item of configuredDocumentation(org.reservationSettings)) {
      const key = documentNameKey(item.name)
      checklist.set(key, { ...item, status: checklist.get(key)?.status || 'Pending' })
    }
    for (const item of row.documentation?.checklist || []) checklist.set(documentNameKey(item.name), item.toObject())
    await mongoose.connection.transaction(async session => {
      const now = new Date()
      const stock = await Product.exists({ ...req.tenant, _id: row.productId, status: 'Reserved',
        'reservation.workflowId': row._id, 'reservation.expiresAt': { $gt: now } }).session(session)
      if (!stock) throw conflict('The property hold is no longer active')
      const changed = await ReservationWorkflow.updateOne({ ...req.tenant, _id: row._id, updatedAt: row.updatedAt, 'documentation.startedAt': null },
        { $set: { documentation: { startedAt: now, startedBy: req.user._id, checklist: [...checklist.values()] } } }, { session })
      if (!changed.modifiedCount) {
        if (await ReservationWorkflow.exists({ ...req.tenant, _id: row._id, 'documentation.startedAt': { $type: 'date' } }).session(session)) return
        throw conflict('The reservation changed')
      }
      const filter = { ...req.tenant, _id: lead._id, archivedAt: null }
      const path = row.enquiryId ? 'enquiries.$.opportunity' : 'opportunity'
      if (row.enquiryId) filter.enquiries = { $elemMatch: { _id: row.enquiryId, 'opportunity.stage': { $in: ['Reservation', 'Documentation'] } } }
      else filter['opportunity.stage'] = { $in: ['Reservation', 'Documentation'] }
      const current = await Lead.findOne(filter).session(session)
      const previous = current && (row.enquiryId ? current.enquiries.id(row.enquiryId) : current).opportunity.stage
      if (!previous || !row.opportunityId?.equals(row.enquiryId || lead._id)) throw conflict('A linked opportunity in Reservation is required')
      const update = { $push: { activities: activity(req, row, 'Documentation started', now) } }
      if (previous === 'Reservation') {
        update.$set = { [path + '.stage']: 'Documentation' }
        update.$push[path + '.history'] = { from: previous, to: 'Documentation', userId: req.user._id, changedAt: now }
      }
      await Lead.updateOne(filter, update, { session })
    })
    notifyInbox(req.tenant)
    res.sendStatus(204)
  })
  router.post(endpoint + '/sync-checklist', async (req, res) => {
    approval.parse(req.body)
    if (!manager(req)) throw new ProviderError('A manager must sync the documentation checklist', 403)
    const context = await contextFor(req)
    const { row, org } = context
    if (!isHoldActive(context)) throw conflict('An active approved reservation is required')
    const items = missingDocumentationItems(row.documentation?.checklist || [], org.reservationSettings)
    if (!items.length) return res.json({ data: { added: 0 } })
    await mongoose.connection.transaction(async session => {
      const now = new Date()
      const active = await Product.exists({ ...req.tenant, _id: row.productId, status: 'Reserved',
        'reservation.workflowId': row._id, 'reservation.expiresAt': { $gt: now } }).session(session)
      if (!active) throw conflict('The property hold is no longer active')
      const update = { $push: { 'documentation.checklist': { $each: items } }, $inc: { __v: 1 } }
      if (items.some(item => item.required) && row.documentation?.finalApprovedAt) {
        update.$set = { 'documentation.finalApprovedAt': null, 'documentation.finalApprovedBy': null }
      }
      const result = await ReservationWorkflow.updateOne({ ...req.tenant, _id: row._id, status: 'Approved',
        expiresAt: { $gt: now }, updatedAt: row.updatedAt, __v: row.__v ?? null }, update, { session })
      if (!result.modifiedCount) throw conflict('The reservation changed. Refresh and sync again')
      await Lead.updateOne({ ...req.tenant, _id: row.leadId, archivedAt: null },
        { $push: { activities: activity(req, row, 'Documentation checklist synced · ' + items.map(item => item.name).join(', '), now) } }, { session })
    })
    notifyInbox(req.tenant)
    res.json({ data: { added: items.length } })
  })
  router.patch(endpoint, async (req, res) => {
    const values = approval.extend({
      action: z.enum(['verify', 'balance', 'approve', 'follow-up']),
      itemId: id.optional(), status: z.enum(['Pending', 'Submitted', 'Verified', 'Rejected']).optional(),
      notes: z.string().trim().max(1000).optional(),
      amountMinor: z.number().int().positive().optional(), reference: z.string().trim().min(1).max(150).optional(),
      dueLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).optional(),
      checkedCompanyRecords: z.boolean().optional()
    }).parse(req.body)
    const context = await contextFor(req)
    requireStarted(context)
    const { row, org } = context
    const now = new Date()
    const changed = {}
    const docs = row.documentation
    let label
    if (values.action !== 'follow-up' && !manager(req)) throw new ProviderError('A manager must review documentation or verify payment', 403)
    if (values.action === 'verify') {
      const item = docs.checklist.id(values.itemId)
      if (!item || !values.status) throw conflict('Select a checklist item and status')
      changed['documentation.checklist'] = docs.checklist.map(entry => entry.id === item.id
        ? { ...entry.toObject(), status: values.status, notes: values.notes, reviewedAt: now, reviewedBy: req.user._id } : entry.toObject())
      label = item.name + ' · ' + values.status
    } else if (values.action === 'balance') {
      if (!values.checkedCompanyRecords || !values.reference || values.amountMinor !== remainingSaleMinor(row) || values.reference.toUpperCase() === row.paymentReference?.toUpperCase()) {
        throw conflict('Check company payment records and enter the reference and exact outstanding balance')
      }
      Object.assign(changed, { 'documentation.balancePaidMinor': values.amountMinor, 'documentation.balanceReference': values.reference,
        'documentation.balanceVerifiedAt': now, 'documentation.balanceVerifiedBy': req.user._id })
      label = 'Remaining payment verified'
    } else if (values.action === 'approve') {
      if (!documentationReady(row, org.reservationSettings)) throw conflict('Verify mandatory documents and the applicable balance first')
      if (docs.finalApprovedAt) return res.sendStatus(204)
      changed['documentation.finalApprovedAt'] = now
      changed['documentation.finalApprovedBy'] = req.user._id
      label = 'Final documentation approved'
    } else {
      if (!values.notes) throw conflict('Enter a follow-up task')
      label = values.notes
    }
    const dueAt = values.dueLocal && localAppointmentTime(values.dueLocal, org.timezone)
    if (values.dueLocal && (!dueAt || dueAt <= now)) throw conflict('Choose a future follow-up time')
    const taskKey = values.action === 'follow-up' ? 'documentation:' + row.id + ':' +
      createHash('sha256').update(label + '\n' + (dueAt?.toISOString() || '')).digest('hex') : null
    await mongoose.connection.transaction(async session => {
      if (values.action !== 'follow-up') {
        if (values.action !== 'approve') Object.assign(changed, { 'documentation.finalApprovedAt': null, 'documentation.finalApprovedBy': null })
        const result = await ReservationWorkflow.updateOne({ ...req.tenant, _id: row._id, status: 'Approved', updatedAt: row.updatedAt }, { $set: changed }, { session })
        if (!result.modifiedCount) throw conflict('Documentation changed. Refresh and try again')
      }
      await Lead.updateOne({ ...req.tenant, _id: row.leadId, archivedAt: null,
        ...(taskKey ? { 'activities.negotiationKey': { $ne: taskKey } } : {})
      }, {
        $push: { activities: { ...activity(req, row, label, now),
          ...(taskKey ? { kind: 'Follow-up', dueAt: dueAt || undefined, negotiationKey: taskKey } : {}) } }
      }, { session })
    })
    notifyInbox(req.tenant)
    res.sendStatus(204)
  })
  async function saveFile(req, res, context, values) {
    const { row } = context
    requireStarted(context)
    const item = row.documentation.checklist.id(values.itemId)
    if (!item) throw conflict('Choose a checklist item')
    try {
      await mongoose.connection.transaction(async session => {
        const existing = await DocumentationFile.findOne({ ...scope(req, row), sourceKey: values.sourceKey }).session(session)
        if (existing?.itemId) {
          if (values.messageId && !existing.itemId.equals(item._id)) throw conflict('This attachment is already linked. Use Reassign attachment.')
          return
        }
        if (existing) {
          await DocumentationFile.updateOne({ ...scope(req, row), _id: existing._id, itemId: null },
            { $set: { itemId: item._id, actorId: req.user._id } }, { session })
        } else {
          await DocumentationFile.create([{ ...scope(req, row), leadId: row.leadId, enquiryId: row.enquiryId, opportunityId: row.opportunityId,
            actorId: req.user._id, ...values }], { session })
        }
        const result = await ReservationWorkflow.updateOne({ ...req.tenant, _id: row._id, updatedAt: row.updatedAt,
          'documentation.checklist._id': item._id }, { $set: { 'documentation.checklist.$.status': 'Submitted',
          'documentation.checklist.$.reviewedBy': null, 'documentation.checklist.$.reviewedAt': null,
          'documentation.finalApprovedAt': null, 'documentation.finalApprovedBy': null } }, { session })
        if (!result.modifiedCount) throw conflict('Documentation changed. Refresh and try again')
        await Lead.updateOne({ ...req.tenant, _id: row.leadId, archivedAt: null }, {
          $push: { activities: activity(req, row, 'Document submitted · ' + item.name, new Date()) }
        }, { session })
      })
    } catch (error) {
      if (error.code !== 11000) throw error
      if (values.messageId && !await DocumentationFile.exists({ ...scope(req, row), sourceKey: values.sourceKey, itemId: item._id })) {
        throw conflict('This attachment was linked elsewhere. Refresh and review its mapping.')
      }
    }
    notifyInbox(req.tenant)
    res.sendStatus(204)
  }
  router.post(endpoint + '/upload', upload, async (req, res) => {
    const context = await contextFor(req)
    const itemId = id.parse(req.body.itemId)
    if (!req.file) return res.status(400).json({ error: 'Choose a PDF, PNG or JPEG file.' })
    await saveFile(req, res, context, { itemId, name: req.file.originalname, mime: req.file.mimetype,
      size: req.file.size, bytes: req.file.buffer,
      sourceKey: 'upload:' + createHash('sha256').update(req.file.buffer).digest('hex') })
  })
  router.post(endpoint + '/attachment', async (req, res) => {
    const context = await contextFor(req)
    requireStarted(context)
    const request = z.union([
      z.object({ itemId: id, attachmentId }),
      z.object({ itemId: id, messageId: id, part: z.string().regex(attachmentPartPattern) })
    ]).parse(req.body)
    const key = request.attachmentId || request.messageId + ':' + request.part
    const [messageId, part] = key.split(':')
    const message = (await candidates(req, context)).find(candidate => candidate.messageId === messageId)
    const file = message?.attachments.find(item => item.attachmentId === key)
    if (!file) throw conflict('This attachment could not be matched to the accepted quotation')
    await saveFile(req, res, context, { itemId: request.itemId, messageId, part, name: file.name, size: file.size, sourceKey: 'gmail:' + key })
  })
  router.patch(endpoint + '/files/:fileId/mapping', async (req, res) => {
    const context = await contextFor(req)
    requireStarted(context)
    const { row } = context
    const { itemId } = approval.extend({ itemId: id.nullable() }).parse(req.body)
    const target = itemId && row.documentation.checklist.id(itemId)
    if (itemId && !target) throw conflict('Choose a checklist item')
    const fileFilter = { ...scope(req, row), _id: id.parse(req.params.fileId), messageId: { $type: 'objectId' } }
    await mongoose.connection.transaction(async session => {
      const file = await DocumentationFile.findOne(fileFilter).session(session)
      if (!file) throw new ProviderError('Mapped email attachment not found', 404)
      if (String(file.itemId || '') === (itemId || '')) return
      const previous = file.itemId && row.documentation.checklist.id(file.itemId)
      const other = previous && await DocumentationFile.exists({ ...scope(req, row), itemId: previous._id,
        _id: { $ne: file._id } }).session(session)
      const checklist = row.documentation.checklist.map(item => {
        if (item.id !== previous?.id && item.id !== target?.id) return item.toObject()
        return { ...item.toObject(), status: item.id === target?.id || other ? 'Submitted' : 'Pending',
          reviewedAt: null, reviewedBy: null }
      })
      const change = await ReservationWorkflow.updateOne({ ...req.tenant, _id: row._id, updatedAt: row.updatedAt, __v: row.__v ?? null }, {
        $set: { 'documentation.checklist': checklist, 'documentation.finalApprovedAt': null, 'documentation.finalApprovedBy': null },
        $inc: { __v: 1 }
      }, { session })
      if (!change.modifiedCount) throw conflict('Documentation changed. Refresh and try again')
      await DocumentationFile.updateOne(fileFilter, { $set: { itemId, actorId: req.user._id } }, { session })
      await Lead.updateOne({ ...req.tenant, _id: row.leadId, archivedAt: null }, { $push: { activities: activity(req, row,
        (target ? 'Attachment reassigned to ' + target.name : 'Attachment unlinked') + ' · ' + file.name, new Date()) } }, { session })
    })
    notifyInbox(req.tenant)
    res.sendStatus(204)
  })
  router.get(endpoint + '/files/:fileId', async (req, res) => {
    const { row } = await contextFor(req)
    const file = await DocumentationFile.findOne({ ...scope(req, row), _id: id.parse(req.params.fileId) }).select('+bytes')
    if (!file) return res.sendStatus(404)
    if (file.bytes) return sendAttachment(res, validateAttachment(Buffer.from(file.bytes), file.name, file.mime, documentTypes))
    if (!file.messageId || !attachmentPartPattern.test(file.part || '')) return res.sendStatus(404)
    const message = await Message.findOne({ ...req.tenant, _id: file.messageId, leadId: row.leadId, channel: 'Email',
      direction: 'Inbound', simulated: false, inboxArchivedAt: null, gmailDuplicateOf: null, 'attachments.key': file.part })
    if (!message?.providerId || !message.providerMailbox) return res.sendStatus(404)
    const gmail = await gmailForTenant(req.tenant)
    if (gmail.GOOGLE_MAILBOX_ADDRESS !== message.providerMailbox) throw conflict('Reconnect the original Gmail mailbox')
    return sendAttachment(res, await readGmailAttachment(gmail, message.providerId, file.part))
  })
}

function activity(req, row, text, now) {
  return { kind: 'Documentation', text, leadId: row.leadId, quotationId: row.quotationId, enquiryId: row.enquiryId,
    opportunityId: row.opportunityId, actorId: req.user._id, createdAt: now }
}
