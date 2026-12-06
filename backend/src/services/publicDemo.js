import mongoose from 'mongoose'
import { randomUUID } from 'node:crypto'
import * as models from '../models/index.js'
import { ProviderError } from '../providers/http.js'
import { calculateQuote } from './quotations.js'

const { Organization, User, Session, Lead, Product, Appointment, Quotation, Message, ReservationWorkflow,
  SupportTicket, Notification, DocumentationFile } = models
export const demoLifetimeMs = 45 * 60_000
const capacity = 16
const day = 86400_000
const mailbox = 'sales@nexus-demo.example'
const notice = 'Demonstration only. No real payment or communication is requested.'
const checklist = ['Signed sale agreement', 'Simulated payment receipt']

async function seed(organizationId, employeeId, session, now) {
  const tenant = { organizationId }
  const productIds = Array.from({ length: 5 }, () => new mongoose.Types.ObjectId())
  const leadIds = Array.from({ length: 6 }, () => new mongoose.Types.ObjectId())
  const enquiryIds = leadIds.map(() => new mongoose.Types.ObjectId())
  const quoteIds = Array.from({ length: 4 }, () => new mongoose.Types.ObjectId())
  const acceptanceIds = quoteIds.map(() => new mongoose.Types.ObjectId())
  const reservationIds = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()]
  const checklistIds = checklist.map(() => new mongoose.Types.ObjectId())
  const listings = [
    ['Marina Quay Apartment', 'Dubai Marina', 1800000, 'apartment', 2],
    ['Cedar Grove Villa', 'Dubai Hills Estate', 3200000, 'villa', 3],
    ['Harbour View Apartment', 'Dubai Creek Harbour', 2240000, 'apartment', 2],
    ['Jumeirah Park Townhouse', 'Jumeirah Park', 2800000, 'townhouse', 3],
    ['Canal View Studio', 'Business Bay', 850000, 'studio', 0]
  ]
  const expiresAt = new Date(+now + day)
  const completedAt = new Date(+now - 3600_000)
  const products = listings.map(([title, location, price, propertyType, bedrooms], i) => ({
    ...tenant, _id: productIds[i], title, location, price, reference: 'DEMO-PROP-' + (i + 1), fictional: true,
    published: true, description: bedrooms + '-bedroom ' + propertyType + ' · ' + location,
    attributes: { purpose: 'Sale', propertyType, bedrooms },
    status: i === 2 ? 'Reserved' : i === 3 ? 'Sold' : 'Available',
    ...(i === 2 ? { reservation: { workflowId: reservationIds[0], leadId: leadIds[i], createdAt: completedAt, expiresAt } } : {})
  }))
  await Product.insertMany(products, { session })
  const names = ['Dana Faris', 'Sami Nasser', 'Mira Zayed', 'Noor Kareem', 'Rami Saif', 'Hana Malik']
  const stages = ['Quotation Sent', 'Viewing Scheduled', 'Documentation', 'Closed Won', undefined, 'Qualified']
  const leads = names.map((name, i) => {
    const stock = listings[i % listings.length]
    const title = stock[0] + ' enquiry'
    const opportunity = stages[i] && { title, stage: stages[i], value: stock[2], convertedAt: completedAt,
      ...(i === 3 ? { sale: { quotationId: quoteIds[i], productId: productIds[i], bookedTotalMinor: stock[2] * 100,
        currency: 'AED', paymentReference: 'DEMO-FINAL-04', documentationReference: 'DEMO-DOC-04', completedBy: employeeId, completedAt } } : {}) }
    const enquiry = { _id: enquiryIds[i], title, location: stock[1], budget: stock[2], propertyType: stock[3], bedrooms: stock[4],
      intent: 'Purchase', requirements: 'Interested in purchasing a ' + stock[3] + ' in ' + stock[1],
      status: opportunity ? 'Qualified' : 'New', opportunity }
    return { ...tenant, _id: leadIds[i], name, email: 'customer-' + (i + 1) + '@nexus-demo.example',
      status: opportunity ? 'Converted' : 'New', source: ['Email', 'Call', 'Website', 'Referral', 'WhatsApp'][i % 5],
      assigneeId: employeeId, budget: stock[2], enquiries: [enquiry, ...(i === 0 ? [{ title: 'Separate Business Bay studio enquiry',
        location: 'Business Bay', propertyType: 'studio', budget: 900000, status: 'New' }] : [])],
      activities: i === 1 ? [{ kind: 'Follow-up', text: 'Confirm meeting point before the viewing', enquiryId: enquiry._id,
        dueAt: new Date(+now + 3600_000), createdAt: now, actorId: employeeId }] : [] }
  })
  await Lead.insertMany(leads, { session })
  const link = i => ({ ...tenant, leadId: leadIds[i], enquiryId: enquiryIds[i], opportunityId: enquiryIds[i] })
  await Quotation.insertMany(quoteIds.map((id, i) => {
    const lines = [{ description: listings[i][0], unitPriceMinor: listings[i][2] * 100, quantity: 1 }]
    const amounts = calculateQuote({ lines, discountBps: 0, taxBps: 0 })
    return { ...link(i), _id: id, productId: productIds[i], productTitle: listings[i][0], customerName: names[i],
      status: i === 1 ? 'Draft' : 'Approved', currency: 'AED', lines, amounts, validUntil: expiresAt,
      paymentTerms: notice, terms: notice, discountBps: 0, taxBps: 0,
      ...(i === 1 ? {} : { approvedAt: completedAt, approvedBy: employeeId }),
      ...(i >= 2 ? { acceptance: { messageId: acceptanceIds[i], actorId: employeeId, at: completedAt,
        amountMinor: amounts.total, sender: leads[i].email } } : {}) }
  }), { session })
  const quoteMessages = [0, 2, 3].flatMap(i => {
    const subject = 'Quotation for ' + listings[i][0]
    const header = '<demo-quote-' + i + '@nexus-demo.example>'
    const threadId = 'demo-quotation-' + i
    return [
      { ...link(i), quotationId: quoteIds[i], channel: 'Email', direction: 'Outbound', simulated: true,
        deliveryStatus: 'Simulated', recipients: [leads[i].email], sender: mailbox, providerMailbox: mailbox, threadId,
        occurredAt: new Date(+completedAt - 60000), gmailMessageId: header, providerId: 'demo-out-' + i,
        eventId: 'demo-out-' + i, subject, body: notice + '\nPlease review the quotation for ' + listings[i][0] + '.' },
      { ...link(i), _id: acceptanceIds[i], quotationId: quoteIds[i], channel: 'Email', direction: 'Inbound',
        simulated: true, deliveryStatus: 'Simulated', senderAddress: leads[i].email, sender: leads[i].email,
        providerMailbox: mailbox, threadId, inReplyTo: header, occurredAt: completedAt, eventId: 'demo-in-' + i,
        subject: 'Re: ' + subject, body: i === 0 ? 'Would you consider an offer of AED 1,750,000 for the apartment?' :
          'I accept the quotation at AED ' + listings[i][2].toLocaleString('en-GB') + '.' }
    ]
  })
  await Message.insertMany([...quoteMessages, { ...link(4), channel: 'WhatsApp', direction: 'Inbound', simulated: true,
    deliveryStatus: 'Simulated', occurredAt: now, eventId: 'demo-whatsapp', body: 'I am looking for a studio in Business Bay.' }], { session })
  const reservations = [2, 3].map((i, index) => ({
    ...link(i), _id: reservationIds[index], quotationId: quoteIds[i], productId: productIds[i], currency: 'AED',
    status: 'Approved', expiresAt, agreedAmountMinor: listings[i][2] * 100, bookingMinor: 5000000,
    paymentStatus: 'Verified', paymentReference: 'DEMO-BOOKING-0' + i, paymentAmountMinor: 5000000,
    paymentVerifiedBy: employeeId, paymentVerifiedAt: completedAt, approvedBy: employeeId, approvedAt: completedAt,
    documentation: { startedAt: completedAt, startedBy: employeeId, checklist: checklist.map((name, j) =>
      ({ _id: i === 3 ? checklistIds[j] : undefined, name, required: true, status: i === 3 || j === 0 ? 'Verified' : 'Pending' })),
      ...(i === 3 ? { balancePaidMinor: listings[i][2] * 100 - 5000000, balanceReference: 'DEMO-FINAL-04',
        balanceVerifiedAt: completedAt, balanceVerifiedBy: employeeId, finalApprovedAt: completedAt,
        finalApprovedBy: employeeId, completedAt } : {}) }
  }))
  await ReservationWorkflow.insertMany(reservations, { session })
  const viewingAt = new Date(Math.ceil((+now + 3 * 3600_000) / 900_000) * 900_000)
  const appointments = await Appointment.insertMany([1, 2].map(i => ({
    ...link(i), employeeId, productId: productIds[i], productTitle: listings[i][0], customerName: names[i],
    startsAt: i === 1 ? viewingAt : completedAt, duration: 30, kind: 'Viewing', timezone: 'Asia/Dubai',
    location: listings[i][1], status: i === 1 ? 'Scheduled' : 'Completed', active: i === 1,
    slots: i === 1 ? [viewingAt, new Date(+viewingAt + 900_000)] : [],
    ...(i === 2 ? { completedAt, feedback: 'Customer liked the layout and confirmed an interest in buying.' } : {})
  })), { session })
  await Notification.insertMany([{ ...tenant, employeeId, kind: 'Appointment reminder', appointmentId: appointments[0]._id,
    startsAt: viewingAt }], { session })
  await SupportTicket.insertMany([{ ...link(3), quotationId: quoteIds[3], productId: productIds[3], propertyName: listings[3][0],
    saleCompletedAt: completedAt, customerName: names[3], customerEmail: leads[3].email, subject: 'Handover access guide',
    description: 'Customer requested a copy of the fictional community access guide.', category: 'Handover', priority: 'Normal',
    status: 'Assigned', assigneeId: employeeId, createdBy: employeeId, source: 'Manual', cycleStartedAt: now,
    responseDueAt: new Date(+now + 3600_000), resolutionDueAt: expiresAt }], { session })
  // A deliberately fictional text record lets visitors inspect an existing checklist attachment.
  await DocumentationFile.insertMany([{ ...link(3), workflowId: reservations[1]._id, sourceKey: 'demo:approval',
    itemId: checklistIds[0], name: 'Demonstration record.txt', mime: 'text/plain', size: Buffer.byteLength(notice),
    bytes: Buffer.from(notice), actorId: employeeId }], { session })
}

export async function createDemoWorkspace(now, issueSession) {
  const occupied = await Organization.distinct('demoSlot', { demoSlot: { $type: 'number' } })
  for (let slot = 0; slot < capacity; slot++) {
    if (occupied.includes(slot)) continue
    try {
      return await mongoose.connection.transaction(async session => {
        const demoExpiresAt = new Date(+now + demoLifetimeMs)
        const [org] = await Organization.create([{ slug: 'demo-' + randomUUID(), name: 'Nexus Demo · Dubai', industry: 'real-estate',
          demoSlot: slot, demoExpiresAt, reservationSettings: { instructions: notice,
            documents: checklist, checklist: checklist.map(name => ({ name, required: true })) },
          supportSettings: { responseHours: 1, resolutionHours: 24, reminderHours: 1 } }], { session })
        const [user] = await User.create([{ organizationId: org._id, name: 'Demo manager', email: org.slug + '@nexus-demo.example',
          role: 'sales-manager' }], { session })
        await seed(org._id, user._id, session, now)
        return issueSession(user, demoExpiresAt, session)
      })
    } catch (error) {
      if (error.code !== 11000 || !error.keyPattern?.demoSlot) throw error
    }
  }
  throw new ProviderError('All demo workspaces are in use. Please try again shortly.', 503)
}

export async function cleanExpiredDemos(now = new Date()) {
  const expired = await Organization.find({ demoSlot: { $type: 'number' },
    demoExpiresAt: { $lte: new Date(+now - 120_000) } }).select('_id').limit(capacity).lean()
  for (const org of expired) {
    await mongoose.connection.transaction(async session => {
      const scope = { organizationId: org._id }
      const userIds = await User.distinct('_id', scope).session(session)
      await Session.deleteMany({ userId: { $in: userIds } }, { session })
      for (const model of Object.values(models).filter(value => value?.schema?.path('organizationId'))) {
        await model.deleteMany(scope, { session })
      }
      await Organization.deleteOne({ _id: org._id, demoSlot: { $type: 'number' } }, { session })
    })
  }
}
