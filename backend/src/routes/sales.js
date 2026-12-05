import mongoose from 'mongoose'
import { Router } from 'express'
import { z } from 'zod'
import { Lead, Organization, Product, Quotation, ReservationWorkflow } from '../models/index.js'
import { documentationReady } from '../services/reservations.js'
import { notifyInbox } from '../services/inboxEvents.js'
import { authenticate, authorize } from '../middleware/auth.js'

export const salesCompletion = Router()
const id = z.string().regex(/^[a-f0-9]{24}$/i)
const input = z.object({
  quotationId: id,
  enquiryId: id.optional(),
  paymentReference: z.string().trim().min(1).max(100),
  documentationReference: z.string().trim().min(1).max(100)
})
class SaleConflict extends Error {}

salesCompletion.post('/:id/complete', authenticate, authorize('organization-admin', 'sales-manager'), async (req, res) => {
  const leadId = id.parse(req.params.id)
  const { enquiryId, ...values } = input.parse(req.body)
  const filter = { ...req.tenant, _id: leadId, archivedAt: null, ...(enquiryId ? { 'enquiries._id': enquiryId } : { status: 'Converted' }) }
  try {
    const data = await mongoose.connection.transaction(async session => {
      const lead = await Lead.findOne(filter).session(session)
      if (!lead) return null
      const opportunity = enquiryId ? lead.enquiries.id(enquiryId)?.opportunity : lead.opportunity
      if (!opportunity?.stage) return null
      const field = enquiryId ? 'enquiries.$.opportunity' : 'opportunity'
      const previous = opportunity.sale
      if (opportunity.stage === 'Closed Won') {
        if (String(previous?.quotationId) === values.quotationId.toLowerCase() &&
            previous.paymentReference === values.paymentReference &&
            previous.documentationReference === values.documentationReference) return lead
        throw new SaleConflict('This opportunity already has a completed sale')
      }
      if (opportunity.stage === 'Closed Lost') throw new SaleConflict('This opportunity was closed as lost')
      const now = new Date()
      const quote = await Quotation.findOne({
        ...req.tenant, _id: values.quotationId, leadId, enquiryId: enquiryId || null, status: 'Approved', $or: [{ validUntil: { $gt: now } }, { 'acceptance.messageId': { $type: 'objectId' } }]
      }).session(session)
      if (!quote) throw new SaleConflict('Select an approved, unexpired quotation for this opportunity')
      const stock = {
        ...req.tenant, _id: quote.productId, status: 'Reserved', archivedAt: null,
        'reservation.leadId': lead._id, 'reservation.expiresAt': { $gt: now }
      }
      const product = await Product.findOne(stock).session(session)
      if (!product) throw new SaleConflict('Reserve the quoted listing for this customer before closing')
      if (product.reservation.workflowId || quote.acceptance?.messageId) {
        const workflow = await ReservationWorkflow.findOne({ ...req.tenant, _id: product.reservation.workflowId || null,
          quotationId: quote._id, status: 'Approved'
        }).session(session)
        const organization = await Organization.findById(req.user.organizationId).select('reservationSettings').session(session)
        if (!workflow || opportunity.stage !== 'Documentation' || !workflow.documentation?.finalApprovedAt || !documentationReady(workflow, organization?.reservationSettings)) {
          throw new SaleConflict('Verify mandatory documents and applicable payments, then obtain final documentation approval before closing')
        }
        if (workflow.documentation.balanceReference && values.paymentReference !== workflow.documentation.balanceReference) {
          throw new SaleConflict('Use the verified balance payment reference')
        }
        const check = await ReservationWorkflow.updateOne({ ...req.tenant, _id: workflow._id, updatedAt: workflow.updatedAt },
          { $set: { 'documentation.completedAt': now } }, { session })
        if (!check.modifiedCount) throw new SaleConflict('Documentation changed. Review it before closing.')
      }
      const inventoryStatus = product.attributes?.purpose === 'Rent' ? 'Rented' : 'Sold'
      const changed = await Product.updateOne(stock, {
        $set: { status: inventoryStatus }, $unset: { reservation: 1 }
      }, { session })
      if (!changed.modifiedCount) throw new SaleConflict('The reservation changed. Refresh and try again.')
      return Lead.findOneAndUpdate(filter, {
        $set: {
          [field + '.stage']: 'Closed Won',
          [field + '.sale']: {
            ...values, productId: product._id, bookedTotalMinor: quote.amounts.total,
            currency: quote.currency, completedBy: req.user._id, completedAt: now
          }
        },
        $push: { [field + '.history']: {
          from: opportunity.stage, to: 'Closed Won', userId: req.user._id, changedAt: now
        } }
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
