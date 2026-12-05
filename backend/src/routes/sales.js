import mongoose from 'mongoose'
import { Router } from 'express'
import { z } from 'zod'
import { Lead, Organization, Product, Quotation, ReservationWorkflow } from '../models/index.js'
import { bookingPaymentSatisfied, outstandingMandatoryDocuments, remainingSaleMinor } from '../services/reservations.js'
import { quotationReference } from '../services/quotationDocument.js'
import { notifyInbox } from '../services/inboxEvents.js'
import { authenticate, authorize } from '../middleware/auth.js'

export const salesCompletion = Router()
const id = z.string().regex(/^[a-f0-9]{24}$/i)
const input = z.object({
  quotationId: id,
  enquiryId: id.optional(),
  paymentReference: z.string().trim().min(1).max(150).optional(),
  documentationReference: z.string().trim().min(1).max(100).optional()
})
class SaleConflict extends Error {}

const managers = authorize('organization-admin', 'sales-manager')
const leadFilter = (tenant, leadId, enquiryId) => ({
  ...tenant, _id: leadId, archivedAt: null,
  ...(enquiryId ? { 'enquiries._id': enquiryId } : { status: 'Converted' })
})
const opportunityFor = (lead, enquiryId) => enquiryId ? lead?.enquiries.id(enquiryId)?.opportunity : lead?.opportunity

async function completionDetails(tenant, lead, enquiryId, opportunity, now, session) {
  if (['Closed Won', 'Closed Lost'].includes(opportunity.stage)) {
    return { reasons: ['This opportunity is already closed.'] }
  }
  const scope = { ...tenant, leadId: lead._id, enquiryId: enquiryId || null,
    $or: [{ opportunityId: enquiryId || lead._id }, { opportunityId: null }] }
  const versions = await Quotation.find({ ...scope, status: 'Approved' })
    .select('acceptance productId productTitle amounts.total currency originalQuotationId revisionNumber createdAt').sort({ 'acceptance.at': -1, createdAt: -1, _id: -1 }).session(session)
  const latestRevisions = new Map()
  for (const version of versions) {
    const family = String(version.originalQuotationId || version._id)
    latestRevisions.set(family, Math.max(latestRevisions.get(family) || 0, version.revisionNumber || 0))
  }
  const accepted = versions.filter(version => version.acceptance?.messageId &&
    (version.revisionNumber || 0) === latestRevisions.get(String(version.originalQuotationId || version._id)))
  if (!accepted.length) return { reasons: ['An accepted quotation is required for this opportunity. Superseded versions cannot be used.'] }

  const reasons = []
  const workflows = await ReservationWorkflow.find({ ...scope, quotationId: { $in: accepted.map(version => version._id) },
    status: 'Approved', expiresAt: { $gt: now } }).session(session)
  const stockScope = { ...tenant, status: 'Reserved', archivedAt: null,
    'reservation.leadId': lead._id, 'reservation.expiresAt': { $gt: now } }
  const held = await Product.find({ ...stockScope, 'reservation.workflowId': { $in: workflows.map(row => row._id) } }).session(session)
  const matches = new Map(workflows.map(row => [String(row.quotationId), {
    workflow: row, product: held.find(product => product._id.equals(row.productId) && product.reservation.workflowId.equals(row._id))
  }]))
  const quote = accepted.find(version => matches.get(version.id)?.product?._id.equals(version.productId)) || accepted[0]
  const quotation = { id: quote.id, reference: quotationReference(quote), property: quote.productTitle }
  const { workflow, product } = matches.get(quote.id) || {}
  if (!workflow) return { quotation, reasons: ['An active approved reservation is required for the selected quotation.'] }
  if (!product?._id.equals(quote.productId)) return { quotation, reasons: ['The reserved listing does not match the selected quotation.'] }
  const stock = { ...stockScope, _id: product._id, 'reservation.workflowId': workflow._id }
  const organization = await Organization.findById(tenant.organizationId).select('reservationSettings').session(session)
  const docs = workflow.documentation
  const amountDue = remainingSaleMinor(workflow)
  const balanceVerified = Boolean(docs?.balanceVerifiedAt && docs.balancePaidMinor === amountDue)
  const remainingMinor = balanceVerified ? 0 : amountDue
  const verifiedReference = amountDue > 0
    ? (balanceVerified ? docs.balanceReference : '')
    : (workflow.paymentStatus === 'Verified' ? workflow.paymentReference : '')
  const paymentReference = verifiedReference?.trim() || ''
  const documentationReference = docs?.finalApprovedAt && docs.finalApprovedBy
    ? 'DOC-' + workflow.id + '-' + docs.finalApprovedAt.getTime() : ''
  const outstanding = outstandingMandatoryDocuments(docs?.checklist || [], organization?.reservationSettings)
  if (opportunity.stage !== 'Documentation' || !docs?.startedAt) reasons.push('The linked opportunity must be in Documentation.')
  if (!bookingPaymentSatisfied(workflow)) reasons.push('Verify the required booking payment.')
  if (!Number.isSafeInteger(quote.amounts?.total) || quote.acceptance.amountMinor !== quote.amounts.total ||
      workflow.agreedAmountMinor !== quote.amounts.total || (workflow.currency && workflow.currency !== quote.currency)) reasons.push('The reservation amount must match the accepted quotation total.')
  if (outstanding.length) reasons.push('Verify mandatory documents: ' + outstanding.join(', ') + '.')
  if (remainingMinor > 0) reasons.push('Verify the final payment to clear the outstanding balance.')
  else if (!paymentReference) reasons.push('A verified payment reference is required.')
  if (!documentationReference) reasons.push('Final documentation approval is required.')
  return { quotation, paymentReference, documentationReference, remainingMinor, currency: quote.currency, reasons,
    quote, product, workflow, stock }
}

salesCompletion.get('/:id/complete', authenticate, managers, async (req, res) => {
  const leadId = id.parse(req.params.id)
  const enquiryId = id.optional().parse(req.query.enquiryId)
  const lead = await Lead.findOne(leadFilter(req.tenant, leadId, enquiryId))
  const opportunity = opportunityFor(lead, enquiryId)
  if (!opportunity?.stage) return res.status(404).json({ error: 'Opportunity not found' })
  const { quotation, paymentReference, documentationReference, remainingMinor, currency, reasons } =
    await completionDetails(req.tenant, lead, enquiryId, opportunity, new Date(), null)
  res.json({ data: { quotation, paymentReference, documentationReference, remainingMinor, currency, reasons, ready: !reasons.length } })
})

salesCompletion.post('/:id/complete', authenticate, managers, async (req, res) => {
  const leadId = id.parse(req.params.id)
  const { enquiryId, ...values } = input.parse(req.body)
  const filter = leadFilter(req.tenant, leadId, enquiryId)
  try {
    const data = await mongoose.connection.transaction(async session => {
      const lead = await Lead.findOne(filter).session(session)
      if (!lead) return null
      const opportunity = opportunityFor(lead, enquiryId)
      if (!opportunity?.stage) return null
      const field = enquiryId ? 'enquiries.$.opportunity' : 'opportunity'
      const previous = opportunity.sale
      if (opportunity.stage === 'Closed Won') {
        if (String(previous?.quotationId) === values.quotationId.toLowerCase() &&
            (!values.paymentReference || previous.paymentReference === values.paymentReference) &&
            (!values.documentationReference || previous.documentationReference === values.documentationReference)) return lead
        throw new SaleConflict('This opportunity already has a completed sale')
      }
      if (opportunity.stage === 'Closed Lost') throw new SaleConflict('This opportunity was closed as lost')
      const now = new Date()
      const { quote, product, workflow, stock, paymentReference, documentationReference, reasons } =
        await completionDetails(req.tenant, lead, enquiryId, opportunity, now, session)
      if (reasons.length) throw new SaleConflict(reasons.join(' '))
      if (!quote._id.equals(values.quotationId) || (values.paymentReference && values.paymentReference !== paymentReference) ||
          (values.documentationReference && values.documentationReference !== documentationReference)) {
        throw new SaleConflict('The quotation, verified payment or documentation approval changed. Review Complete Sale again.')
      }
      const check = await ReservationWorkflow.updateOne({ ...req.tenant, _id: workflow._id, updatedAt: workflow.updatedAt,
        'documentation.completedAt': null }, { $set: { 'documentation.completedAt': now } }, { session })
      if (!check.modifiedCount) throw new SaleConflict('Documentation changed. Review it before closing.')
      const inventoryStatus = product.attributes?.purpose === 'Rent' ? 'Rented' : 'Sold'
      const changed = await Product.updateOne(stock, {
        $set: { status: inventoryStatus }, $unset: { reservation: 1 }
      }, { session })
      if (!changed.modifiedCount) throw new SaleConflict('The reservation changed. Refresh and try again.')
      return Lead.findOneAndUpdate(filter, {
        $set: {
          [field + '.stage']: 'Closed Won',
          [field + '.sale']: {
            quotationId: quote._id, paymentReference, documentationReference, productId: product._id, bookedTotalMinor: quote.amounts.total,
            currency: quote.currency, completedBy: req.user._id, completedAt: now
          }
        },
        $push: {
          [field + '.history']: { from: opportunity.stage, to: 'Closed Won', userId: req.user._id, changedAt: now },
          activities: { kind: 'Sale', text: 'Sale completed · ' + quotationReference(quote), quotationId: quote._id,
            enquiryId, opportunityId: enquiryId || lead._id, actorId: req.user._id, createdAt: now }
        }
      }, { session, new: true, runValidators: true })
    })
    if (data) notifyInbox(req.tenant)
    return data ? res.json({ data }) : res.status(404).json({ error: 'Opportunity not found' })
  } catch (error) {
    if (error instanceof SaleConflict) return res.status(409).json({ error: error.message })
    if (error.code === 20) return res.status(503).json({ error: 'Sales completion requires a MongoDB replica set or sharded cluster' })
    throw error
  }
})
