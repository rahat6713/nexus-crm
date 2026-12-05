import { createHash } from 'node:crypto'
import mongoose from 'mongoose'
import { Router } from 'express'
import { z } from 'zod'
import { Lead, Message, Organization, Product, Quotation, ReservationWorkflow } from '../models/index.js'
import { authorize } from '../middleware/auth.js'
import { mountDocumentation } from './documentation.js'
import { env } from '../config/env.js'
import { bookingPaymentSatisfied, canConfirmBookingPayment, documentNameKey, expiredReservation, outstandingBookingMinor, verifiedBookingMinor } from '../services/reservations.js'
import { localAppointmentTime } from '../services/appointmentDetails.js'
import { notifyInbox } from '../services/inboxEvents.js'
import { gmailForTenant } from '../services/gmailConnection.js'
import { finishOutgoingGmail } from '../services/gmailDelivery.js'
import { ProviderError } from '../providers/http.js'
import { analyseQuotationReply, findQuotationReply, latestCustomerReply } from '../services/negotiation.js'
import { quotationOpportunity, quotationReference } from '../services/quotationDocument.js'

export const quotationReservations = Router()
const objectId = z.string().regex(/^[a-f0-9]{24}$/i)
const manager = role => ['organization-admin', 'sales-manager'].includes(role)
const documentMessage = kind => kind === 'Documents' || kind === 'Documentation'
const channel = z.enum(['Instructions', 'Documents', 'Payment', 'Payment confirmation', 'Documentation'])
const config = z.object({ documents: z.array(z.string().trim().min(1).max(100)).max(15),
  checklist: z.array(z.object({ name: z.string().trim().min(1).max(100), required: z.boolean() })).max(20).optional(),
  instructions: z.string().trim().max(1500), verified: z.literal(true) })
const draftInput = z.object({
  bookingMinor: z.number().int().min(0).max(200_000_000_000_000),
  expiresLocal: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/),
  documentsReceived: z.array(z.string().trim().min(1).max(100)).max(15),
  notes: z.string().trim().max(2000)
})

async function reservationContext(req) {
  const quote = await Quotation.findOne({ ...req.tenant, _id: objectId.parse(req.params.id), status: 'Approved',
    'acceptance.messageId': { $type: 'objectId' } })
  if (!quote) return null
  const [lead, org, row, product] = await Promise.all([
    Lead.findOne({ ...req.tenant, _id: quote.leadId, archivedAt: null,
      ...(req.user.role === 'salesperson' ? { assigneeId: req.user._id } : {}) }),
    Organization.findById(req.user.organizationId),
    ReservationWorkflow.findOne({ ...req.tenant, quotationId: quote._id, leadId: quote.leadId }),
    Product.findOne({ ...req.tenant, _id: quote.productId, archivedAt: null })
  ])
  return lead && org && row && { quote, lead, org, row, product }
}

const missing = res => res.status(404).json({ error: 'Accepted quotation reservation not found' })
const conflict = message => new ProviderError(message, 409)
const isHoldActive = ({ row, product }, now = new Date()) => row.status === 'Approved' && row.expiresAt > now &&
  product?.status === 'Reserved' && product.reservation?.workflowId?.equals(row._id)
const money = (row, value) => new Intl.NumberFormat('en-AE', { style: 'currency', currency: row.currency }).format(value / 100)

quotationReservations.get('/reservation-settings', authorize('organization-admin'), async (req, res) => {
  const org = await Organization.findById(req.user.organizationId).orFail()
  res.json({ data: { instructions: org.reservationSettings?.instructions || '', documents: org.reservationSettings?.documents || [], checklist: org.reservationSettings?.checklist || [] } })
})
quotationReservations.patch('/reservation-settings', authorize('organization-admin'), async (req, res) => {
  const { documents, instructions, checklist } = config.parse(req.body)
  const data = { instructions, documents: [...new Set(documents)], checklist: checklist ? [...new Map(checklist.map(item => [item.name.toLowerCase(), item])).values()] : [] }
  await Organization.updateOne({ _id: req.user.organizationId }, { $set: { reservationSettings: data } })
  res.json({ data })
})

async function paymentReview(req, context, messageId) {
  const { quote, lead, row } = context
  const message = await Message.findOne({ ...req.tenant, _id: messageId, leadId: lead._id,
    direction: 'Inbound', channel: 'Email', inboxArchivedAt: null })
  if (!message || !(await findQuotationReply(req.tenant, message, lead))?._id.equals(quote._id) ||
      !await latestCustomerReply(req.tenant, message, lead)) {
    throw conflict('This is not the latest matched payment email for this reservation')
  }
  const result = analyseQuotationReply(message.body, quote, row)
  if (result.type !== 'paymentSubmission') throw conflict('The latest reply does not report a booking payment')
  return { messageId: message.id, amountMinor: result.paymentAmountMinor, reference: result.paymentReference,
    receivedAt: message.occurredAt || message.createdAt }
}

quotationReservations.get('/:id/reservation', async (req, res) => {
  const context = await reservationContext(req)
  if (!context) return missing(res)
  const { quote, row, org, product } = context
  const messageId = objectId.optional().parse(req.query.paymentMessageId)
  const review = messageId ? await paymentReview(req, context, messageId) : undefined
  const messages = await Message.find({ ...req.tenant, reservationWorkflowId: row._id }).sort({ createdAt: -1 }).limit(20)
  const outstanding = pendingDocuments(row)
  const blockingMessage = outstanding.length && messages.find(message =>
    matchesDocumentRequest(message, row, documentRequestKey(outstanding)))
  const availability = !product ? 'Unavailable' : (product.status === 'Reserved' && product.reservation?.expiresAt <= new Date()
    ? 'Available' : product.status)
  res.json({ data: { reservation: row, timezone: org.timezone, availability, active: isHoldActive(context),
    hasInstructions: Boolean(org.reservationSettings?.instructions?.trim()),
    canRequestPayment: outstandingBookingMinor(row) > 0,
    canConfirmPayment: canConfirmBookingPayment(row), canStartDocumentation: isHoldActive(context) && bookingPaymentSatisfied(row), evidence: quote.acceptance, saleClosed: quotationOpportunity(quote, context.lead)?.stage === 'Closed Won', messages,
    documentRequestBlock: blockingMessage ? { messageId: blockingMessage.id, reason: documentBlockReason } : undefined, paymentReview: review } })
})

quotationReservations.patch('/:id/reservation', async (req, res) => {
  const context = await reservationContext(req)
  if (!context) return missing(res)
  const { row, org } = context
  const action = z.enum(['save', 'submit', 'approve', 'payment', 'cancel', 'return']).parse(req.body.action)
  if (action === 'cancel' && (row.documentation?.completedAt ||
      quotationOpportunity(context.quote, context.lead)?.stage === 'Closed Won')) {
    return res.status(409).json({ error: 'A completed sale reservation cannot be cancelled' })
  }
  const approval = z.object({ approved: z.literal(true) })
  const now = new Date()
  let updates
  if (action === 'save') {
    const values = draftInput.parse(req.body)
    const expiresAt = localAppointmentTime(values.expiresLocal, org.timezone)
    if (!expiresAt || expiresAt <= now || expiresAt.getTime() - now.getTime() > 168 * 3600000 ||
        values.bookingMinor > row.agreedAmountMinor || values.documentsReceived.some(name => !row.documents.some(doc => doc.name === name))) {
      return res.status(400).json({ error: 'Check the booking amount, required documents, and expiry within the next seven days' })
    }
    if (row.status !== 'Draft') throw conflict('Only reservation drafts can be edited')
    updates = { bookingMinor: values.bookingMinor, expiresAt, notes: values.notes,
      documents: row.documents.map(doc => ({ name: doc.name, received: values.documentsReceived.includes(doc.name) })) }
  } else if (action === 'payment') {
    const values = approval.extend({ paymentStatus: z.enum(['Pending', 'Awaiting verification', 'Verified', 'Waived']),
      paymentReference: z.string().trim().max(150).optional(),
      paymentAmountMinor: z.number().int().positive().max(200_000_000_000_000).optional(),
      paymentMessageId: objectId.optional(), verifiedAgainstRecords: z.boolean().optional(),
      documentsReceived: z.array(z.string().trim().min(1).max(100)).max(15).optional() }).parse(req.body)
    if (!isHoldActive(context)) throw conflict('An approved active reservation is required')
    const review = values.paymentMessageId && await paymentReview(req, context, values.paymentMessageId)
    const amount = values.paymentAmountMinor ?? row.paymentAmountMinor
    const reference = values.paymentReference || ''
    const referenceKey = reference.toUpperCase()
    const samePayment = referenceKey === (row.paymentReference || '').toUpperCase() && amount === row.paymentAmountMinor
    const newEvidence = review && (!row.paymentMessageId || !samePayment)
    const paymentChanged = values.paymentStatus !== row.paymentStatus || !samePayment || Boolean(newEvidence)
    if (review && (amount == null || !reference || ['Pending', 'Waived'].includes(values.paymentStatus))) {
      return res.status(400).json({ error: 'Enter the reported amount and reference, then record it for review or verify it' })
    }
    if (review && ((review.amountMinor != null && review.amountMinor !== amount) ||
        (review.reference && review.reference.toUpperCase() !== referenceKey))) {
      return res.status(409).json({ error: 'These details differ from the customer email. Review the original evidence before recording a correction.' })
    }
    if (paymentChanged && referenceKey && await ReservationWorkflow.exists({ ...req.tenant, _id: { $ne: row._id },
      $or: [{ paymentReferenceKey: referenceKey }, { paymentReference: reference }] }).collation({ locale: 'en', strength: 2 })) {
      throw conflict('This payment reference is already recorded on another reservation')
    }
    if (paymentChanged && (['Verified', 'Waived'].includes(values.paymentStatus) || ['Verified', 'Waived'].includes(row.paymentStatus)) &&
      !manager(req.user.role)) return res.status(403).json({ error: 'A manager must verify or waive payment' })
    if (paymentChanged && values.paymentStatus === 'Verified' &&
        values.verifiedAgainstRecords !== true) {
      return res.status(400).json({ error: 'Confirm that you checked the payment against company records' })
    }
    if (values.paymentStatus === 'Verified' && !reference) {
      return res.status(400).json({ error: 'Enter the verified payment reference' })
    }
    if (values.documentsReceived?.some(name => !row.documents.some(doc => doc.name === name))) {
      return res.status(400).json({ error: 'Review the required document list' })
    }
    const documentsChanged = values.documentsReceived && row.documents.some(doc =>
      Boolean(doc.received) !== values.documentsReceived.includes(doc.name))
    if (!paymentChanged && !documentsChanged) return res.json({ data: row })
    updates = { paymentStatus: values.paymentStatus, paymentReference: reference, paymentReferenceKey: referenceKey || null,
      ...(amount != null ? { paymentAmountMinor: amount } : {}),
      ...(newEvidence ? { paymentMessageId: review.messageId } : {}),
      ...(paymentChanged && row.documentation?.startedAt ? { 'documentation.finalApprovedAt': null, 'documentation.finalApprovedBy': null } : {}),
      ...(paymentChanged ? { paymentVerifiedAt: values.paymentStatus === 'Verified' ? now : null,
        paymentVerifiedBy: values.paymentStatus === 'Verified' ? req.user._id : null } : {}),
      ...(documentsChanged ? { documents: row.documents.map(doc => ({ name: doc.name, received: values.documentsReceived.includes(doc.name) })) } : {}) }
  } else {
    approval.parse(req.body)
    if (['approve', 'return'].includes(action) && !manager(req.user.role)) {
      return res.status(403).json({ error: 'A manager must review this hold' })
    }
    if (action === 'return' && row.status !== 'Pending approval') throw conflict('Only pending reservations can be returned to draft')
    if (action === 'cancel' && row.status === 'Approved' && !manager(req.user.role)) {
      return res.status(403).json({ error: 'A manager must cancel an approved hold' })
    }
    if ((action === 'submit' && (row.status !== 'Draft' || row.bookingMinor == null || !(row.expiresAt > now))) ||
        (action === 'approve' && (row.status !== 'Pending approval' || !(row.expiresAt > now)))) {
      throw conflict('Save a booking amount and a future expiry before submitting or approving')
    }
    if (action === 'cancel' && row.status === 'Cancelled') return res.json({ data: row })
    updates = { status: action === 'submit' ? 'Pending approval' : action === 'approve' ? 'Approved' : action === 'return' ? 'Draft' : 'Cancelled',
      ...(action === 'approve' ? { approvedBy: req.user._id, approvedAt: now } : {}) }
  }
  const data = await mongoose.connection.transaction(async session => {
    const data = await ReservationWorkflow.findOneAndUpdate({ ...req.tenant, _id: row._id, updatedAt: row.updatedAt }, {
      $set: updates, $push: { history: { status: updates.status || row.status,
        paymentStatus: updates.paymentStatus || row.paymentStatus, paymentReference: updates.paymentReference,
        paymentAmountMinor: updates.paymentAmountMinor, paymentMessageId: updates.paymentMessageId,
        actorId: req.user._id, at: now } }
    }, { session, new: true })
    if (!data) throw conflict('Reservation changed. Refresh and review it.')
    const stock = { ...req.tenant, _id: row.productId, archivedAt: null }
    if (action === 'approve') {
      const result = await Product.updateOne({ ...stock, $or: [{ status: 'Available' }, expiredReservation(now)] }, {
        $set: { status: 'Reserved', reservation: { workflowId: row._id, leadId: row.leadId, createdAt: now, expiresAt: row.expiresAt } }
      }, { session })
      if (!result.modifiedCount) throw conflict('The property is unavailable. No hold was approved.')
    }
    if (action === 'cancel') await Product.updateOne({ ...stock, status: 'Reserved', 'reservation.workflowId': row._id },
      { $set: { status: 'Available' }, $unset: { reservation: 1 } }, { session })
    await Lead.updateOne({ ...req.tenant, _id: row.leadId, archivedAt: null },
      { $push: { activities: { text: 'Reservation ' + action, kind: 'Reservation', quotationId: row.quotationId,
        enquiryId: row.enquiryId, opportunityId: row.opportunityId, actorId: req.user._id, createdAt: now } } }, { session })
    return data
  }).catch(error => {
    if (error.code === 11000) throw conflict('This payment reference or customer email is already recorded on another reservation')
    throw error
  })
  notifyInbox(req.tenant)
  res.json({ data })
})

const demonstrationNotice = 'SIMULATED PAYMENT — demonstration only. No actual funds are confirmed.'
const isDemonstrationPayment = row => env.DEMO_MODE === 'true' || /^DEMO[-_]/i.test(row.paymentReference?.trim() || '')

export function pendingDocuments(row) {
  const checklist = row.documentation?.checklist || []
  return row.documentation?.startedAt || checklist.length
    ? checklist.filter(item => ['Pending', 'Rejected'].includes(item.status))
    : row.documents.filter(item => !item.received).map(item => ({ name: item.name, required: true }))
}

export function documentRequestKey(items) {
  const entries = [...new Set(items.map(item => (item.required ? 'mandatory:' : 'optional:') + documentNameKey(item.name)))].sort()
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex')
}

function legacyDocumentKey(body) {
  const items = []
  let group = null
  for (const line of body.split(/\r?\n/)) {
    if (/^\s*(?:mandatory|outstanding) documents:\s*$/i.test(line)) group = 'mandatory'
    else if (/^\s*optional documents(?:, if applicable)?:\s*$/i.test(line)) group = 'optional'
    else if (group && /^\s*[-*]\s+\S/.test(line)) items.push({ name: line.replace(/^\s*[-*]\s+/, ''), required: group === 'mandatory' })
    else group = null
  }
  return items.length ? documentRequestKey(items) : null
}

const reservationEvent = (row, kind) => 'reservation:' + row.id + ':' + kind
const documentEvent = (row, key) => reservationEvent(row, 'Documents') + ':' + key
const documentBlockReason = 'A request for this same set of documents is already recorded. Check its delivery status in Reservation email history.'
export function matchesDocumentRequest(message, row, key) {
  return message.eventId === documentEvent(row, key) ||
    ([reservationEvent(row, 'Documents'), reservationEvent(row, 'Documentation')].includes(message.eventId) &&
      legacyDocumentKey(message.body) === key)
}

export function communicationDraft({ quote, row, org, lead }, kind) {
  const instructions = org.reservationSettings?.instructions?.trim()
  const checklist = row.documentation?.checklist || []
  const pending = pendingDocuments(row)
  const missingDocs = pending.filter(item => item.required).map(item => item.name)
  if (documentMessage(kind)) {
    if (!pending.length) {
      if (checklist.some(item => item.status === 'Submitted')) {
        throw conflict('The submitted documents are awaiting review. There are no additional documents to request.')
      }
      throw conflict('There are no outstanding documents to request. Check or sync the documentation checklist.')
    }
    const optional = pending.filter(item => !item.required).map(item => item.name)
    return [
      'Hello ' + lead.name + ',', 'Documents for ' + quote.productTitle + ' · ' + quotationReference(quote),
      'Please use our agreed secure submission channel to provide the items below.',
      ...(missingDocs.length ? ['Mandatory documents:\n' + missingDocs.map(name => '- ' + name).join('\n')] : []),
      ...(optional.length ? ['Optional documents, if applicable:\n' + optional.map(name => '- ' + name).join('\n')] : []),
      instructions || 'If you need help submitting a document securely, please let us know.', org.name
    ].join('\n\n')
  }
  if (kind === 'Payment confirmation') {
    if (!canConfirmBookingPayment(row)) throw conflict('A verified booking payment and reference are required')
    const paid = verifiedBookingMinor(row)
    const balance = row.agreedAmountMinor - paid
    return [
      ...(isDemonstrationPayment(row) ? [demonstrationNotice] : []),
      'Hello ' + lead.name + ',',
      'Booking payment confirmation for ' + quote.productTitle + ' · ' + quotationReference(quote),
      'Agreed price: ' + money(row, row.agreedAmountMinor),
      'Verified booking payment: ' + money(row, paid),
      'Payment reference: ' + row.paymentReference,
      'Remaining balance: ' + money(row, Math.max(0, balance)),
      ...(balance < 0 ? ['Amount above the agreed price: ' + money(row, -balance) + '. Our team will contact you about the difference.'] : []),
      missingDocs.length ? 'Next step: please provide the outstanding documents through our agreed document submission channel.\n' +
        missingDocs.map(name => '- ' + name).join('\n')
        : 'No outstanding documents are listed. Our team will contact you about the next steps.',
      org.name
    ].join('\n\n')
  }
  if (kind === 'Payment' && outstandingBookingMinor(row) === 0) {
    throw conflict('There is no outstanding booking payment to request.')
  }
  if (!instructions) throw conflict('Save verified company instructions in Reservation settings before preparing this message.')
  const expiry = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: org.timezone }).format(row.expiresAt)
  return [
    'Hello ' + lead.name + ',', quote.productTitle + ' · ' + quotationReference(quote),
    'The reservation is held until ' + expiry + ' (' + org.timezone + ').',
    'Booking amount: ' + money(row, row.bookingMinor), 'Payment status: ' + row.paymentStatus,
    ...(kind === 'Payment' ? ['Outstanding booking amount: ' + money(row, outstandingBookingMinor(row))] : []),
    ...(kind !== 'Payment' && missingDocs.length ? ['Outstanding documents:\n' + missingDocs.map(name => '- ' + name).join('\n')] : []),
    instructions, org.name
  ].join('\n\n')
}

quotationReservations.get('/:id/reservation/communication', async (req, res) => {
  const kind = channel.parse(req.query.kind)
  const context = await reservationContext(req)
  if (!context) return missing(res)
  if (!isHoldActive(context)) throw conflict('An approved active reservation is required')
  const body = communicationDraft(context, kind)
  res.json({ data: { body, ...(documentMessage(kind) ? { draftKey: documentRequestKey(pendingDocuments(context.row)) } : {}) } })
})
quotationReservations.post('/:id/reservation/communication', async (req, res) => {
  const { kind, body, draftKey } = z.object({ kind: channel, body: z.string().trim().min(1).max(6000),
    draftKey: z.string().regex(/^[a-f0-9]{64}$/).optional(), approved: z.literal(true) }).parse(req.body)
  const context = await reservationContext(req)
  if (!context) return missing(res)
  if (!isHoldActive(context)) throw conflict('An approved active reservation is required')
  communicationDraft(context, kind)
  const { quote, row, lead } = context
  const isDocumentRequest = documentMessage(kind)
  const requestKey = isDocumentRequest ? documentRequestKey(pendingDocuments(row)) : null
  if (isDocumentRequest && draftKey !== requestKey) {
    throw conflict('The document checklist changed or the draft is out of date. Prepare and approve a fresh request.')
  }
  const canonicalKind = isDocumentRequest ? 'Documents' : kind
  const eventId = isDocumentRequest ? documentEvent(row, requestKey) : reservationEvent(row, canonicalKind)
  const existing = await Message.find({ ...req.tenant, eventId: isDocumentRequest
    ? { $in: [eventId, reservationEvent(row, 'Documents'), reservationEvent(row, 'Documentation')] } : eventId })
  const prior = existing.find(message => !isDocumentRequest || matchesDocumentRequest(message, row, requestKey))
  if (prior) return res.json({ data: prior, ...(isDocumentRequest ? { blockedReason: documentBlockReason } : {}) })
  const original = await Message.findOne({ ...req.tenant, _id: quote.acceptance.messageId, leadId: lead._id, direction: 'Inbound' })
  if (!original?.threadId || !original.replyHeader || (original.senderAddress || original.sender)?.toLowerCase() !== lead.email?.toLowerCase()) {
    throw conflict('The original customer thread and recipient could not be verified')
  }
  const gmail = await gmailForTenant(req.tenant)
  const mailbox = gmail.GOOGLE_MAILBOX_ADDRESS.trim().toLowerCase()
  if (original.providerMailbox !== mailbox) throw conflict('Reconnect the original Gmail mailbox before sending')
  let message
  try {
    message = await Message.create({ ...req.tenant, leadId: lead._id, quotationId: quote._id, enquiryId: row.enquiryId,
      opportunityId: row.opportunityId, reservationWorkflowId: row._id, gmailNegotiationReply: true,
      body: kind === 'Payment confirmation' && isDemonstrationPayment(row) && !body.startsWith(demonstrationNotice)
        ? demonstrationNotice + '\n\n' + body : body,
      subject: /^re:/i.test(original.subject || '') ? original.subject : 'Re: ' + (original.subject || quote.productTitle),
      eventId, providerMailbox: mailbox, sender: mailbox, recipients: [lead.email], direction: 'Outbound', channel: 'Email',
      outboundHeader: '<reservation-' + row.id + '-' + canonicalKind.toLowerCase().replaceAll(' ', '-') + (requestKey ? '-' + requestKey : '') + '@nexus-crm.invalid>',
      gmailCompose: false, replyParentId: original.replyHeader, threadId: original.threadId, sentBy: req.user._id,
      gmailRelevant: true, simulated: false, deliveryStatus: 'Sending', gmailStartedAt: new Date(), gmailSendAttemptAt: new Date()
    })
  } catch (error) {
    if (error.code !== 11000) throw error
    return res.json({ data: await Message.findOne({ ...req.tenant, eventId }).orFail(),
      ...(isDocumentRequest ? { blockedReason: documentBlockReason } : {}) })
  }
  const data = await finishOutgoingGmail(req.tenant, message, { gmail })
  res.status(data.deliveryStatus === 'Accepted' ? 200 : 202).json({ data })
})

mountDocumentation(quotationReservations, { reservationContext, isHoldActive })
