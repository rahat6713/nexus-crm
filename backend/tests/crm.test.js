import { jest } from '@jest/globals'
import mongoose from 'mongoose'
import bcrypt from 'bcryptjs'
import request from 'supertest'
import twilio from 'twilio'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { io } from 'socket.io-client'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { app } from '../src/app.js'
import { env } from '../src/config/env.js'
import { releaseExpiredReservations } from '../src/services/reservations.js'
import { syncGmailThreads } from '../src/services/gmailSync.js'
import { defaultGmailPolicy } from '../src/services/gmailPolicy.js'
import { runSupportSla } from '../src/services/supportWorkflow.js'
import { buildAppointmentNotifications } from '../src/services/reminders.js'
import { acceptGmailNotifications, syncMailboxAutomatically } from '../src/services/gmailAutomatic.js'
import { seal } from '../src/services/gmailCrypto.js'
import { gmailForTenant, tokenContext } from '../src/services/gmailConnection.js'
import { notifyInbox } from '../src/services/inboxEvents.js'
import { attachInboxSocket } from '../src/services/inboxSocket.js'
import { Appointment, AutomationSettings, DocumentationFile, GmailConnection, GmailMailboxSync, GmailOAuthState, GmailReview, GmailSyncSettings, InboxRevision, Lead, Message, Notification, Organization, Product, Quotation, ReservationWorkflow, Session, StoredEmailAttachment, SupportFile, SupportMail, SupportTicket, User } from '../src/models/index.js'

jest.setTimeout(45_000)

const run = env.RUN_MONGODB_TESTS === 'true' ? describe : describe.skip

run('CRM against the dedicated test database', () => {
  const prefix = randomBytes(8).toString('hex')
  const password = randomBytes(24).toString('hex')
  const organizations = []
  const users = []
  const tokens = []
  let connected = false

  beforeAll(async () => {
    const uri = new URL(env.MONGODB_TEST_URI)
    if (uri.pathname !== '/nexus_crm_test') throw new Error('Tests require the dedicated nexus_crm_test database')
    env.JWT_ACCESS_SECRET = randomBytes(32).toString('hex')
    env.JWT_REFRESH_SECRET = randomBytes(32).toString('hex')
    await mongoose.connect(uri.href, { serverSelectionTimeoutMS: 10000, bufferCommands: false })
    connected = true
    await Promise.all([Appointment, AutomationSettings, DocumentationFile, GmailConnection, GmailMailboxSync, GmailOAuthState, GmailReview, GmailSyncSettings, InboxRevision, Organization, User, Lead, Message, Notification, Product, Quotation, ReservationWorkflow, Session, StoredEmailAttachment, SupportFile, SupportMail, SupportTicket].map(model => model.init()))
    const passwordHash = await bcrypt.hash(password, 4)
    for (const industry of ['real-estate', 'automotive']) {
      const org = await Organization.create({ slug: `${prefix}-${industry}`, name: industry, industry })
      organizations.push(org.id)
      const user = await User.create({
        organizationId: org.id, name: 'Test administrator', email: `${prefix}-${industry}@example.test`,
        role: 'organization-admin', passwordHash
      })
      users.push(user.id)
      const login = await request(app).post('/api/v1/auth/login').send({ email: user.email, password }).expect(200)
      tokens.push(login.body.data.accessToken)
    }
  })

  afterAll(async () => {
    if (!connected) return
    try {
      const scope = { organizationId: { $in: organizations } }
      await Promise.all([
        DocumentationFile.deleteMany(scope), GmailMailboxSync.deleteMany(scope), InboxRevision.deleteMany(scope), GmailReview.deleteMany(scope), GmailSyncSettings.deleteMany(scope), GmailConnection.deleteMany(scope), GmailOAuthState.deleteMany(scope), AutomationSettings.deleteMany(scope), SupportTicket.deleteMany(scope), SupportFile.deleteMany(scope), SupportMail.deleteMany(scope), StoredEmailAttachment.deleteMany(scope), Message.deleteMany(scope), Notification.deleteMany(scope), Quotation.deleteMany(scope), ReservationWorkflow.deleteMany(scope), Appointment.deleteMany(scope), Lead.deleteMany(scope), Product.deleteMany(scope), User.deleteMany(scope),
        Session.deleteMany({ userId: { $in: users } }), Organization.deleteMany({ _id: { $in: organizations } })
      ])
    } finally {
      await mongoose.disconnect()
    }
  })

  test('uses only the current support cycle and acknowledges satisfaction without repeating old requests', async () => {
    const tenant = { organizationId: organizations[0] }
    const customerEmail = 'satisfaction-context@example.test'
    const now = Date.now()
    const ticket = await SupportTicket.create({ ...tenant, customerEmail, subject: 'Handover and payment', status: 'Closed',
      resolvedAt: new Date(now - 4000), cycle: 1, cycleStartedAt: new Date(now - 8000),
      description: 'Please submit documentation and payment before handover.' })
    const base = { ...tenant, ticketId: ticket._id, sender: customerEmail, mailbox: 'desk@example.test' }
    await SupportMail.create([
      { ...base, providerId: 'satisfaction-old', occurredAt: new Date(now - 10000), body: ticket.description },
      { ...base, providerId: 'satisfaction-good', occurredAt: new Date(now - 2000),
        body: 'I am satisfied and everything is working now. Thank you!\n\nOn Monday the agent wrote:\n> Please send the receipt.' },
      { ...base, providerId: 'satisfaction-staff', occurredAt: new Date(now - 1000), sender: base.mailbox, body: 'Please verify payment.' }
    ])
    const settings = { AI_PROVIDER: 'gemini', GEMINI_ORG_SLUG: prefix + '-real-estate',
      GEMINI_MODEL: 'gemini-3.1-flash-lite', GEMINI_API_KEY: 'fixture-key', DEMO_MODE: 'false' }
    const previous = Object.fromEntries(Object.keys(settings).map(key => [key, env[key]]))
    Object.assign(env, settings)
    const mock = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('No live provider calls'))
    const assist = () => request(app).post('/api/v1/support/' + ticket.id + '/assist').set('Authorization', 'Bearer ' + tokens[0])
    try {
      const { body } = await assist().expect(200)
      expect(body.data).toMatchObject({ intent: 'Resolution confirmed', response: expect.stringContaining('Thank you for confirming') })
      expect([body.data.summary, body.data.action, body.data.response].join(' ')).not.toMatch(/document|payment|handover|receipt/i)
      expect(mock).not.toHaveBeenCalled()
      await SupportMail.create({ ...base, providerId: 'satisfaction-new-request', occurredAt: new Date(now),
        body: 'Everything is working now, but can you check whether the access card is active?' })
      mock.mockImplementationOnce(async (_url, options) => {
        const facts = JSON.parse(JSON.parse(options.body).contents[0].parts[0].text)
        expect(facts.status).toBe('Closed')
        expect(facts.latestCustomerRequest).toContain('access card')
        expect(options.body).not.toContain('Please submit documentation')
        return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({
          intent: 'Access card enquiry', summary: 'The prior issue is addressed and the customer asks about the access card.',
          category: 'General', priority: 'Normal', action: 'Check the access card record.', response: 'Thanks for the update. We’ll check the access card status.'
        }) }] } }] })
      })
      await assist().expect(200).expect(result => expect(result.body.data.action).toContain('access card'))
      expect(mock).toHaveBeenCalledTimes(1)
      expect((await SupportTicket.findById(ticket._id)).status).toBe('Closed')
    } finally {
      mock.mockRestore()
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete env[key]; else env[key] = value
      await Promise.all([SupportMail.deleteMany({ ...tenant, ticketId: ticket._id }), SupportTicket.deleteOne({ ...tenant, _id: ticket._id })])
    }
  })

  test('grounds appointment AI in current sale records and stops sales advice for Closed Won', async () => {
    const tenant = { organizationId: organizations[0] }
    const lead = await Lead.create({ ...tenant, name: 'Viewing after reservation', enquiries: [
      { title: 'Linked villa', opportunity: { stage: 'Documentation' } },
      { title: 'Another property', opportunity: { stage: 'Closed Won' } }
    ] })
    const enquiryId = lead.enquiries[0]._id
    const product = await Product.create({ ...tenant, title: 'Linked villa', reference: 'VIEWING-CONTEXT-TEST' })
    const quote = await Quotation.create({ ...tenant, leadId: lead._id, enquiryId, opportunityId: enquiryId, productId: product._id,
      productTitle: product.title, status: 'Approved', revisionNumber: 2, acceptance: { messageId: new mongoose.Types.ObjectId() } })
    await ReservationWorkflow.create({ ...tenant, leadId: lead._id, enquiryId, opportunityId: enquiryId, productId: product._id,
      quotationId: quote._id, status: 'Approved', agreedAmountMinor: 100000, bookingMinor: 10000,
      paymentAmountMinor: 10000, paymentReference: 'TEST-BOOKING', paymentStatus: 'Verified', currency: 'AED',
      documentation: { startedAt: new Date(), balancePaidMinor: 90000, balanceVerifiedAt: new Date(),
        finalApprovedAt: new Date(), checklist: [{ name: 'Identity document', required: true, status: 'Verified' }] } })
    const appointment = await Appointment.create({ ...tenant, leadId: lead._id, enquiryId, opportunityId: enquiryId, active: false,
      productId: product._id, employeeId: users[0], startsAt: new Date(), kind: 'Viewing', status: 'Completed' })
    const settings = { AI_PROVIDER: 'gemini', GEMINI_ORG_SLUG: prefix + '-real-estate',
      GEMINI_MODEL: 'gemini-3.1-flash-lite', GEMINI_API_KEY: 'fixture-key', DEMO_MODE: 'false' }
    const previous = Object.fromEntries(Object.keys(settings).map(key => [key, env[key]]))
    Object.assign(env, settings)
    const mock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const facts = JSON.parse(JSON.parse(options.body).contents[0].parts[0].text)
      expect(facts.progress).toMatchObject({ stage: 'Documentation', saleCompleted: false,
        quotation: { status: 'Accepted', revision: 2 }, reservation: { status: 'Approved', bookingPaymentStatus: 'Verified',
          balanceVerified: true, remainingBalanceMinor: 0 },
        documentation: { finalApproved: true, outstandingMandatory: [] } })
      expect(facts.historicalViewingFeedback.feedback).toContain('Liked the villa')
      expect(facts.alternatives).toEqual([])
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [
        { text: JSON.stringify({ text: 'Documentation is approved and payments verified. Review the current sale status.' }) }
      ] } }] })
    })
    const call = (method, path) => request(app)[method]('/api/v1/appointments/' + path).set('Authorization', 'Bearer ' + tokens[0])
    const form = { feedback: 'Liked the villa and asked for another viewing.', interest: 'Interested', concerns: '', nextAction: 'Discuss booking' }
    try {
      await call('post', appointment.id + '/feedback-assistance').send(form).expect(200)
        .expect(result => expect(result.body.data.draft).toContain('Documentation is approved'))
      await Lead.updateOne({ ...tenant, _id: lead._id, 'enquiries._id': enquiryId },
        { $set: { 'enquiries.$.opportunity.stage': 'Closed Won', 'enquiries.$.opportunity.sale': { quotationId: quote._id, completedAt: new Date() } } })
      await call('post', appointment.id + '/feedback-assistance').send(form).expect(200)
        .expect(result => expect(result.body.data).toMatchObject({ alternatives: [], draft: expect.stringContaining('No further sales follow-up') }))
      await call('get', 'context?leadId=' + lead.id + '&enquiryId=' + enquiryId + '&rank=ai').expect(200)
        .expect(result => expect(result.body.data.followUp).toContain('No further sales follow-up'))
      expect(mock).toHaveBeenCalledTimes(1)
    } finally {
      mock.mockRestore()
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete env[key]; else env[key] = value
      await Promise.all([Appointment.deleteOne({ ...tenant, _id: appointment._id }), Quotation.deleteOne({ ...tenant, _id: quote._id }),
        ReservationWorkflow.deleteMany({ ...tenant, quotationId: quote._id }), Product.deleteOne({ ...tenant, _id: product._id }),
        Lead.deleteOne({ ...tenant, _id: lead._id })])
    }
  })

  test('classifies hyphenated property listings and grounds viewing AI in the latest linked enquiry', async () => {
    const tenant = { organizationId: organizations[0] }
    const lead = await Lead.create({ ...tenant, name: 'Context fixture', enquiries: [
      { title: 'Dubai Hills villa', propertyType: 'villa', location: 'Dubai Hills Estate', bedrooms: 3,
        intent: 'Purchase', budget: 3500000 },
      { title: 'Unrelated rental' }
    ] })
    const enquiryId = lead.enquiries[0]._id
    const product = await Product.create({ ...tenant, title: '3-bedroom villa', location: 'Dubai Hills Estate, Dubai',
      reference: 'AI-CONTEXT', price: 3200000, attributes: { purpose: 'For sale' } })
    const base = { ...tenant, leadId: lead._id, channel: 'Email', simulated: false, direction: 'Inbound' }
    await Message.create([
      { ...base, enquiryId, eventId: 'context-first', occurredAt: new Date(Date.now() - 1000), body: 'I received your brochure.' },
      { ...base, enquiryId, eventId: 'context-latest', occurredAt: new Date(), body: 'Could you clarify parking access?\n\nOn Monday the agent wrote:\n> QUOTED-ARCHIVE' },
      { ...base, enquiryId: lead.enquiries[1]._id, eventId: 'context-other', occurredAt: new Date(), body: 'OTHER-ENQUIRY' }
    ])
    const settings = { AI_PROVIDER: 'gemini', GEMINI_ORG_SLUG: prefix + '-real-estate',
      GEMINI_MODEL: 'gemini-3.1-flash-lite', GEMINI_API_KEY: 'fixture-key', DEMO_MODE: 'false' }
    const previous = Object.fromEntries(Object.keys(settings).map(key => [key, env[key]]))
    const mock = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      const payload = JSON.parse(options.body)
      const facts = JSON.parse(payload.contents[0].parts[0].text)
      const generated = facts.latestCustomerRequest
        ? { text: 'The customer asked about parking access. Check access instructions before responding.' }
        : { choice: '0' }
      if (facts.latestCustomerRequest) {
        expect(facts.latestCustomerRequest).toBe('Could you clarify parking access?')
        expect(facts.priorCustomerRequests).toEqual(['I received your brochure.'])
        expect(options.body).not.toMatch(/OTHER-ENQUIRY|QUOTED-ARCHIVE/)
        expect(payload.systemInstruction.parts[0].text).toMatch(/latest unanswered/)
      }
      return Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(generated) }] } }] })
    })
    Object.assign(env, settings)
    try {
      const query = new URLSearchParams({ leadId: lead.id, enquiryId: String(enquiryId), rank: 'ai', search: product.reference })
      const { body } = await request(app).get('/api/v1/appointments/context?' + query)
        .set('Authorization', 'Bearer ' + tokens[0]).expect(200)
      expect(body.data.products).toEqual([expect.objectContaining({ _id: product.id, warnings: [] })])
      expect(body.data.followUp).toContain('parking access')
      expect(mock).toHaveBeenCalledTimes(2)
    } finally {
      mock.mockRestore()
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete env[key]; else env[key] = value
      await Promise.all([Lead.deleteOne({ _id: lead._id }), Product.deleteOne({ _id: product._id }), Message.deleteMany({ ...tenant, leadId: lead._id })])
    }
  })

  test('provides scoped notification context and separates dashboard demonstration revenue', async () => {
    const tenant = { organizationId: organizations[0] }
    const ticket = await SupportTicket.create({ ...tenant, customerName: 'SLA fixture', subject: 'Handover access', description: 'Access enquiry.' })
    const due = new Date()
    const { supportNotification } = await import('../src/services/supportWorkflow.js')
    await supportNotification(tenant, ticket, users[0], 'Support escalation', 'response', due, due)
    const get = (path, org = 0) => request(app).get('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[org])
    const listing = await Product.create({ ...tenant, reference: 'DEMO-CONTENT', title: 'Demonstration listing', fictional: true })
    const sale = await Lead.create({ ...tenant, name: 'Demo revenue fixture', opportunity: { stage: 'Closed Won',
      sale: { productId: listing._id, bookedTotalMinor: 123456, currency: 'EUR', paymentReference: 'DEMO-CONTENT', completedAt: due } } })
    try {
      const notifications = (await get('/notifications').expect(200)).body.data
      expect(notifications.find(row => row.supportTicketId === ticket.id)).toMatchObject({
        kind: 'Support escalation', startsAt: due.toISOString(), supportContext: { customerName: 'SLA fixture', subject: 'Handover access' }
      })
      expect((await get('/notifications', 1).expect(200)).body.data.some(row => row.supportTicketId === ticket.id)).toBe(false)
      const dashboard = (await get('/dashboard').expect(200)).body.data
      expect(dashboard.revenueBreakdown.find(row => row._id.currency === 'EUR')).toEqual({
        _id: { currency: 'EUR', revenueType: 'Demonstration' }, count: 1, bookedTotalMinor: 123456
      })
      expect(dashboard.bookedSales.find(row => row._id === 'EUR')).toEqual({ _id: 'EUR', count: 1, bookedTotalMinor: 123456 })
    } finally {
      await Promise.all([SupportTicket.deleteOne({ _id: ticket._id }), Notification.deleteMany({ ...tenant, supportTicketId: ticket._id }),
        Product.deleteOne({ _id: listing._id }), Lead.deleteOne({ _id: sale._id })])
    }
  })

  test('isolates tenants and converts a qualified lead once under concurrency', async () => {
    const lead = { name: 'Sample lead', email: 'Customer@Example.test', budget: 10000 }
    const asUser = (method, path, tenant = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[tenant])
    const created = await asUser('post', '/leads').send(lead).expect(201)
    const id = created.body.data._id
    await asUser('post', '/leads').send({ ...lead, email: lead.email.toLowerCase() }).expect(409)
    const list = await asUser('get', '/leads', 1).expect(200)
    expect(list.body.data).toEqual([])
    await asUser('patch', `/leads/${id}/status`, 1).send({ status: 'Qualified' }).expect(404)
    await asUser('patch', `/leads/${id}/status`).send({ status: 'Qualified' }).expect(200)
    const conversions = await Promise.all(['First', 'Second'].map(title =>
      asUser('post', `/leads/${id}/convert`).send({ title, value: lead.budget }).expect(200)
    ))
    expect(conversions[0].body.data.opportunity).toEqual(conversions[1].body.data.opportunity)
    const dashboard = await asUser('get', '/dashboard').expect(200)
    expect(dashboard.body.data.leads).toEqual([
      { _id: { status: 'Converted', source: 'Manual' }, count: 1, pipeline: lead.budget }
    ])

    const board = await asUser('get', '/pipeline').expect(200)
    expect(board.body.stages).toContain('Viewing Scheduled')
    const dealerBoard = await asUser('get', '/pipeline', 1).expect(200)
    expect(dealerBoard.body.stages).toContain('Test Drive Scheduled')
    expect(dealerBoard.body.data).toEqual([])
    const path = `/pipeline/${id}`
    await asUser('patch', path, 1).send({ from: 'Qualified', to: 'Vehicle Shortlisted' }).expect(404)
    await asUser('patch', path).send({ from: 'Qualified', to: 'Vehicle Shortlisted' }).expect(400)
    const moved = await asUser('patch', path).send({ from: 'Qualified', to: 'Property Shortlisted' }).expect(200)
    expect(moved.body.data.opportunity.history).toMatchObject([{ from: 'Qualified', to: 'Property Shortlisted' }])
    await asUser('patch', path).send({ from: 'Qualified', to: 'Viewing Scheduled' }).expect(409)
    await asUser('patch', path).send({ from: 'Property Shortlisted', to: 'Closed Won' }).expect(409)
  })
  test('validates inventory by industry and scopes administration to the tenant', async () => {
    const asUser = (method, path, tenant = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[tenant])
    const property = {
      reference: 'A-1', title: 'Test apartment', location: 'Dubai', price: 10000,
      detail: 'Rent', description: '', published: true
    }
    await asUser('post', '/products', 1).send(property).expect(400)
    const created = await asUser('post', '/products').send(property).expect(201)
    expect(created.body.data.attributes).toEqual({ purpose: 'Rent' })
    const path = '/products/' + created.body.data._id
    await asUser('put', path, 1).send({ ...property, detail: 'Used' }).expect(404)
    await asUser('put', path).send({ ...property, published: false }).expect(200)
    await asUser('delete', path).expect(204)
    const list = await asUser('get', '/products').expect(200)
    expect(list.body.data).toEqual([])
  })

  test('prevents double reservations and releases expired holds', async () => {
    const asUser = (method, path, tenant = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[tenant])
    const listing = await Product.create({
      organizationId: organizations[0], reference: 'R-1', title: 'Reservation listing', price: 10000
    })
    const opportunities = await Lead.create(['one', 'two'].map(name => ({
      organizationId: organizations[0], name, status: 'Converted',
      opportunity: { title: name, value: 10000, stage: 'Qualified' }
    })))
    const path = '/products/' + listing.id + '/reservation'
    await asUser('post', path, 1).send({ leadId: opportunities[0].id, hours: 24 }).expect(404)
    const outcomes = await Promise.all(opportunities.map(lead =>
      asUser('post', path).send({ leadId: lead.id, hours: 24 })
    ))
    expect(outcomes.map(result => result.status).sort()).toEqual([201, 409])
    const winner = outcomes.find(result => result.status === 201).body.data.reservation
    const repeated = await asUser('post', path).send({ leadId: winner.leadId, hours: 48 }).expect(200)
    expect(repeated.body.data.reservation.expiresAt).toBe(winner.expiresAt)
    await asUser('delete', path).send({ leadId: winner.leadId, expiresAt: '2000-01-01T00:00:00.000Z' }).expect(409)
    await asUser('delete', path).send({ leadId: winner.leadId, expiresAt: winner.expiresAt }).expect(204)
    await asUser('post', path).send({ leadId: winner.leadId, hours: 24 }).expect(201)
    await Product.updateOne({ _id: listing.id }, { $set: { 'reservation.expiresAt': new Date(0) } })
    await releaseExpiredReservations(new Date(), organizations[0])
    const available = await Product.findById(listing.id)
    expect(available.status).toBe('Available')
    expect(available.reservation?.leadId).toBeUndefined()
  })

  test('prevents overlapping viewing appointments and releases cancelled slots', async () => {
    const asUser = (method, path, tenant = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[tenant])
    const [first, second] = await Product.create(['VIEW-1', 'VIEW-2'].map(reference => ({
      organizationId: organizations[0], reference, title: reference, price: 10000
    })))
    const lead = await Lead.create({ organizationId: organizations[0], name: 'Viewing customer' })
    const quarterHour = 900_000
    const start = Math.ceil((Date.now() + 3600000) / quarterHour) * quarterHour
    const payload = {
      leadId: lead.id, productId: first.id, location: 'Showroom',
      startsAt: new Date(start).toISOString(), duration: 30
    }
    const overlapping = { ...payload, productId: second.id, startsAt: new Date(start + quarterHour).toISOString() }
    await asUser('post', '/appointments', 1).send(payload).expect(404)
    const results = await Promise.all([payload, overlapping].map(body => asUser('post', '/appointments').send(body)))
    expect(results.map(result => result.status).sort()).toEqual([201, 409])
    const appointment = results.find(result => result.status === 201).body.data
    expect(appointment.kind).toBe('Viewing')
    await asUser('get', '/appointments', 1).expect(200).expect(result => expect(result.body.data).toEqual([]))
    await asUser('patch', `/appointments/${appointment._id}/status`)
      .send({ from: 'Scheduled', status: 'Cancelled' }).expect(200)
    const booked = await asUser('post', '/appointments').send(payload).expect(201)
    const secondEmployee = await User.create({
      organizationId: organizations[0], name: 'Appointment employee', email: `${prefix}-employee@example.test`,
      role: 'salesperson'
    })
    users.push(secondEmployee.id)
    const secondLead = await Lead.create({ organizationId: organizations[0], name: 'Second customer', assigneeId: secondEmployee.id })
    await asUser('post', '/appointments').send({ ...payload, leadId: secondLead.id }).expect(409)
    await asUser('patch', `/appointments/${booked.body.data._id}/schedule`).send({
      previousStart: payload.startsAt, startsAt: new Date(start + 4 * quarterHour).toISOString(), duration: 15
    }).expect(200)
  })

  test('uses configured quotation tax and Dubai time and requires manual approval', async () => {
    const asUser = (method, path, tenant = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[tenant])
    const lead = await Lead.create({ organizationId: organizations[0], name: 'Quote customer' })
    const listing = await Product.create({
      organizationId: organizations[0], reference: 'QUOTE-1', title: 'Quote listing', price: 20.01
    })
    lead.enquiries.push({ title: 'Marina apartment', budget: 18, opportunity: { title: 'Apartment sale', stage: 'Qualified' } })
    await lead.save()
    const enquiryId = lead.enquiries[0].id
    const quoteDefaults = { validityDays: 14, taxBps: 500, paymentTerms: 'On acceptance', terms: 'Subject to availability' }
    await asUser('patch', '/quotations/settings').send(quoteDefaults).expect(200)
    expect((await asUser('get', '/quotations/settings').expect(200)).body.data.defaults).toEqual(quoteDefaults)
    expect((await asUser('get', '/quotations/settings', 1).expect(200)).body.data.defaults.taxBps).toBeUndefined()
    await asUser('patch', '/quotations/shortlist').send({ leadId: lead.id, enquiryId, productId: listing.id, shortlisted: true }).expect(204)
    const contextPath = '/quotations/context?leadId=' + lead.id + '&enquiryId=' + enquiryId
    await asUser('get', contextPath, 1).expect(404)
    const context = (await asUser('get', contextPath).expect(200)).body.data
    expect(context).toMatchObject({ opportunityId: enquiryId, budget: 18, shortlist: [listing.id] })
    expect(context.products.find(item => item._id === listing.id)).toMatchObject({
      price: 20.01, status: 'Available', shortlisted: true, warnings: ['Price exceeds budget or is unspecified']
    })
    const validUtc = new Date(Math.ceil((Date.now() + 86400000) / 3600000) * 3600000)
    const payload = {
      leadId: lead.id, enquiryId, opportunityId: enquiryId, productId: listing.id,
      lines: [{ description: 'Demo line', unitPriceMinor: 2001, quantity: 3 }],
      discountBps: 500, validUntilLocal: new Date(validUtc.getTime() + 14400000).toISOString().slice(0, 16)
    }
    await asUser('post', '/quotations', 1).send(payload).expect(404)
    const created = await asUser('post', '/quotations').send(payload).expect(201)
    expect(created.body.data).toMatchObject({ enquiryId, opportunityId: enquiryId, validUntil: validUtc.toISOString(), taxBps: 500,
      amounts: { subtotal: 6003, discount: 300, tax: 285, total: 5988 } })
    await asUser('post', '/quotations').send({ ...payload, taxBps: 0 }).expect(422)
    for (const line of [{ ...payload.lines[0], quantity: 1.5 }, { ...payload.lines[0], unitPriceMinor: -1 }]) {
      await asUser('post', '/quotations').send({ ...payload, lines: [line] }).expect(400)
    }
    await asUser('post', '/quotations').send({ ...payload, discountBps: 10001 }).expect(400)
    const path = `/quotations/${created.body.data._id}/status`
    await asUser('patch', path).send({ action: 'approve' }).expect(409)
    await asUser('patch', path).send({ action: 'submit' }).expect(200)
      .expect(result => expect(result.body.data.status).toBe('Pending approval'))
    await asUser('patch', path, 1).send({ action: 'approve' }).expect(404)
    await asUser('patch', path).send({ action: 'approve' }).expect(200)
      .expect(result => expect(result.body.data.status).toBe('Approved'))
    await Organization.updateOne({ _id: organizations[0] }, { $unset: { quotationDefaults: 1 } })
  })

  const transactionTest = env.RUN_TRANSACTION_TESTS === 'true' ? test : test.skip
  transactionTest('links an older completed viewing in place and records one approved follow-up', async () => {
    const tenant = { organizationId: organizations[0] }
    const lead = await Lead.create({ ...tenant, name: 'Unlinked viewing test', enquiries: [
      { title: 'Correct enquiry', opportunity: { stage: 'Viewing Scheduled' } },
      { title: 'Other enquiry', opportunity: { stage: 'Negotiation' } }
    ] })
    const product = await Product.create({ ...tenant, reference: 'LINK-VIEW', title: 'Link test listing' })
    const employee = await User.findOne(tenant)
    const startsAt = new Date(Date.now() - 3600000)
    const appointment = await Appointment.create({ ...tenant, leadId: lead.id, productId: product.id,
      employeeId: employee.id, kind: 'Viewing', active: false, status: 'Completed', startsAt })
    const endpoint = '/api/v1/appointments/' + appointment.id
    const call = (method, path, org = 0) => request(app)[method](path).set('Authorization', 'Bearer ' + tokens[org])
    const link = { enquiryId: lead.enquiries[0].id, opportunityId: lead.enquiries[0].id }
    await call('patch', endpoint + '/link', 1).send(link).expect(409)
    await call('patch', endpoint + '/link').send(link).expect(200)
    await call('patch', endpoint + '/link').send(link).expect(200)
    await call('patch', endpoint + '/link').send({ enquiryId: lead.enquiries[1].id, opportunityId: lead.enquiries[1].id }).expect(409)
    const feedback = { interest: 'Considering', feedback: 'Asked for a second viewing', concerns: 'Commute',
      nextAction: 'Share another option', createFollowUp: true }
    await call('patch', endpoint + '/feedback').send(feedback).expect(200)
    await call('patch', endpoint + '/feedback').send(feedback).expect(200)
    const current = await Lead.findById(lead.id)
    expect(current.activities).toHaveLength(1)
    expect(current.enquiries.map(row => row.opportunity.stage)).toEqual(['Viewing Completed', 'Negotiation'])
    const updated = await Appointment.findById(appointment.id)
    expect(updated.startsAt).toEqual(startsAt)
    expect(updated.completedAt).toBeUndefined()
    expect(updated.completion.recordedAt).toBeInstanceOf(Date)
    expect(await Appointment.countDocuments({ ...tenant, leadId: lead.id })).toBe(1)
    const second = await Appointment.create({ ...tenant, leadId: lead.id, enquiryId: lead.enquiries[1].id,
      opportunityId: lead.enquiries[1].id, productId: product.id, employeeId: employee.id,
      kind: 'Viewing', active: true, status: 'Confirmed', startsAt, slots: [startsAt] })
    await call('patch', '/api/v1/appointments/' + second.id + '/completion').send({
      ...feedback, createFollowUp: false
    }).expect(200).expect(result => {
      expect(result.body.data.status).toBe('Completed')
      expect(Date.parse(result.body.data.completedAt)).toBeGreaterThan(startsAt.getTime())
      expect(result.body.data.history[0].at).not.toBe(result.body.data.history[0].startsAt)
    })
    expect((await Lead.findById(lead.id)).enquiries[1].opportunity.stage).toBe('Negotiation')

  })

  test('attaches an approved quotation PDF and advances only after its Gmail Message-ID is reconciled', async () => {
    const { seal } = await import('../src/services/gmailCrypto.js')
    const { tokenContext } = await import('../src/services/gmailConnection.js')
    const tenant = { organizationId: organizations[0] }
    const lead = await Lead.create({ ...tenant, name: 'PDF customer', email: 'pdf-customer@example.test', enquiries: [
      { title: 'Villa', opportunity: { stage: 'Viewing Completed' } },
      { title: 'Other', opportunity: { stage: 'Negotiation' } }
    ] })
    const product = await Product.create({ ...tenant, title: 'Approved PDF Villa', reference: 'PDF-VILLA', location: 'Dubai' })
    const call = (method, path, org = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[org])
    const input = { leadId: lead.id, enquiryId: lead.enquiries[0].id, productId: product.id,
      validUntil: new Date(Date.now() + 86400000).toISOString(),
      lines: [{ description: product.title, unitPriceMinor: 332500000, quantity: 1 }] }
    const created = (await call('post', '/quotations').send(input).expect(201)).body.data
    const path = '/quotations/' + created._id
    await call('post', path + '/email').send({}).expect(409)
    await call('patch', path + '/status').send({ action: 'submit' }).expect(200)
    await call('patch', path + '/status').send({ action: 'approve' }).expect(200)
    const pdf = await call('get', path + '/pdf').expect(200)
    expect(pdf.headers['content-type']).toMatch(/application\/pdf/)
    expect(pdf.headers['content-disposition']).toContain('QT-')
    await call('get', path + '/pdf', 1).expect(404)
    expect((await Lead.findById(lead.id)).enquiries[0].opportunity.stage).toBe('Viewing Completed')
    const config = { EMAIL_PROVIDER: 'gmail', DEMO_MODE: 'false', ENCRYPTION_KEY: randomBytes(32).toString('hex') }
    const previous = Object.fromEntries(Object.keys(config).map(key => [key, env[key]]))
    const connection = await GmailConnection.findOne(tenant).select('+accessCipher +refreshCipher').lean()
    Object.assign(env, config)
    const google = jest.spyOn(globalThis, 'fetch')
    try {
      await GmailConnection.updateOne(tenant, { $set: { email: 'quote-desk@example.test', disabled: false,
        reauthorizationRequired: false, accessCipher: seal('quote-access', tokenContext(tenant, 'access')),
        refreshCipher: seal('quote-refresh', tokenContext(tenant, 'refresh')), expiresAt: new Date(Date.now() + 3600000)
      } }, { upsert: true })
      google.mockImplementationOnce(async (url, options) => {
        expect(url).toMatch(/messages\/send$/)
        const mime = Buffer.from(JSON.parse(options.body).raw, 'base64url').toString()
        expect(mime).toContain('Content-Type: application/pdf')
        expect(mime).toContain('Message-ID: <quotation-' + created._id + '@nexus-crm.invalid>')
        throw new DOMException('Mock timeout after request', 'TimeoutError')
      })
      const email = (await call('post', path + '/email').send({}).expect(202)).body.data
      expect(email).toMatchObject({ deliveryStatus: 'Unknown', quotationId: created._id, enquiryId: lead.enquiries[0].id })
      expect((await Lead.findById(lead.id)).enquiries[0].opportunity.stage).toBe('Viewing Completed')
      await call('post', path + '/email').send({}).expect(409)
      const recovery = '/inbox/messages/' + email._id + '/gmail-delivery'
      await call('patch', recovery).send({ action: 'retry' }).expect(409)
      google.mockImplementationOnce(async url => {
        expect(new URL(url).searchParams.get('q')).toBe('rfc822msgid:<quotation-' + created._id + '@nexus-crm.invalid>')
        return new Response(JSON.stringify({ messages: [{ id: 'confirmed-pdf-send', threadId: 'pdf-thread' }] }))
      })
      await call('patch', recovery).send({ action: 'check' }).expect(200)
        .expect(result => expect(result.body.data).toMatchObject({ deliveryStatus: 'Accepted', gmailVerification: 'Found' }))
      expect((await Lead.findById(lead.id)).enquiries.map(row => row.opportunity.stage)).toEqual(['Quotation Sent', 'Negotiation'])
      const history = (await call('get', path + '/email').expect(200)).body.data.history
      expect(history).toHaveLength(1)
      expect(google).toHaveBeenCalledTimes(2)

      const inbound = await Message.create({ ...tenant, leadId: lead._id, channel: 'Email', direction: 'Inbound',
        simulated: false, eventId: 'counteroffer-fixture', sender: lead.email, senderAddress: lead.email,
        providerMailbox: 'quote-desk@example.test', threadId: 'pdf-thread', replyHeader: '<customer-counteroffer@example.test>',
        inReplyTo: '<quotation-' + created._id + '@nexus-crm.invalid>', occurredAt: new Date(Date.now() + 500),
        body: 'I am interested. Could you accept AED 3,200,000? Please share the payment plan.\n\nOn Monday the agent wrote:\n> My proposal is AED 3,400,000.' })
      const negotiation = '/inbox/messages/' + inbound.id + '/negotiation'
      const analysis = (await call('get', negotiation).expect(200)).body.data
      expect(analysis).toMatchObject({ quotationId: created._id, total: 332500000,
        analysis: { intent: 'Counteroffer', counterofferMinor: 320000000, interest: 'Interested' } })
      expect(analysis.analysis.reply).not.toContain('3,400,000')
      await call('get', negotiation, 1).expect(404)
      expect((await Lead.findById(lead.id)).enquiries[0].opportunity.stage).toBe('Quotation Sent')
      const start = { action: 'start', eventId: randomUUID(), approved: true, counterofferMinor: 320000000,
        followUp: 'Review the counteroffer with a manager' }
      await call('post', negotiation).send(start).expect(204)
      await call('post', negotiation).send({ ...start, eventId: randomUUID() }).expect(204)
      const negotiated = await Lead.findById(lead.id)
      expect(negotiated.enquiries.map(row => row.opportunity.stage)).toEqual(['Negotiation', 'Negotiation'])
      expect(negotiated.activities.map(row => row.kind)).toEqual(['Negotiation', 'Follow-up'])
      expect((await Message.findById(inbound.id)).quotationId.toString()).toBe(created._id)

      const revision = (await call('post', path + '/revisions').send({ approved: true }).expect(201)).body.data
      const repeat = (await call('post', path + '/revisions').send({ approved: true }).expect(200)).body.data
      expect(repeat._id).toBe(revision._id)
      expect(revision).toMatchObject({ status: 'Draft', revisesId: created._id, counterofferMinor: 320000000 })
      expect(revision.amounts.total).toBe(332500000)
      const revisionPath = '/quotations/' + revision._id
      await call('post', revisionPath + '/email').send({}).expect(409)
      const revisedDate = new Date(Date.now() + 86400000 + 14400000).toISOString().slice(0, 16)
      const edit = {
        updatedAt: revision.updatedAt, validUntilLocal: revisedDate, lines: input.lines,
        discountMode: 'target', targetTotalMinor: 319970000, taxBps: 0, paymentTerms: 'Existing terms subject to approval', terms: '', introduction: ''
      }
      await call('patch', revisionPath + '/revision').send(edit).expect(200)
        .expect(result => expect(result.body.data.amounts.total).toBe(319970000))
      await call('patch', revisionPath + '/revision').send(edit).expect(409)
      await call('patch', revisionPath + '/status').send({ action: 'submit' }).expect(200)
      await call('post', revisionPath + '/email').send({}).expect(409)
      await call('patch', revisionPath + '/status').send({ action: 'approve' }).expect(200)
      const revisedPdf = await call('get', revisionPath + '/pdf').expect(200)
      expect(revisedPdf.headers['content-disposition']).toContain('-R1.pdf')
      const prior = await Quotation.findById(created._id).select('+pdfSnapshot')
      expect(prior.amounts.total).toBe(332500000)
      expect(prior.approvedAt).toBeInstanceOf(Date)
      expect(prior.pdfSnapshot.length).toBeGreaterThan(0)
      google.mockImplementationOnce(async (url, options) => {
        const payload = JSON.parse(options.body)
        expect(url).toMatch(/messages\/send$/)
        expect(payload.threadId).toBe('pdf-thread')
        const mime = Buffer.from(payload.raw, 'base64url').toString()
        expect(mime).toContain('In-Reply-To: <quotation-' + created._id + '@nexus-crm.invalid>')
        expect(mime).toContain('-R1.pdf')
        return new Response(JSON.stringify({ id: 'confirmed-revised-pdf', threadId: 'pdf-thread' }))
      })
      await call('post', revisionPath + '/email').send({}).expect(200)
      await call('post', revisionPath + '/email').send({}).expect(409)
      expect((await Lead.findById(lead.id)).enquiries[0].opportunity.stage).toBe('Negotiation')
      expect(google).toHaveBeenCalledTimes(3)

      const acceptance = await Message.create({ ...tenant, leadId: lead._id, channel: 'Email', direction: 'Inbound',
        simulated: false, eventId: 'acceptance-fixture', sender: lead.email, senderAddress: lead.email,
        providerMailbox: 'quote-desk@example.test', threadId: 'pdf-thread', replyHeader: '<approved-r1@example.test>', subject: 'Re: Family Villa quote',
        inReplyTo: '<quotation-' + revision._id + '@nexus-crm.invalid>', occurredAt: new Date(Date.now() + 1500),
        body: 'I accept the revised quotation at AED 3,199,700. Please send payment instructions.\n\nOn Monday the agent wrote:\n> Could you accept AED 3,200,000?' })
      const replyPath = '/inbox/messages/' + acceptance.id
      const analysisR1 = (await call('get', replyPath + '/negotiation').expect(200)).body.data
      expect(analysisR1).toMatchObject({ canAccept: true, canStart: false, quotationId: revision._id, total: 319970000,
        analysis: { type: 'acceptance' } })
      await call('post', '/inbox/messages/' + inbound.id + '/acceptance').send({ approved: true, amountMinor: 332500000 }).expect(409)
      await call('post', replyPath + '/acceptance').send({ approved: true, amountMinor: 320000000 }).expect(409)
      await call('patch', '/quotations/reservation-settings').send({ verified: true, documents: ['Identity document'],
        instructions: 'Request the payment link through the company portal.' }).expect(200)
      const approval = { approved: true, amountMinor: 319970000 }
      await call('post', replyPath + '/acceptance').send(approval).expect(201)
      await call('post', replyPath + '/acceptance').send(approval).expect(200)
      expect((await Product.findById(product.id)).status).toBe('Available')
      expect((await Lead.findById(lead.id)).enquiries.map(row => row.opportunity.stage)).toEqual(['Reservation', 'Negotiation'])
      expect((await Quotation.findById(revision._id)).amounts.total).toBe(319970000)
      const reservationPath = revisionPath + '/reservation'
      const draft = (await call('get', reservationPath).expect(200)).body.data
      expect(draft).toMatchObject({ active: false, reservation: { status: 'Draft', paymentStatus: 'Pending',
        agreedAmountMinor: 319970000, documents: [{ name: 'Identity document', received: false }] } })
      const expiresLocal = new Date(Date.now() + 86400000 + 14400000).toISOString().slice(0, 16)
      await call('patch', reservationPath).send({ action: 'save', bookingMinor: 5000000,
        expiresLocal, notes: 'Booking pending', documentsReceived: [] }).expect(200)
      await call('patch', reservationPath).send({ action: 'submit', approved: true }).expect(200)
      const salesperson = await User.create({ ...tenant, role: 'salesperson', name: 'Reservation salesperson',
        email: prefix + '-res-sales@example.test', passwordHash: await bcrypt.hash(password, 4) })
      users.push(salesperson.id)
      await Lead.updateOne({ ...tenant, _id: lead._id }, { $set: { assigneeId: salesperson._id } })
      const salespersonSession = await request(app).post('/api/v1/auth/login').send({ email: salesperson.email, password }).expect(200)
      await request(app).patch('/api/v1' + reservationPath)
        .set('Authorization', 'Bearer ' + salespersonSession.body.data.accessToken)
        .send({ action: 'approve', approved: true }).expect(403)
      const competing = await Lead.create({ ...tenant, name: 'Competing reservation' })
      await Product.updateOne({ _id: product.id }, { $set: { status: 'Reserved',
        reservation: { leadId: competing._id, expiresAt: new Date(Date.now() + 3600000) } } })
      await call('patch', reservationPath).send({ action: 'approve', approved: true }).expect(409)
      expect((await call('get', reservationPath).expect(200)).body.data.reservation.status).toBe('Pending approval')
      await Product.updateOne({ _id: product.id }, { $set: { status: 'Available' }, $unset: { reservation: 1 } })
      await call('patch', reservationPath).send({ action: 'approve', approved: true }).expect(200)
      expect((await Product.findById(product.id)).reservation.workflowId.toString()).toBe(draft.reservation._id)
      expect((await call('get', reservationPath).expect(200)).body.data.reservation.paymentStatus).toBe('Pending')
      await call('patch', reservationPath).send({ action: 'payment', approved: true, paymentStatus: 'Verified' }).expect(400)
      const instructions = (await call('get', reservationPath + '/communication?kind=Instructions').expect(200)).body.data
      expect(instructions.body).toContain('Request the payment link through the company portal.')
      expect(google).toHaveBeenCalledTimes(3)
      google.mockImplementationOnce(async (url, options) => {
        const payload = JSON.parse(options.body)
        expect(payload.threadId).toBe('pdf-thread')
        expect(Buffer.from(payload.raw, 'base64url').toString()).toContain('In-Reply-To: <approved-r1@example.test>')
        return new Response(JSON.stringify({ id: 'reservation-instructions', threadId: 'pdf-thread' }))
      })
      const communication = { approved: true, kind: 'Instructions', body: instructions.body }
      await call('post', reservationPath + '/communication').send(communication).expect(200)
      await call('post', reservationPath + '/communication').send(communication).expect(200)
      expect(google).toHaveBeenCalledTimes(4)

      const payment = await Message.create({ ...tenant, leadId: lead._id, channel: 'Email', direction: 'Inbound',
        simulated: false, eventId: 'payment-report-fixture', sender: lead.email, senderAddress: lead.email,
        providerMailbox: 'quote-desk@example.test', threadId: 'pdf-thread', replyHeader: '<payment-report@example.test>',
        inReplyTo: '<quotation-' + revision._id + '@nexus-crm.invalid>', occurredAt: new Date(Date.now() + 3000),
        body: 'I made the simulated booking payment of AED 50,000. Payment reference: DEMO-PAY-1001.\n\nOn Monday the agent wrote:\n> Would you accept AED 3,100,000?' })
      const paymentAnalysis = (await call('get', '/inbox/messages/' + payment.id + '/negotiation').expect(200)).body.data
      expect(paymentAnalysis).toMatchObject({ canStart: false, canAccept: false, canReviewPayment: true,
        analysis: { type: 'paymentSubmission', paymentAmountMinor: 5000000, paymentReference: 'DEMO-PAY-1001' } })
      expect(paymentAnalysis.analysis.counterofferMinor).toBeUndefined()
      const reviewPath = reservationPath + '?paymentMessageId=' + payment.id
      await call('get', reviewPath, 1).expect(404)
      expect((await call('get', reviewPath).expect(200)).body.data).toMatchObject({
        reservation: { _id: draft.reservation._id, paymentStatus: 'Pending' },
        paymentReview: { messageId: payment.id, amountMinor: 5000000, reference: 'DEMO-PAY-1001' }
      })
      await call('post', reservationPath + '/documentation').send({ approved: true }).expect(409)
      const confirmationPath = reservationPath + '/communication'
      await call('get', confirmationPath + '?kind=Payment%20confirmation').expect(409)
      const report = { action: 'payment', approved: true, paymentMessageId: payment.id,
        paymentReference: 'DEMO-PAY-1001', paymentAmountMinor: 5000000 }
      await request(app).patch('/api/v1' + reservationPath)
        .set('Authorization', 'Bearer ' + salespersonSession.body.data.accessToken)
        .send({ ...report, paymentStatus: 'Verified', verifiedAgainstRecords: true }).expect(403)
      await call('patch', reservationPath).send({ ...report, paymentStatus: 'Verified' }).expect(400)
      await call('patch', reservationPath).send({ ...report, paymentStatus: 'Awaiting verification' }).expect(200)
      await call('patch', reservationPath).send({ ...report, paymentStatus: 'Verified', verifiedAgainstRecords: true }).expect(200)
      const finalized = (await call('get', reviewPath).expect(200)).body.data.reservation
      expect(finalized).toMatchObject({ paymentStatus: 'Verified', paymentReference: 'DEMO-PAY-1001',
        paymentAmountMinor: 5000000, paymentMessageId: payment.id })
      await call('patch', reservationPath).send({ ...report, paymentStatus: 'Verified', verifiedAgainstRecords: true }).expect(200)
        .expect(result => expect(result.body.data.history.length).toBe(finalized.history.length))
      expect(await ReservationWorkflow.countDocuments({ ...tenant, quotationId: revision._id })).toBe(1)
      expect((await Lead.findById(lead.id)).enquiries[0].opportunity.stage).toBe('Reservation')
      expect((await Quotation.findById(revision._id)).amounts.total).toBe(319970000)
      expect(google).toHaveBeenCalledTimes(4)

      const draftConfirmation = (await call('get', confirmationPath + '?kind=Payment%20confirmation').expect(200)).body.data
      expect(draftConfirmation.body).toMatch(/^SIMULATED PAYMENT/)
      for (const text of ['Approved PDF Villa', '3,199,700.00', '50,000.00', 'DEMO-PAY-1001', '3,149,700.00', 'Identity document']) {
        expect(draftConfirmation.body).toContain(text)
      }
      expect((await call('get', reservationPath).expect(200)).body.data).toMatchObject({
        canConfirmPayment: true, canRequestPayment: false
      })
      await call('get', confirmationPath + '?kind=Payment').expect(409)
      await call('post', confirmationPath).send({ kind: 'Payment', body: 'Stale payment request', approved: true }).expect(409)
      await call('post', confirmationPath).send({ kind: 'Payment confirmation', body: draftConfirmation.body }).expect(400)
      expect(google).toHaveBeenCalledTimes(4)
      google.mockImplementationOnce(async (url, options) => {
        expect(url).toMatch(/messages\/send$/)
        const payload = JSON.parse(options.body)
        const mime = Buffer.from(payload.raw, 'base64url').toString()
        expect(payload.threadId).toBe('pdf-thread')
        expect(mime).toContain('In-Reply-To: <approved-r1@example.test>')
        expect(mime).toContain('Message-ID: <reservation-' + finalized._id + '-payment-confirmation@nexus-crm.invalid>')
        return new Response(JSON.stringify({ id: 'payment-confirmation', threadId: 'pdf-thread' }))
      })
      const confirmation = { kind: 'Payment confirmation', body: draftConfirmation.body.replace(/^.*?\n\n/, ''), approved: true }
      const sentConfirmation = (await call('post', confirmationPath).send(confirmation).expect(200)).body.data
      expect(sentConfirmation.body).toMatch(/^SIMULATED PAYMENT/)
      await call('post', confirmationPath).send(confirmation).expect(200)
        .expect(result => expect(result.body.data._id).toBe(sentConfirmation._id))
      expect(google).toHaveBeenCalledTimes(5)
      expect((await call('get', reviewPath).expect(200)).body.data.reservation).toEqual(finalized)

      const documentation = reservationPath + '/documentation'
      const close = '/sales/' + lead.id + '/complete'
      const sale = { enquiryId: lead.enquiries[0].id, quotationId: revision._id, paymentReference: 'BALANCE-01' }
      await call('post', close).send(sale).expect(409)
      await call('get', documentation, 1).expect(404)
      await call('post', documentation).send({ approved: true }).expect(204)
      await call('post', documentation).send({ approved: true }).expect(204)
      const waiting = (await call('get', close + '?enquiryId=' + sale.enquiryId).expect(200)).body.data
      expect(waiting).toMatchObject({ ready: false, paymentReference: '', documentationReference: '', remainingMinor: 314970000 })
      expect(waiting.reasons).toEqual(expect.arrayContaining([
        'Verify mandatory documents: Identity document.', 'Final documentation approval is required.'
      ]))
      const initialDocs = (await call('get', documentation).expect(200)).body.data
      expect(initialDocs).toMatchObject({ started: true, remainingMinor: 314970000, ready: false,
        documentation: { checklist: [{ name: 'Identity document', required: true, status: 'Pending' }] } })
      expect((await Lead.findById(lead.id)).enquiries.map(item => item.opportunity.stage)).toEqual(['Documentation', 'Negotiation'])
      await call('patch', documentation).send({ action: 'approve', approved: true }).expect(409)
      const docRequest = (await call('get', confirmationPath + '?kind=Documents').expect(200)).body.data
      expect(docRequest.body).toContain('Mandatory documents:\n- Identity document')
      expect(docRequest.body).toContain('Request the payment link through the company portal.')
      expect((await call('get', confirmationPath + '?kind=Documentation').expect(200)).body.data).toEqual(docRequest)
      await call('post', confirmationPath).send({ kind: 'Documentation', body: docRequest.body }).expect(400)
      google.mockImplementationOnce(async (url, options) => {
        expect(url).toMatch(/messages\/send$/)
        const payload = JSON.parse(options.body)
        expect(payload.threadId).toBe('pdf-thread')
        expect(Buffer.from(payload.raw, 'base64url').toString()).toContain('In-Reply-To: <approved-r1@example.test>')
        return new Response(JSON.stringify({ id: 'documentation-request', threadId: 'pdf-thread' }))
      })
      const requestFields = { kind: 'Documentation', body: docRequest.body, draftKey: docRequest.draftKey, approved: true }
      const firstRequest = (await call('post', confirmationPath).send(requestFields).expect(200)).body.data
      await call('post', confirmationPath).send({ ...requestFields, kind: 'Documents', body: 'Edited wording without changing the checklist' }).expect(200)
        .expect(result => expect(result.body.blockedReason).toContain('same set'))
      await Message.updateOne({ ...tenant, _id: firstRequest._id }, { $set: { eventId: 'reservation:' + finalized._id + ':Documents' } })
      await call('post', confirmationPath).send(requestFields).expect(200)
        .expect(result => expect(result.body.data._id).toBe(firstRequest._id))
      expect((await call('get', reservationPath).expect(200)).body.data.documentRequestBlock.messageId).toBe(firstRequest._id)
      const task = { action: 'follow-up', notes: 'Check document submission', approved: true }
      await call('patch', documentation).send(task).expect(204)
      await call('patch', documentation).send(task).expect(204)
      expect((await call('get', documentation).expect(200)).body.data.activity.filter(row => row.text === task.notes)).toHaveLength(1)
      const checklistId = initialDocs.documentation.checklist[0]._id
      const documentMail = await Message.create({ ...tenant, leadId: lead._id, channel: 'Email', direction: 'Inbound',
        simulated: false, eventId: 'document-submission', sender: lead.email, senderAddress: lead.email, quotationId: revision._id,
        providerMailbox: 'quote-desk@example.test', threadId: 'pdf-thread', occurredAt: new Date(Date.now() + 4000),
        body: 'Please find attached my identity document.', attachments: [{ key: '0.1', name: 'identity.pdf', size: 120 }, { key: '0.2', name: 'Identity_document_DEMO.pdf', size: 200 },
          { key: '0.3', name: 'Passport_Copy_DEMO.pdf', size: 155 }] })
      const documents = (await call('get', documentation).expect(200)).body.data
      expect(documents.submissions.map(row => row.messageId)).toContain(documentMail.id)
      // Legacy manual Inbox replies kept the Gmail parent but dropped the CRM quotation.
      const documentHeader = '<initial-documents@example.test>'
      const manualHeader = '<manual-document-request@example.test>'
      await Message.updateOne({ ...tenant, _id: documentMail._id }, { $set: { gmailMessageId: documentHeader } })
      await Message.create({ ...tenant, leadId: lead._id, channel: 'Email', direction: 'Outbound',
        simulated: false, eventId: 'manual-document-request', providerId: 'manual-document-request', deliveryStatus: 'Accepted',
        recipients: [lead.email], providerMailbox: 'quote-desk@example.test', threadId: 'pdf-thread',
        gmailMessageId: manualHeader, replyParentId: documentHeader, occurredAt: new Date(Date.now() + 5000),
        body: 'Please share the signed SPA and final payment receipt.' })
      const followUp = await Message.create({ ...tenant, leadId: lead._id, channel: 'Email', direction: 'Inbound',
        simulated: false, eventId: 'manual-document-follow-up', senderAddress: lead.email, providerMailbox: 'quote-desk@example.test',
        threadId: 'pdf-thread', inReplyTo: manualHeader, references: [manualHeader], occurredAt: new Date(Date.now() + 6000),
        body: 'Please find attached the signed SPA and final payment receipt.',
        attachments: [{ key: '0.1', name: 'Signed_SPA.pdf' }, { key: '0.2', name: 'Final_payment_receipt.pdf' }] })
      const { findQuotationReply, linkQuotationReply } = await import('../src/services/negotiation.js')
      for (let replay = 0; replay < 2; replay++) {
        const recovered = (await call('get', documentation).expect(200)).body.data.submissions
          .find(row => row.messageId === followUp.id)
        expect(recovered.attachments.map(file => file.attachmentId)).toEqual([followUp.id + ':0.1', followUp.id + ':0.2'])
      }
      expect(await findQuotationReply(tenant, { ...followUp.toObject(), providerMailbox: 'other@example.test' }, lead)).toBeNull()
      expect(await findQuotationReply(tenant, { ...followUp.toObject(), enquiryId: new mongoose.Types.ObjectId() }, lead)).toBeNull()
      await linkQuotationReply(tenant, followUp, lead)
      expect((await Message.findById(followUp._id)).quotationId.equals(revision._id)).toBe(true)
      const attachmentKey = documentMail.id + ':0.1'
      const attachments = documents.submissions.find(row => row.messageId === documentMail.id).attachments
      expect(attachments.map(row => row.attachmentId)).toEqual(['0.1', '0.2', '0.3'].map(part => documentMail.id + ':' + part))
      expect(attachments[1].suggestedItemId).toBe(checklistId)
      await call('post', documentation + '/attachment').send({ itemId: checklistId, attachmentId: attachmentKey }).expect(204)
      await call('post', documentation + '/attachment').send({ itemId: checklistId, attachmentId: attachmentKey }).expect(204)
      const individuallyLinked = (await call('get', documentation).expect(200)).body.data
      expect(individuallyLinked.files.map(file => file.part)).toEqual(['0.1'])
      expect(individuallyLinked.submissions.find(row => row.messageId === documentMail.id).attachments).toHaveLength(3)
      expect(individuallyLinked.documentation.checklist[0].status).toBe('Submitted')
      await call('post', documentation + '/attachment').send({ itemId: checklistId, attachmentId: documentMail.id + ':0.3' }).expect(204)
      const wrong = (await call('get', documentation).expect(200)).body.data.files.find(row => row.part === '0.3')
      const mapping = documentation + '/files/' + wrong._id + '/mapping'
      await call('patch', mapping).send({ approved: true, itemId: null }).expect(204)
      expect((await call('get', documentation).expect(200)).body.data.files.find(row => row._id === wrong._id).itemId).toBeNull()
      await call('post', documentation + '/upload').field('itemId', checklistId).attach('file', Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n9\n%%EOF\n'), 'extra.pdf').expect(204)
      const uploaded = (await call('get', documentation).expect(200)).body.data
      expect(uploaded.documentation.checklist[0].status).toBe('Submitted')
      expect(uploaded.files).toHaveLength(3)
      expect(uploaded.files.find(row => row.name === 'extra.pdf').bytes).toBeUndefined()
      expect(uploaded.files.find(row => row.messageId === documentMail.id).opportunityId).toBe(lead.enquiries[0].id)
      await call('get', documentation + '/files/' + uploaded.files.find(row => row.name === 'extra.pdf')._id).expect(200)
      await call('patch', documentation).send({ action: 'verify', approved: true, itemId: checklistId, status: 'Verified' }).expect(204)
      await call('patch', documentation).send({ action: 'balance', approved: true, checkedCompanyRecords: true,
        amountMinor: 314970000, reference: sale.paymentReference }).expect(204)
      await call('post', close).send(sale).expect(409)
      await call('patch', documentation).send({ action: 'approve', approved: true }).expect(204)
      const previous = (await call('get', documentation).expect(200)).body.data
      await call('patch', '/quotations/reservation-settings').send({ verified: true, instructions: 'Company portal',
        documents: ['Legacy fallback'], checklist: [
          { name: 'identity   document', required: true },
          { name: 'Passport copy', required: true },
          { name: 'Mortgage approval letter', required: false }
        ] }).expect(200)
      await call('patch', documentation).send({ action: 'approve', approved: true }).expect(409)
      await call('post', close).send(sale).expect(409)
      const sync = documentation + '/sync-checklist'
      await request(app).post('/api/v1' + sync)
        .set('Authorization', 'Bearer ' + salespersonSession.body.data.accessToken).send({ approved: true }).expect(403)
      await call('post', sync, 1).send({ approved: true }).expect(404)
      await call('post', sync).send({ approved: true }).expect(200)
        .expect(result => expect(result.body.data.added).toBe(2))
      await call('post', sync).send({ approved: true }).expect(200)
        .expect(result => expect(result.body.data.added).toBe(0))
      const synced = (await call('get', documentation).expect(200)).body.data
      expect(synced.documentation.checklist[0]).toEqual(previous.documentation.checklist[0])
      expect(synced.files).toEqual(previous.files)
      expect(synced.outstandingMandatory).toEqual(['Passport copy'])
      expect(synced.documentation.finalApprovedAt).toBeNull()
      expect(synced.documentation.balanceReference).toBe(previous.documentation.balanceReference)
      const paymentAfterSync = await ReservationWorkflow.findById(finalized._id)
      expect(paymentAfterSync).toMatchObject({ paymentStatus: 'Verified', paymentReference: 'DEMO-PAY-1001',
        paymentAmountMinor: 5000000, agreedAmountMinor: 319970000, status: 'Approved' })
      expect((await Lead.findById(lead.id)).enquiries[0].opportunity.stage).toBe('Documentation')
      await call('patch', documentation).send({ action: 'approve', approved: true }).expect(409)
      const followupRequest = (await call('get', confirmationPath + '?kind=Documents').expect(200)).body.data
      expect(followupRequest.body).toContain('Passport copy')
      expect(followupRequest.body).not.toContain('- Identity document')
      expect(followupRequest.draftKey).not.toBe(docRequest.draftKey)
      await call('post', confirmationPath).send(requestFields).expect(409)
      google.mockImplementationOnce(async (url, options) => {
        expect(url).toMatch(/messages\/send$/)
        const payload = JSON.parse(options.body)
        expect(payload.threadId).toBe('pdf-thread')
        const mime = Buffer.from(payload.raw, 'base64url').toString()
        expect(mime).toContain('In-Reply-To: <approved-r1@example.test>')
        expect(mime).toContain('documents-' + followupRequest.draftKey)
        return new Response(JSON.stringify({ id: 'followup-documentation-request', threadId: 'pdf-thread' }))
      })
      const secondRequest = { kind: 'Documents', ...followupRequest, approved: true }
      const sentFollowup = (await call('post', confirmationPath).send(secondRequest).expect(200)).body.data
      expect(sentFollowup._id).not.toBe(firstRequest._id)
      expect(sentFollowup.occurredAt).toBeTruthy()
      await call('post', confirmationPath).send(secondRequest).expect(200)
        .expect(result => expect(result.body.data._id).toBe(sentFollowup._id))
      const passport = synced.documentation.checklist.find(item => item.name === 'Passport copy')
      await call('patch', mapping).send({ approved: true, itemId: passport._id }).expect(204)
      const reassigned = (await call('get', documentation).expect(200)).body.data
      expect(reassigned.files.find(row => row._id === wrong._id).itemId).toBe(passport._id)
      expect(reassigned.documentation.checklist.find(item => item._id === passport._id).status).toBe('Submitted')
      expect(reassigned.documentation.checklist.find(item => item._id === checklistId).status).toBe('Verified')
      await call('post', documentation + '/attachment').send({ itemId: checklistId, attachmentId: documentMail.id + ':0.3' }).expect(409)
      await call('patch', documentation).send({ action: 'verify', approved: true, itemId: passport._id, status: 'Verified' }).expect(204)
      await call('patch', documentation).send({ action: 'approve', approved: true }).expect(204)

      const saleConfirmation = revisionPath + '/sale-confirmation'
      await call('get', saleConfirmation).expect(409)
      const preview = (await call('get', close + '?enquiryId=' + sale.enquiryId).expect(200)).body.data
      expect(preview).toMatchObject({ quotation: { id: revision._id }, ready: true, remainingMinor: 0,
        paymentReference: 'BALANCE-01', reasons: [] })
      expect(preview.documentationReference).toMatch(/^DOC-/)
      await call('get', close + '?enquiryId=' + sale.enquiryId, 1).expect(404)
      await call('get', close + '?enquiryId=' + lead.enquiries[1].id).expect(200)
        .expect(result => expect(result.body.data).toMatchObject({ ready: false, reasons: [expect.stringContaining('accepted quotation')] }))
      await call('post', close).send({ ...sale, quotationId: created._id }).expect(409)
      await call('post', close).send({ ...sale, paymentReference: 'INCORRECT' }).expect(409)
      await call('post', close).send({ ...sale, documentationReference: 'INCORRECT' }).expect(409)
      await call('post', close).send({ ...sale, documentationReference: preview.documentationReference }).expect(200)
      await call('get', saleConfirmation, 1).expect(404)
      const saleDraft = (await call('get', saleConfirmation).expect(200)).body.data.body
      expect(saleDraft).toContain('DEMONSTRATION TRANSACTION')
      expect(saleDraft).toContain('3,199,700.00')
      expect(saleDraft).toMatch(/Verified booking payment: .*50,000.00 · DEMO-PAY-1001/u)
      expect(saleDraft).toMatch(/Verified balance payment: .*3,149,700.00 · BALANCE-01/u)
      expect(saleDraft).toMatch(/Outstanding balance: .*0.00/u)
      expect(saleDraft).toContain('Documentation approved · ' + preview.documentationReference)
      await call('post', saleConfirmation).send({}).expect(400)
      await call('post', revisionPath + '/revisions').send({ approved: true }).expect(409)
      await call('post', '/quotations/' + created._id + '/revisions').send({ approved: true }).expect(409)
      await call('patch', reservationPath).send({ action: 'cancel' }).expect(409)
      expect((await call('get', reservationPath).expect(200)).body.data.saleClosed).toBe(true)
      await call('get', documentation).expect(200)
      await call('get', revisionPath + '/pdf').expect(200)
      expect(google).toHaveBeenCalledTimes(7)
      google.mockImplementationOnce(async (url, options) => {
        expect(url).toMatch(/messages\/send$/)
        const payload = JSON.parse(options.body)
        expect(payload.threadId).toBe('pdf-thread')
        const mime = Buffer.from(payload.raw, 'base64url').toString()
        expect(mime).toContain('In-Reply-To: <approved-r1@example.test>')
        expect(mime).toContain('Message-ID: <sale-confirmation-' + revision._id)
        return new Response(JSON.stringify({ id: 'sale-complete-mail', threadId: 'pdf-thread' }))
      })
      const approved = { approved: true, introduction: 'Thank you for choosing us.' }
      const confirmationMail = (await call('post', saleConfirmation).send(approved).expect(200)).body.data
      expect(confirmationMail).toMatchObject({ providerId: 'sale-complete-mail', deliveryStatus: 'Accepted' })
      expect(confirmationMail.body).toContain(approved.introduction)
      await call('post', saleConfirmation).send(approved).expect(200)
        .expect(result => expect(result.body.data._id).toBe(confirmationMail._id))
      const emailHistory = (await call('get', revisionPath + '/email').expect(200)).body.data.history
      expect(emailHistory.map(row => row._id)).toContain(confirmationMail._id)
      const closedReservation = (await call('get', reservationPath).expect(200)).body.data
      expect(closedReservation.messages.map(row => row._id)).toContain(confirmationMail._id)
      expect((await Lead.findById(lead.id)).enquiries[0].opportunity).toMatchObject({
        stage: 'Closed Won', sale: { bookedTotalMinor: 319970000 }
      })
      const revisions = (await call('get', revisionPath).expect(200)).body.data
      expect(revisions.displayStatus).toBe('Accepted')
      expect(revisions.versions.find(row => row._id === created._id).displayStatus).toBe('Superseded')
      const latestQuotes = (await call('get', '/quotations').expect(200)).body.data
      expect(latestQuotes.some(row => row._id === revision._id)).toBe(true)
      expect(latestQuotes.some(row => row._id === created._id)).toBe(false)
      expect(google).toHaveBeenCalledTimes(8)

      await Message.updateOne({ ...tenant, _id: documentMail._id }, { $set: { occurredAt: new Date(Date.now() + 60000) } })
      google.mockImplementationOnce(async (url, options) => {
        expect(url).toMatch(/messages\/send$/)
        const payload = JSON.parse(options.body)
        expect(payload.threadId).toBe('pdf-thread')
        expect(Buffer.from(payload.raw, 'base64url').toString()).toContain('In-Reply-To: ' + documentHeader)
        return Response.json({ id: 'manual-inbox-document-reply', threadId: 'pdf-thread' })
      })
      await call('post', '/inbox/reply').send({ channel: 'Email', leadId: lead.id, eventId: randomUUID(),
        threadId: 'pdf-thread', body: 'Thank you for the documents.' }).expect(200)
        .expect(result => expect(result.body.data).toMatchObject({ quotationId: revision._id,
          enquiryId: input.enquiryId, opportunityId: input.enquiryId, gmailNegotiationReply: true }))
    } finally {
      google.mockRestore()
      if (connection) {
        const { _id, ...fields } = connection
        await GmailConnection.replaceOne({ _id }, fields)
      } else await GmailConnection.deleteOne(tenant)
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete env[key]; else env[key] = value
    }
  })

  test('ranks viewed and shortlisted properties and restricts AI to approved non-commercial wording', async () => {
    const organization = await Organization.findById(organizations[0])
    const tenant = { organizationId: organization.id }
    const lead = await Lead.create({ ...tenant, name: 'Viewing quote customer', enquiries: [
      { title: 'Jumeirah Village Circle apartment', location: 'Jumeirah Village Circle', propertyType: 'Apartment', bedrooms: 2, intent: 'Purchase', budget: 900000 }
    ] })
    const enquiryId = lead.enquiries[0].id
    const [viewed, other] = await Product.create(['VIEWED', 'OTHER'].map(reference => ({
      ...tenant, reference: 'QT-' + reference, title: 'Jumeirah Village Circle 2 BHK apartment', location: 'Jumeirah Village Circle', price: 800000,
      attributes: { bedrooms: 2, propertyType: 'Apartment', purpose: 'Sale' }
    })))
    const staff = await User.findOne(tenant)
    await Appointment.create({
      ...tenant, leadId: lead.id, enquiryId, productId: viewed.id, employeeId: staff.id,
      startsAt: new Date(Date.now() - 60000), active: false, status: 'Completed'
    })
    const call = (method, path) => request(app)[method]('/api/v1/quotations' + path).set('Authorization', 'Bearer ' + tokens[0])
    const contextPath = '/context?' + new URLSearchParams({ leadId: lead.id, enquiryId })
    const context = (await call('get', contextPath).expect(200)).body.data
    expect(context.products[0]).toMatchObject({ _id: viewed.id, viewing: 'Viewing completed' })
    await call('patch', '/shortlist').send({ leadId: lead.id, enquiryId, productId: other.id, shortlisted: true }).expect(204)
    const updated = (await call('get', contextPath).expect(200)).body.data
    expect(updated.products[0]).toMatchObject({ _id: other.id, shortlisted: true })

    const config = { AI_PROVIDER: 'openai', DEMO_MODE: 'false', INTEGRATION_ORG_SLUG: organization.slug,
      OPENAI_MODEL: 'mock', OPENAI_API_KEY: 'mock' }
    const previous = Object.fromEntries(Object.keys(config).map(key => [key, env[key]]))
    Object.assign(env, config)
    const provider = jest.spyOn(globalThis, 'fetch')
    const phrase = 'Thank you for your interest. Please find the quotation details below.'
    const response = text => new Response(JSON.stringify({ output: [{ content: [{ type: 'output_text', text }] }] }))
    provider.mockResolvedValueOnce(response('Free transfer fees and AED 100 off.')).mockResolvedValueOnce(response(phrase))
    try {
      const input = { leadId: lead.id, enquiryId, productId: other.id }
      await call('post', '/introduction').send(input).expect(502)
      expect((await call('post', '/introduction').send(input).expect(200)).body.data.introduction).toBe(phrase)
    } finally {
      provider.mockRestore()
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete env[key]; else env[key] = value
    }
  })

  test('captures duplicate mock enquiries once and recommends only available tenant inventory', async () => {
    env.DEMO_MODE = 'true'
    env.WHATSAPP_PROVIDER = 'mock'
    env.AI_PROVIDER = 'mock'
    const asUser = (method, path, tenant = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[tenant])
    const payload = {
      channel: 'WhatsApp', eventId: randomUUID(), customer: 'Simulated buyer',
      address: '+12025550182', body: 'I would like a Marina apartment'
    }
    const first = await asUser('post', '/inbox/simulate').send(payload).expect(200)
    const repeat = await asUser('post', '/inbox/simulate').send(payload).expect(200)
    expect(repeat.body.data._id).toBe(first.body.data._id)
    const leadId = first.body.data.leadId
    expect(first.body.data.simulated).toBe(true)
    expect((await asUser('get', '/inbox', 1).expect(200)).body.data).toEqual([])
    await asUser('post', '/inbox/reply').send({ channel: 'WhatsApp', eventId: randomUUID(), body: 'Thanks', leadId }).expect(200)
    await asUser('post', '/assistant/recommendations', 1).send({ leadId }).expect(404)
    await Product.create([
      { organizationId: organizations[0], reference: 'MATCH', title: 'Marina apartment', price: 100, published: true },
      { organizationId: organizations[1], reference: 'OTHER-MATCH', title: 'Marina apartment', price: 1, published: true }
    ])
    const result = await asUser('post', '/assistant/recommendations').send({ leadId }).expect(200)
    expect(result.body.data.options[0].reference).toBe('MATCH')
    expect(result.body.data.options.map(option => option.reference)).not.toContain('OTHER-MATCH')
  })

  test('creates a single appointment reminder for the assigned employee', async () => {
    const now = new Date()
    const appointment = await Appointment.create({
      organizationId: organizations[0], employeeId: users[0], leadId: new mongoose.Types.ObjectId(),
      productId: new mongoose.Types.ObjectId(), startsAt: new Date(now.getTime() + 3600000), slots: [now],
      kind: 'Viewing', customerName: 'Reminder customer'
    })
    await Promise.all([buildAppointmentNotifications(now, organizations[0]), buildAppointmentNotifications(now, organizations[0])])
    const notification = await Notification.findOne({ appointmentId: appointment.id })
    expect(await Notification.countDocuments({ appointmentId: appointment.id })).toBe(1)
    const read = token => request(app).patch('/api/v1/notifications/' + notification.id + '/read').set('Authorization', 'Bearer ' + token)
    await read(tokens[1]).expect(404)
    await read(tokens[0]).expect(204)
    expect((await Notification.findById(notification.id)).readAt).toBeInstanceOf(Date)
  })

  transactionTest('closes a sale once and updates the held inventory in the same transaction', async () => {
    const asUser = (path, tenant = 0) => request(app).post('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[tenant])
    const lead = await Lead.create({
      organizationId: organizations[0], name: 'Closing customer', status: 'Converted',
      opportunity: { stage: 'Documentation', title: 'Sale', value: 10000 }
    })
    const product = await Product.create({
      organizationId: organizations[0], reference: 'CLOSING', title: 'Closing listing', price: 10000
    })
    const quote = await Quotation.create({
      organizationId: organizations[0], leadId: lead.id, productId: product.id, status: 'Approved',
      currency: 'AED', validUntil: new Date(Date.now() + 86400000), amounts: { total: 950001 }
    })
    const path = `/sales/${lead.id}/complete`
    const details = { quotationId: quote.id }
    await asUser(path, 1).send(details).expect(404)
    await asUser(path).send(details).expect(409)
    expect((await Lead.findById(lead.id)).opportunity.stage).toBe('Documentation')
    await asUser(`/products/${product.id}/reservation`).send({ leadId: lead.id, hours: 24 }).expect(201)
    await asUser(path).send(details).expect(409)
    const tenant = { organizationId: organizations[0] }
    const at = new Date()
    const expiresAt = new Date(Date.now() + 86400000)
    await Quotation.updateOne({ ...tenant, _id: quote.id }, { $set: { acceptance: {
      messageId: new mongoose.Types.ObjectId(), amountMinor: 950001, at
    } } })
    const org = await Organization.findById(tenant.organizationId)
    const { configuredDocumentation } = await import('../src/services/reservations.js')
    const checklist = configuredDocumentation(org.reservationSettings).map(item => ({ ...item, status: 'Verified' }))
    const workflow = await ReservationWorkflow.create({ ...tenant, leadId: lead.id, productId: product.id,
      opportunityId: lead.id, quotationId: quote.id, status: 'Approved', agreedAmountMinor: 950001, expiresAt,
      bookingMinor: 950001, paymentAmountMinor: 950001, paymentStatus: 'Verified', paymentReference: 'PAY-001',
      documentation: { startedAt: at, finalApprovedAt: at, finalApprovedBy: users[0], checklist } })
    await Product.updateOne({ ...tenant, _id: product.id }, { $set: { 'reservation.workflowId': workflow._id } })
    const successor = await Quotation.create({ ...tenant, leadId: lead.id, productId: product.id, status: 'Approved',
      originalQuotationId: quote._id, revisesId: quote._id, revisionNumber: 1 })
    await asUser(path).send(details).expect(409)
    await Quotation.updateOne({ ...tenant, _id: successor._id }, { $set: { status: 'Rejected' } })
    await Promise.all([asUser(path).send(details).expect(200), asUser(path).send(details).expect(200)])
    const completed = (await Lead.findById(lead.id)).opportunity
    expect(completed.history).toHaveLength(1)
    expect((await Lead.findById(lead.id)).activities.filter(item => item.kind === 'Sale')).toHaveLength(1)
    expect(completed.sale.completedAt).toBeInstanceOf(Date)
    expect(completed.sale.bookedTotalMinor).toBe(950001)
    expect((await Product.findById(product.id)).status).toBe('Sold')
  })

  test('keeps Family Villa historical replay and shared-thread ownership separate', async () => {
    const tenant = { organizationId: organizations[0] }
    const mailbox = 'phase-one-desk@example.test'
    const threadId = 'phase-one-family-villa'
    const [customer, other] = await Lead.create([
      { ...tenant, name: 'Existing customer', email: 'phase-one-customer@example.test', source: 'Manual' },
      { ...tenant, name: 'Other customer', email: 'phase-one-other@example.test', source: 'Manual' }
    ])
    const manual = await SupportTicket.create({ ...tenant, leadId: customer._id, customerEmail: customer.email, mailbox, threadId,
      subject: 'Family Villa handover', description: 'Closed before satisfaction follow-up', status: 'Closed', category: 'Handover' })
    const time = part => new Date('2026-12-04T' + part + 'Z')
    const replyParentId = '<older-handover@example.test>'
    const crmId = '<approved-followup@nexus-crm.invalid>'
    const actualId = '<gmail-rewrote-followup@example.test>'
    await Message.create({ ...tenant, leadId: customer._id, channel: 'Email', direction: 'Outbound', simulated: false,
      eventId: 'phase-one-approved-followup', providerMailbox: mailbox, providerId: 'phase-one-followup', threadId,
      subject: 'Re: Documentation for Family Villa', body: 'How was your experience?', recipients: [customer.email],
      occurredAt: time('21:16:04'), supportTicketId: manual._id, outboundHeader: crmId, replyParentId, deliveryStatus: 'Accepted',
      gmailRelevant: true })
    const incoming = (providerId, address, when, subject, body, extra = {}) => ({
      channel: 'Email', labelIds: ['INBOX'], labels: ['INBOX'], direction: 'Inbound',
      providerId, address, sender: address, recipients: [mailbox], threadId, occurredAt: time(when),
      subject, body, replyHeader: '<' + providerId + '@example.test>', attachments: [], ...extra
    })
    const mail = [
      incoming('phase-one-unlinked-older', customer.email, '18:53:20', 'Handover for Family Villa', 'Please share the keys collection process.'),
      { ...incoming('phase-one-followup', customer.email, '21:16:04', 'Re: Documentation for Family Villa', 'How was your experience?'),
        direction: 'Outbound', address: customer.email, recipients: [customer.email], sender: mailbox, labels: ['SENT'],
        replyHeader: actualId, inReplyTo: replyParentId },
      incoming('phase-one-positive', customer.email, '21:17:59', 'Re: Documentation for Family Villa', 'Everything went well, thank you.',
        { inReplyTo: actualId, references: [actualId] }),
      incoming('phase-one-other-participant', other.email, '21:19:00', 'Question about a separate purchase', 'Please send details.'),
      incoming('phase-one-unknown-participant', 'phase-one-unknown@example.test', '21:20:00', 'A separate customer support complaint',
        'This is a new issue with a repair.'),
      incoming('phase-one-separate-request', customer.email, '21:21:00', 'New warranty request', 'I have a separate issue with a repair.')
    ]
    const context = { tenant, client: { mailbox, thread: async () => mail }, legacy: false,
      settings: defaultGmailPolicy('real-estate'), counts: { imported: 0, skipped: 0, duplicates: 0, review: 0 } }
    for (let replay = 0; replay < 2; replay++) await syncGmailThreads(context, [{ id: threadId }])
    expect(await SupportTicket.countDocuments({ ...tenant, mailbox, threadId })).toBe(1)
    expect((await SupportTicket.findById(manual._id)).status).toBe('Closed')
    expect(await SupportMail.countDocuments({ ...tenant, ticketId: manual._id, providerId: 'phase-one-positive' })).toBe(1)
    expect(await Message.countDocuments({ ...tenant, providerMailbox: mailbox, providerId: 'phase-one-positive',
      leadId: customer._id, supportTicketId: manual._id })).toBe(1)
    expect(await Message.findOne({ ...tenant, providerId: 'phase-one-other-participant' })).toMatchObject({ leadId: other._id })
    expect(await Lead.countDocuments({ ...tenant, email: 'phase-one-unknown@example.test' })).toBe(0)
    expect(await Message.countDocuments({ ...tenant, providerId: 'phase-one-unlinked-older' })).toBe(0)
    const review = await GmailReview.findOne({ ...tenant, mailbox, threadId })
    expect(review.status).toBe('Pending')
    expect(review.reason).toMatch(/already has a support ticket|shared Gmail thread|matched to one support ticket/)
    expect(await Message.findOne({ ...tenant, providerId: 'phase-one-followup' })).toMatchObject({
      gmailMessageId: actualId, outboundHeader: crmId, replyParentId, providerId: 'phase-one-followup'
    })
    await expect(Message.create({ ...tenant, leadId: customer._id, channel: 'Email', direction: 'Inbound',
      body: 'duplicate', eventId: 'phase-one-duplicate', gmailIdentity: mailbox + ':phase-one-positive' }))
      .rejects.toMatchObject({ code: 11000 })
  })

  test('matches replies only to the delivered quotation version and rejects support or unsent parents', async () => {
    const { findQuotationReply } = await import('../src/services/negotiation.js')
    const tenant = { organizationId: organizations[0] }
    const lead = await Lead.create({ ...tenant, name: 'Phase 1 quote customer', email: 'phase1-quote@example.test' })
    const product = await Product.create({ ...tenant, title: 'Phase 1 listing', reference: 'PHASE1-QUOTE' })
    const [original, revision] = await Quotation.create([0, 1].map(i => ({
      ...tenant, leadId: lead._id, productId: product._id, productTitle: product.title, status: 'Approved',
      currency: 'AED', validUntil: new Date(Date.now() + 86400000), revisionNumber: i
    })))
    const mailbox = 'phase1-quotes-desk@example.test'
    const base = { ...tenant, leadId: lead._id, direction: 'Outbound', channel: 'Email', body: 'Approved offer', simulated: false,
      providerMailbox: mailbox, threadId: 'phase1-quote-thread', recipients: [lead.email], occurredAt: new Date(Date.now() - 1000) }
    await Message.create([
      { ...base, eventId: 'phase1-original', quotationId: original._id, providerId: 'original-sent', deliveryStatus: 'Accepted',
        outboundHeader: '<crm-quote@example.test>', gmailMessageId: '<gmail-original@example.test>' },
      { ...base, eventId: 'phase1-unsent', quotationId: revision._id, deliveryStatus: 'Unknown', outboundHeader: '<unsent@example.test>' },
      { ...base, eventId: 'phase1-support', quotationId: revision._id, supportTicketId: new mongoose.Types.ObjectId(),
        providerId: 'support-sent', deliveryStatus: 'Accepted', gmailMessageId: '<support@example.test>' }
    ])
    const reply = { ...base, direction: 'Inbound', senderAddress: lead.email, body: 'I accept.', subject: 'Re: offer',
      inReplyTo: '<gmail-original@example.test>', occurredAt: new Date() }
    expect(await findQuotationReply(tenant, reply, lead)).toMatchObject({ _id: original._id })
    expect(await findQuotationReply(tenant, { ...reply, inReplyTo: '<support@example.test>' }, lead)).toBeNull()
    expect(await findQuotationReply(tenant, { ...reply, quotationId: revision._id, inReplyTo: '<unsent@example.test>' }, lead)).toBeNull()
  })

  test('shares one durable refresh claim and rejects a stale OAuth handle after a reconnect', async () => {
    const tenant = { organizationId: organizations[1] }
    const mailbox = 'phase-one-refresh@example.test'
    const config = { DEMO_MODE: 'false', EMAIL_PROVIDER: 'gmail', ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret' }
    const before = Object.fromEntries(Object.keys(config).map(key => [key, env[key]]))
    const previous = await GmailConnection.findOne(tenant).select('+accessCipher +refreshCipher').lean()
    const google = jest.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      expect(url).toMatch(/oauth2.googleapis.com\/token$/)
      return new Response(JSON.stringify({ access_token: 'one-refreshed-token', expires_in: 3600 }))
    })
    Object.assign(env, config)
    try {
      await GmailConnection.updateOne(tenant, { $set: { email: mailbox, connectionVersion: 'fixture-version',
        disabled: false, reauthorizationRequired: false, expiresAt: new Date(0),
        accessCipher: seal('expired', tokenContext(tenant, 'access')),
        refreshCipher: seal('refresh', tokenContext(tenant, 'refresh')) } }, { upsert: true })
      const handles = await Promise.all(Array.from({ length: 8 }, () => gmailForTenant(tenant)))
      expect(await Promise.all(handles.map(handle => handle.getAccessToken()))).toEqual(Array(8).fill('one-refreshed-token'))
      expect(google).toHaveBeenCalledTimes(1)
      await GmailConnection.updateOne(tenant, { $set: { connectionVersion: 'new-fixture-version' } })
      await expect(handles[0].getAccessToken()).rejects.toMatchObject({ status: 409 })
      const connected = await gmailForTenant(tenant)
      expect(await connected.getAccessToken()).toBe('one-refreshed-token')
      await GmailConnection.updateOne(tenant, { $set: { disabled: true } })
      await expect(connected.getAccessToken()).rejects.toMatchObject({ status: 409 })
      expect(google).toHaveBeenCalledTimes(1)
    } finally {
      google.mockRestore()
      for (const [key, value] of Object.entries(before)) if (value === undefined) delete env[key]; else env[key] = value
      if (previous) {
        const { _id, ...fields } = previous
        await GmailConnection.replaceOne({ _id }, fields)
      } else await GmailConnection.deleteOne(tenant)
    }
  })

  test('requires a resolution and prevents other tenants from updating support tickets', async () => {
    const asUser = (method, path, tenant = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[tenant])
    const created = await asUser('post', '/support').send({
      customerName: 'Support customer', subject: 'Delivery question', description: 'Confirm the delivery date'
    }).expect(201)
    const id = created.body.data._id
    await asUser('patch', `/support/${id}/status`).send({ from: 'Open', to: 'Resolved' }).expect(400)
    const resolution = { from: 'Open', to: 'Resolved', resolution: 'Confirmed delivery date' }
    await asUser('patch', `/support/${id}/status`, 1).send(resolution).expect(404)
    await asUser('patch', `/support/${id}/status`).send(resolution).expect(200)
    expect((await asUser('get', '/support', 1).expect(200)).body.data).toEqual([])
  })

  transactionTest('links a specific completed sale and handles support Gmail, manual review, SLA and recovery', async () => {
    const tenant = { organizationId: new mongoose.Types.ObjectId(organizations[0]) }
    const call = (method, path, index = 0) => request(app)[method]('/api/v1' + path)
      .set('Authorization', 'Bearer ' + tokens[index])
    const staff = await User.create({ ...tenant, email: prefix + '-support@example.test', name: 'Support agent',
      role: 'support-agent', passwordHash: await bcrypt.hash(password, 4) })
    users.push(staff.id)
    const auth = await request(app).post('/api/v1/auth/login').send({ email: staff.email, password }).expect(200)
    const agent = (method, path) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + auth.body.data.accessToken)
    const customer = await Lead.create({ ...tenant, name: 'Post-sale customer', email: prefix + '-buyer@example.test',
      enquiries: [{ title: 'Marina purchase' }, { title: 'Garden purchase' }] })
    const completedAt = new Date(Date.now() - 86400000)
    const purchases = []
    for (const [index, enquiry] of customer.enquiries.entries()) {
      const title = ['North Marina House', 'South Garden Villa'][index]
      const product = await Product.create({ ...tenant, reference: 'SUPPORT-' + index, title, status: 'Sold', price: 900000 })
      const quote = await Quotation.create({ ...tenant, leadId: customer._id, enquiryId: enquiry._id, productId: product._id,
        productTitle: title, status: 'Approved', currency: 'AED', amounts: { total: 85000000 }, validUntil: new Date() })
      enquiry.opportunity = { stage: 'Closed Won', sale: {
        quotationId: quote._id, productId: product._id, bookedTotalMinor: 85000000, currency: 'AED', completedAt
      } }
      purchases.push({ product, quote })
    }
    await customer.save()
    const originalLead = (await Lead.findById(customer._id)).toObject()
    const originalProduct = (await Product.findById(purchases[1].product._id)).toObject()
    const originalQuote = (await Quotation.findById(purchases[1].quote._id)).toObject()
    await agent('patch', '/support/settings').send({}).expect(403)
    await call('patch', '/support/settings').send({ autoAssign: true, responseHours: 2, resolutionHours: 5, reminderHours: 1 }).expect(200)
    const options = (await call('get', '/support/options?q=Post-sale&leadId=' + customer.id).expect(200)).body.data
    expect(options.sales).toHaveLength(2)
    expect(options.customers[0]._id).toBe(customer.id)
    const legacy = await SupportTicket.create({ ...tenant, createdBy: users[0], customerName: 'Legacy customer',
      subject: 'Legacy service ticket', description: 'Manual linking', status: 'In progress' })
    const legacyPath = '/support/' + legacy.id
    await call('patch', legacyPath + '/links').send({ leadId: customer.id, quotationId: purchases[0].quote.id,
      enquiryId: customer.enquiries[1].id }).expect(409)
    await call('patch', legacyPath + '/links').send({ leadId: customer.id, quotationId: purchases[0].quote.id }).expect(204)
    expect((await call('get', legacyPath).expect(200)).body.data.ticket).toMatchObject({ status: 'In Progress',
      reference: 'SUP-' + legacy.id.toUpperCase(), propertyName: 'North Marina House' })

    const mailbox = 'support-desk@example.test'
    const event = (providerId, subject, body, address = customer.email, extra = {}) => ({
      direction: 'Inbound', providerId, sender: address, address, subject, body, occurredAt: new Date(),
      replyHeader: '<' + providerId + '@example.test>', labels: ['INBOX'], attachments: [], ...extra
    })
    const content = {
      'support-thread': [event('sup-issue', 'Repair at South Garden Villa', 'A pipe is leaking.', customer.email,
        { attachments: [{ key: '1', name: 'pipe.txt', size: 3 }] })],
      'ambiguous-thread': [event('sup-review', 'Handover question', 'Can you provide more details?')],
      'sales-thread': [event('new-sale', 'Property enquiry', 'I am interested in buying a new apartment with an investment budget.')],
      'expired-thread': [event('old-quote', 'Property offer', 'Thanks.\nOn Monday someone wrote:\n> This needs maintenance.')],
    }
    const context = { tenant, client: { mailbox, thread: async thread => content[thread] }, legacy: false,
      settings: defaultGmailPolicy('real-estate'), counts: { imported: 0, skipped: 0, duplicates: 0, review: 0 } }
    const threads = Object.keys(content).map(id => ({ id }))
    await syncGmailThreads(context, threads)
    await syncGmailThreads(context, threads)
    const ticket = await SupportTicket.findOne({ ...tenant, threadId: 'support-thread' })
    expect(ticket).toMatchObject({ leadId: customer._id, productId: purchases[1].product._id,
      quotationId: purchases[1].quote._id, assigneeId: staff._id, status: 'Assigned', category: 'Maintenance' })
    expect(await SupportMail.countDocuments({ ...tenant, ticketId: ticket._id })).toBe(1)
    expect(await Message.countDocuments({ ...tenant, providerId: 'sup-issue', supportTicketId: ticket._id })).toBe(1)
    expect(await SupportTicket.countDocuments({ ...tenant, threadId: 'sales-thread' })).toBe(0)
    const pending = await SupportTicket.findOne({ ...tenant, threadId: 'ambiguous-thread' })
    expect(pending.reviewPending).toBe(true)
    await agent('get', '/support/' + pending.id + '/email?kind=Acknowledgement').expect(409)
    await agent('patch', '/support/' + pending.id + '/details').send({ dismissReview: true }).expect(200)
    content['support-thread'].push(event('sup-reply', 'Re: Repair at South Garden Villa', 'It is still leaking.'))
    await syncGmailThreads(context, [{ id: 'support-thread' }])
    expect(await SupportMail.countDocuments({ ...tenant, ticketId: ticket._id })).toBe(2)

    const path = '/support/' + ticket.id
    await call('get', path, 1).expect(404)
    await agent('post', path + '/notes').send({ note: 'Ask maintenance staff to inspect the pipe.' }).expect(204)
    const file = (await agent('post', path + '/files').attach('attachment', Buffer.from('internal support file'), 'notes.txt').expect(201)).body.data
    await call('get', path + '/files/' + file._id, 1).expect(404)
    await agent('post', path + '/files').attach('attachment', Buffer.from('<!doctype html><script>example</script>'), 'notes.txt').expect(415)
    await agent('post', path + '/files').attach('attachment', Buffer.from('plain text disguised as a PDF'), 'notes.pdf').expect(415)
    await agent('post', path + '/files').attach('attachment', Buffer.alloc(5 * 1024 * 1024 + 1, 65), 'large.txt').expect(413)
    await agent('get', path + '/files/' + file._id).expect(200).expect(result => {
      expect(result.headers['cache-control']).toContain('no-store')
      expect(result.headers['content-security-policy']).toBe('sandbox')
      expect(result.headers['x-content-type-options']).toBe('nosniff')
      expect(result.headers['content-disposition']).toContain('notes.txt')
      expect(result.body.toString()).toBe('internal support file')
    })
    await agent('post', path + '/assist').expect(200).expect(result => {
      expect(result.body.data.summary).toBe('It is still leaking.')
    })
    await runSupportSla(new Date(+ticket.responseDueAt - 1800000))
    await runSupportSla(new Date(+ticket.resolutionDueAt + 1000))
    await runSupportSla(new Date(+ticket.resolutionDueAt + 1000))
    expect(await Notification.countDocuments({ ...tenant, supportTicketId: ticket._id, kind: 'Support escalation',
      employeeId: staff._id })).toBe(2)
    expect(await Notification.countDocuments({ ...tenant, supportTicketId: ticket._id, kind: 'Support assignment' })).toBe(1)
    expect(await Notification.countDocuments({ ...tenant, supportTicketId: ticket._id, kind: 'Support SLA reminder' })).toBe(1)
    await agent('get', '/notifications').expect(200).expect(result => {
      expect(result.body.data.some(row => row.supportTicketId === ticket.id)).toBe(true)
    })

    const envValues = { EMAIL_PROVIDER: 'gmail', DEMO_MODE: 'false', ENCRYPTION_KEY: randomBytes(32).toString('hex') }
    const oldEnv = Object.fromEntries(Object.keys(envValues).map(key => [key, env[key]]))
    const connection = await GmailConnection.findOne(tenant).select('+accessCipher +refreshCipher').lean()
    const google = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected provider call'))
    Object.assign(env, envValues)
    try {
      await GmailConnection.updateOne(tenant, { $set: { email: mailbox, disabled: false, reauthorizationRequired: false,
        accessCipher: seal('support-access', tokenContext(tenant, 'access')),
        refreshCipher: seal('support-refresh', tokenContext(tenant, 'refresh')), expiresAt: new Date(Date.now() + 3600000)
      } }, { upsert: true })
      const draft = (await agent('get', path + '/email?kind=Acknowledgement').expect(200)).body.data
      await agent('post', path + '/email').send({ ...draft, kind: 'Acknowledgement' }).expect(400)
      expect(google).not.toHaveBeenCalled()
      google.mockImplementationOnce(async (url, options) => {
        expect(url).toMatch(/messages\/send$/)
        const payload = JSON.parse(options.body)
        expect(payload.threadId).toBe('support-thread')
        expect(Buffer.from(payload.raw, 'base64url').toString()).toContain('In-Reply-To: <sup-reply@example.test>')
        throw new DOMException('Mock timeout', 'TimeoutError')
      })
      const approved = { ...draft, kind: 'Acknowledgement', approved: true }
      const sent = (await agent('post', path + '/email').send(approved).expect(202)).body.data
      const recovery = '/inbox/messages/' + sent._id + '/gmail-delivery'
      expect(sent.deliveryStatus).toBe('Unknown')
      await agent('post', path + '/email').send(approved).expect(200)
      await agent('patch', recovery).send({ action: 'retry' }).expect(409)
      google.mockImplementationOnce(async url => {
        expect(new URL(url).searchParams.get('q')).toBe('rfc822msgid:' + sent.outboundHeader)
        return new Response(JSON.stringify({ messages: [{ id: 'recovered-support', threadId: 'support-thread' }] }))
      })
      await agent('patch', recovery).send({ action: 'check' }).expect(200)
      expect((await SupportTicket.findById(ticket._id)).firstRespondedAt).toBeInstanceOf(Date)
      expect(google).toHaveBeenCalledTimes(2)
      const details = (await agent('get', path).expect(200)).body.data
      expect(details.incoming).toHaveLength(2)
      expect(details.outgoing[0].deliveryStatus).toBe('Accepted')
      const photoPath = path + '/incoming/' + details.incoming.find(row => row.providerId === 'sup-issue')._id + '/attachments/1'
      await call('get', photoPath, 1).expect(404)
      expect(google).toHaveBeenCalledTimes(2)
      google.mockImplementationOnce(async url => {
        expect(url).toMatch(/messages\/sup-issue\?format=full$/)
        return new Response(JSON.stringify({ payload: { parts: [{ partId: '1', filename: 'pipe.txt',
          body: { size: 3, data: Buffer.from('img').toString('base64url') } }] } }))
      })
      await agent('get', photoPath).expect(200).expect(result => {
        expect(result.headers['content-disposition']).toContain('pipe.txt')
        expect(result.body.toString()).toBe('img')
      })
      await SupportTicket.collection.updateOne({ _id: ticket._id }, { $unset: { cycle: '' } })
      const oldAttempt = new Date(Date.now() - 360000)
      const lookup = (mail, messages = []) => google.mockImplementationOnce(async url => {
        const query = new URL(url).searchParams
        expect(query.get('labelIds')).toBe('SENT')
        expect(query.get('q')).toBe('rfc822msgid:' + mail.outboundHeader)
        return new Response(JSON.stringify({ messages }))
      })
      const noRewrittenMatch = email => google.mockImplementationOnce(async url => {
        const query = new URL(url).searchParams
        expect(query.get('labelIds')).toBe('SENT')
        expect(query.get('q')).toContain('to:' + email.recipients[0])
        return new Response(JSON.stringify({ messages: [] }))
      })
      const kinds = ['Acknowledgement', 'Progress update', 'Resolution confirmation', 'Satisfaction follow-up']
      for (const [index, kind] of kinds.entries()) {
        const unique = 'support-retry-' + index
        const email = await Message.create({ ...tenant, supportTicketId: ticket._id, supportCycle: 0,
          supportEmailKind: kind, channel: 'Email', direction: 'Outbound', leadId: customer._id, simulated: false,
          eventId: unique, subject: 'Re: Repair at South Garden Villa', body: 'Previously approved ' + kind,
          sender: mailbox, recipients: [customer.email], threadId: 'support-thread', gmailCompose: false,
          replyHeader: '<sup-reply@example.test>', providerMailbox: mailbox, outboundHeader: '<' + unique + '@example.test>',
          deliveryStatus: 'Unknown', gmailSendAttemptAt: oldAttempt, gmailOriginalFailure: 'Google request failed (timeout).' })
        const recover = '/inbox/messages/' + email.id + '/gmail-delivery'
        await agent('patch', recover).send({ action: 'retry' }).expect(409)
        lookup(email)
        noRewrittenMatch(email)
        await agent('patch', recover).send({ action: 'check' }).expect(200)
          .expect(result => expect(result.body.data.gmailVerification).toBe('Missing'))
        if (index === 0) {
          google.mockRejectedValueOnce(new DOMException('Temporary lookup timeout', 'TimeoutError'))
          await agent('patch', recover).send({ action: 'retry' }).expect(200)
            .expect(result => expect(result.body.data).toMatchObject({ deliveryStatus: 'Unknown',
              gmailVerification: 'Error', gmailSendAttemptAt: oldAttempt.toISOString(), gmailOriginalFailure: 'Google request failed (timeout).' }))
        }
        if (index === 1) {
          lookup(email)
          google.mockResolvedValueOnce(new Response(JSON.stringify({ messages: [{ id: 'existing-' + unique }] })))
          google.mockImplementationOnce(async url => {
            expect(url).toMatch(/existing-support-retry-1\?format=full$/)
            return new Response(JSON.stringify({ id: 'existing-' + unique, threadId: 'support-thread', labelIds: ['SENT'],
              internalDate: String(Date.now()), payload: { mimeType: 'text/plain', body: { data: Buffer.from(email.body).toString('base64url') },
                headers: [{ name: 'From', value: mailbox }, { name: 'To', value: customer.email },
                  { name: 'Subject', value: email.subject }, { name: 'Message-ID', value: '<rewritten-at-gmail@example.test>' }] } }))
          })
        } else {
          lookup(email)
          noRewrittenMatch(email)
          google.mockImplementationOnce(async (url, options) => {
            expect(url).toMatch(/messages\/send$/)
            const payload = JSON.parse(options.body)
            const mime = Buffer.from(payload.raw, 'base64url').toString()
            expect(payload.threadId).toBe('support-thread')
            expect(mime).toContain('To: ' + customer.email)
            expect(mime).toContain('Message-ID: ' + email.outboundHeader)
            expect(mime).toContain('In-Reply-To: <sup-reply@example.test>')
            expect(mime).toContain(Buffer.from(email.body).toString('base64'))
            return new Response(JSON.stringify({ id: 'sent-' + unique, threadId: 'support-thread' }))
          })
        }
        await agent('patch', recover).send({ action: 'retry' }).expect(200)
          .expect(result => expect(result.body.data).toMatchObject({ _id: email.id, body: email.body, deliveryStatus: 'Accepted',
            providerId: (index === 1 ? 'existing-' : 'sent-') + unique,
            ...(index === 1 ? { gmailMessageId: '<rewritten-at-gmail@example.test>', outboundHeader: email.outboundHeader } : {}) }))
        await agent('patch', recover).send({ action: 'retry' }).expect(409)
      }
      const history = (await agent('get', path).expect(200)).body.data.outgoing
      expect(history.filter(mail => kinds.includes(mail.supportEmailKind) && mail.deliveryStatus === 'Accepted')).toHaveLength(5)
      const sentConversations = (await call('get', '/inbox/conversations?tab=sent&search=South%20Garden').expect(200)).body.data
      expect(sentConversations.find(row => row.threadId === 'support-thread').outgoing.status).toBe('Accepted')
    } finally {
      google.mockRestore()
      Object.assign(env, oldEnv)
      if (connection) {
        const { _id, ...fields } = connection
        await GmailConnection.replaceOne({ _id }, fields)
      } else await GmailConnection.deleteOne(tenant)
    }
    const move = (from, to, resolution) => agent('patch', path + '/status').send({ from, to, resolution })
    await move('Assigned', 'Closed').expect(400)
    await move('Assigned', 'In Progress').expect(200)
    await move('In Progress', 'Waiting for Customer').expect(200)
    await move('Waiting for Customer', 'Resolved').expect(400)
    await agent('patch', path + '/status').send({ from: 'Waiting for Customer', to: 'Resolved',
      resolution: 'Inspected and repaired the pipe. Internal contact details.',
      customerResolution: 'Our maintenance team repaired the pipe.' }).expect(200)
    const resolutionDraft = (await agent('get', path + '/email?kind=Resolution%20confirmation').expect(200)).body.data.body
    expect(resolutionDraft).toContain('Our maintenance team repaired the pipe.')
    expect(resolutionDraft).not.toContain('Internal contact details')
    expect(resolutionDraft).toContain('South Garden Villa')
    await move('Resolved', 'Closed').expect(200)
    await SupportTicket.updateOne({ _id: ticket._id }, { $set: { nativeGmailThread: false } })
    const followup = await Message.create({ ...tenant, supportTicketId: ticket._id, leadId: customer._id,
      direction: 'Outbound', channel: 'Email', eventId: 'satisfaction-thread-fixture', body: 'How did we do?', simulated: false,
      providerId: 'gmail-sent-followup', providerMailbox: mailbox, threadId: 'support-thread', recipients: [customer.email],
      outboundHeader: '<nexus-followup@example.test>', deliveryStatus: 'Accepted', occurredAt: new Date(Date.now() - 3000) })
    const gmailParent = '<rewritten-by-gmail@example.test>'
    content['support-thread'] = [
      { ...event(followup.providerId, 'Re: Repair at South Garden Villa', followup.body),
        direction: 'Outbound', replyHeader: gmailParent, occurredAt: followup.occurredAt },
      event('positive-feedback', 'Re: Repair at South Garden Villa', 'Thanks, everything was great.', customer.email,
        { inReplyTo: gmailParent, references: [gmailParent] })
    ]
    await syncGmailThreads(context, [{ id: 'support-thread' }])
    await syncGmailThreads(context, [{ id: 'support-thread' }])
    expect(await Message.countDocuments({ ...tenant, providerId: 'positive-feedback', threadId: 'support-thread',
      direction: 'Inbound', supportTicketId: ticket._id, leadId: customer._id })).toBe(1)
    expect(await SupportMail.countDocuments({ ...tenant, ticketId: ticket._id, providerId: 'positive-feedback' })).toBe(1)
    expect(await SupportTicket.countDocuments({ ...tenant, threadId: 'support-thread' })).toBe(1)
    expect(await Lead.countDocuments({ ...tenant, email: customer.email })).toBe(1)
    expect((await SupportTicket.findById(ticket._id)).status).toBe('Closed')
    const conversations = (await call('get', '/inbox/conversations?tab=inbox&search=South%20Garden').expect(200)).body.data
    expect(conversations.find(row => row.threadId === 'support-thread')).toMatchObject({ preview: 'Thanks, everything was great.' })
    const otherTicket = await SupportTicket.create({ ...tenant, leadId: customer._id, customerEmail: customer.email,
      subject: 'Unrelated ticket on the same Gmail thread', description: 'Separate issue', mailbox, threadId: 'support-thread',
      nativeGmailThread: true, status: 'Closed' })
    const misrouted = { ...content['support-thread'][1], providerId: 'misrouted-positive-feedback' }
    await SupportMail.create({ ...tenant, mailbox, ticketId: otherTicket._id, providerId: misrouted.providerId,
      threadId: 'support-thread', sender: customer.email, subject: misrouted.subject, body: misrouted.body })
    await Message.create({ ...tenant, supportTicketId: otherTicket._id, leadId: customer._id,
      direction: 'Inbound', channel: 'Email', eventId: 'misrouted-feedback', body: misrouted.body, simulated: false,
      providerId: misrouted.providerId, providerMailbox: mailbox, threadId: 'support-thread', senderAddress: customer.email,
      deliveryStatus: 'Received' })
    content['support-thread'].push(misrouted)
    await syncGmailThreads(context, [{ id: 'support-thread' }])
    expect(await SupportMail.findOne({ ...tenant, providerId: misrouted.providerId })).toMatchObject({
      ticketId: ticket._id, previousTicketId: otherTicket._id
    })
    expect(await Message.findOne({ ...tenant, providerId: misrouted.providerId })).toMatchObject({ supportTicketId: ticket._id })
    expect((await SupportTicket.findById(otherTicket._id)).status).toBe('Closed')
    const olderReply = { ...content['support-thread'][1], providerId: 'support-only-reply' }
    await SupportMail.create({ ...tenant, mailbox, ticketId: ticket._id, providerId: olderReply.providerId,
      threadId: 'support-thread', sender: customer.email, subject: olderReply.subject, body: olderReply.body })
    content['support-thread'].push(olderReply)
    await syncGmailThreads(context, [{ id: 'support-thread' }])
    expect(await Message.countDocuments({ ...tenant, providerId: olderReply.providerId, supportTicketId: ticket._id })).toBe(1)
    const report = (await agent('get', '/support/report').expect(200)).body.data
    expect(report.statuses.Closed).toBeGreaterThanOrEqual(1)
    expect(report.responseMs).not.toBeNull()
    expect(report.resolutionMs).not.toBeNull()
    await move('Closed', 'Open').expect(200)
    await agent('get', '/support?q=' + ticket.reference + '&priority=Normal&status=Open').expect(200)
      .expect(result => expect(result.body.total).toBe(1))
    const finalEnquiries = (await Lead.findById(customer._id)).toObject().enquiries
    expect(finalEnquiries).toHaveLength(3)
    expect(finalEnquiries.slice(0, 2).map(row => row.opportunity)).toEqual(originalLead.enquiries.map(row => row.opportunity))
    expect((await Product.findById(purchases[1].product._id)).toObject()).toEqual(originalProduct)
    expect((await Quotation.findById(purchases[1].quote._id)).toObject()).toEqual(originalQuote)
  })

  test('authenticates provider callbacks and routes Twilio callers through IVR', async () => {
    const org = await Organization.findById(organizations[0])
    const configuration = {
      DEMO_MODE: 'false', WHATSAPP_PROVIDER: 'meta', WHATSAPP_APP_SECRET: 'test-meta-secret',
      WHATSAPP_PHONE_NUMBER_ID: '1234', INTEGRATION_ORG_SLUG: org.slug, WHATSAPP_VERIFY_TOKEN: 'test-verify',
      TELEPHONY_PROVIDER: 'twilio', TWILIO_AUTH_TOKEN: 'test-twilio-secret', TWILIO_ACCOUNT_SID: 'AC' + '0'.repeat(32),
      TWILIO_PHONE_NUMBER: '+12025550124', TWILIO_SALES_NUMBER: '+12025550198', BACKEND_URL: 'https://voice.example.test'
    }
    const previous = Object.fromEntries(Object.keys(configuration).map(key => [key, env[key]]))
    Object.assign(env, configuration)
    try {
      const payload = JSON.stringify({ object: 'whatsapp_business_account', entry: [{
        id: env.WHATSAPP_BUSINESS_ACCOUNT_ID, changes: [{ field: 'messages', value: {
          metadata: { phone_number_id: '1234' }, messages: [{ id: 'wamid.test', from: '12025550199',
            type: 'text', timestamp: String(Math.floor(Date.now() / 1000)), text: { body: 'Viewing enquiry' } }]
        } }]
      }] })
      const signature = 'sha256=' + createHmac('sha256', env.WHATSAPP_APP_SECRET).update(payload).digest('hex')
      const meta = header => request(app).post('/webhooks/whatsapp').type('application/json').set('X-Hub-Signature-256', header).send(payload)
      await meta('sha256=invalid').expect(403)
      await meta(signature).expect(204)
      await meta(signature).expect(204)
      expect(await Message.countDocuments({ organizationId: org.id, providerId: 'wamid.test' })).toBe(1)

      const signed = (path, fields) => {
        const form = { AccountSid: env.TWILIO_ACCOUNT_SID, CallSid: 'CA' + '1'.repeat(32),
          From: '+12025550195', To: env.TWILIO_PHONE_NUMBER, ...fields }
        const signature = twilio.getExpectedTwilioSignature(env.TWILIO_AUTH_TOKEN, env.BACKEND_URL + path, form)
        return request(app).post(path).type('form').set('X-Twilio-Signature', signature).send(form)
      }
      const start = await signed('/webhooks/twilio/incoming-call').expect(200)
      expect(start.text).toContain('Press 1 for sales or 2 for customer support.')
      const route = await signed('/webhooks/twilio/ivr', { Digits: '1' }).expect(200)
      expect(route.text).toContain('+12025550198')
      const missed = await signed('/webhooks/twilio/dial-status', { DialCallStatus: 'no-answer' }).expect(200)
      expect(missed.text).toContain('No agent could take your call')
      expect(await Message.countDocuments({ organizationId: org.id, providerId: 'CA' + '1'.repeat(32) })).toBe(3)
      expect(await Message.countDocuments({ organizationId: organizations[1], providerId: 'wamid.test' })).toBe(0)
    } finally {
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete env[key]; else env[key] = value
    }
  })

  test('persists automation settings per tenant and applies the configured window', async () => {
    const organizationId = organizations[0]
    const update = request(app).put('/api/v1/automation').set('Authorization', 'Bearer ' + tokens[0])
    await update.send({ reminderEnabled: true, reminderHours: 1, followUpEnabled: false }).expect(200)
    const other = await request(app).get('/api/v1/automation').set('Authorization', 'Bearer ' + tokens[1]).expect(200)
    expect(other.body.data.reminderHours).toBe(24)
    const now = new Date()
    const appointment = await Appointment.create({
      organizationId, employeeId: users[0], leadId: new mongoose.Types.ObjectId(), productId: new mongoose.Types.ObjectId(),
      startsAt: new Date(now.getTime() + 3 * 3600000), slots: [now], kind: 'Viewing'
    })
    await buildAppointmentNotifications(now, organizationId)
    expect(await Notification.countDocuments({ appointmentId: appointment.id })).toBe(0)
    await buildAppointmentNotifications(new Date(now.getTime() + 2 * 3600000), organizationId)
    expect(await Notification.countDocuments({ appointmentId: appointment.id })).toBe(1)
  })

  test('reports enquiry and legacy sales by completed UTC timestamp with identical JSON and CSV revenue', async () => {
    const tenant = { organizationId: organizations[0] }
    const day = '2026-08-12'
    const [listing, fictional] = await Product.create([
      { ...tenant, reference: 'REPORT-ACTUAL', title: 'Actual listing' },
      { ...tenant, reference: 'REPORT-DEMO', title: 'Fictional listing', fictional: true }
    ])
    const sale = (completedAt, bookedTotalMinor, currency = 'AED', evidence = {}) => ({
      stage: 'Closed Won', value: 9999999, sale: { completedAt: new Date(completedAt), bookedTotalMinor, currency, ...evidence }
    })
    const verified = { productId: listing._id, paymentReference: 'BANK-01' }
    const fixtures = await Lead.create([
      { ...tenant, name: 'Multiple booked deals', createdAt: new Date('2025-01-01'), budget: 123456,
        opportunity: sale(day + 'T00:00:00.000Z', 200000, 'AED', verified),
        enquiries: [
          { opportunity: sale(day + 'T11:00:00.000Z', 319970000, 'AED', { productId: fictional._id }) },
          { opportunity: sale(day + 'T23:59:59.999Z', 50000, 'AED', { ...verified, paymentReference: ' DEMO-PAY-01 ' }) },
          { opportunity: sale('2026-08-13T00:00:00.000Z', 90000) },
          { opportunity: sale('2026-08-11T23:59:59.999Z', 80000) },
          { opportunity: { ...sale(day + 'T12:00:00.000Z', 9000000), stage: 'Negotiation' } }
        ] },
      { ...tenant, name: 'Other currency', enquiries: [{ opportunity: sale(day + 'T12:00:00.000Z', 12345, 'USD') }] },
      { organizationId: organizations[1], name: 'Other tenant', opportunity: sale(day + 'T12:00:00.000Z', 9900000) }
    ])
    const get = (path, org = 0) => request(app).get('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[org])
    try {
      const uri = '/reports/activity?from=' + day + '&through=' + day
      const rows = (await get(uri).expect(200)).body.data.filter(row => row.category === 'Sales completed')
      expect(rows).toEqual([
        { category: 'Sales completed', group: 'AED', count: 1, scope: 'Selected UTC dates', currency: 'AED',
          revenueMinor: 200000, revenueMajor: '2000.00', revenueType: 'Actual' },
        { category: 'Sales completed', group: 'AED', count: 2, scope: 'Selected UTC dates', currency: 'AED',
          revenueMinor: 320020000, revenueMajor: '3200200.00', revenueType: 'Demonstration' },
        { category: 'Sales completed', group: 'USD', count: 1, scope: 'Selected UTC dates', currency: 'USD',
          revenueMinor: 12345, revenueMajor: '123.45', revenueType: 'Unclassified' }
      ])
      const csv = (await get(uri + '&format=csv').expect(200)).text.split('\r\n')
      expect(csv[0]).toContain('"Currency","Revenue type","Booked revenue (major units)"')
      expect(csv.filter(line => line.startsWith('"Sales completed"'))).toEqual(rows.map(row => [
        row.category, row.group, row.count, row.scope, day, day, row.currency, row.revenueType, row.revenueMajor
      ].map(value => '"' + value + '"').join(',')))
      const booked = (await get('/dashboard').expect(200)).body.data.bookedSales
      expect(booked.find(row => row._id === 'USD')).toEqual({ _id: 'USD', count: 1, bookedTotalMinor: 12345 })
    } finally {
      await Lead.deleteMany({ _id: { $in: fixtures.map(lead => lead._id) } })
      await Product.deleteMany({ _id: { $in: [listing._id, fictional._id] } })
    }
  })

  test('reports one current status per support ticket and dates recorded transitions independently', async () => {
    const tenant = { organizationId: organizations[1] }
    const day = '2026-08-12'
    const event = (action, detail, at) => ({ action, detail, at: new Date(at) })
    const rows = await SupportTicket.create([
      { ...tenant, subject: 'Existing ticket', description: 'Test transition history', status: 'Closed',
        createdAt: new Date('2026-08-11T23:59:59.999Z'), audit: [
          event('Assigned', 'Agent', day + 'T00:00:00.000Z'),
          event('Status changed', 'Assigned → In Progress', day + 'T10:00:00.000Z'),
          event('Status changed', 'In Progress → Resolved · Repair completed', day + 'T23:59:59.999Z'),
          event('Status changed', 'Resolved → Closed', '2026-08-13T00:00:00.000Z')
        ] },
      { ...tenant, subject: 'New ticket', description: 'Test date boundaries', status: 'In progress',
        createdAt: new Date(day + 'T08:00:00.000Z'),
        audit: [event('Updated ticket details', '{"status":"Assigned"}', day + 'T09:00:00.000Z')] }
    ])
    const get = path => request(app).get('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[1])
    try {
      const url = '/reports/activity?from=' + day + '&through=' + day
      const report = (await get(url).expect(200)).body.data
      const current = report.filter(row => row.category === 'Current support tickets')
      const dashboard = (await get('/support/report').expect(200)).body.data.statuses
      expect(Object.fromEntries(current.map(row => [row.group, row.count]))).toEqual(
        Object.fromEntries(Object.entries(dashboard).filter(([, count]) => count > 0))
      )
      expect(current).toEqual([
        { category: 'Current support tickets', group: 'In Progress', count: 1, scope: 'Current snapshot (all dates)' },
        { category: 'Current support tickets', group: 'Closed', count: 1, scope: 'Current snapshot (all dates)' }
      ])
      const historical = report.filter(row => row.category === 'Historical support activity')
      expect(historical.map(({ group, count }) => [group, count])).toEqual([
        ['Tickets created', 1], ['Entered Assigned', 2], ['Entered In Progress', 1], ['Entered Resolved', 1]
      ])
      const csv = (await get(url + '&format=csv').expect(200)).text.split('\r\n')
      for (const row of [...historical, ...current]) {
        const dates = row.scope === 'Selected UTC dates' ? [day, day] : ['', '']
        const line = [row.category, row.group, row.count, row.scope, ...dates, '', '', ''].map(value => '"' + value + '"').join(',')
        expect(csv).toContain(line)
      }
    } finally {
      await SupportTicket.deleteMany({ _id: { $in: rows.map(row => row._id) } })
    }
  })

  test('search and CSV reporting stay tenant-scoped and preserve literal search terms', async () => {
    const asUser = (path, tenant = 0) => request(app).get('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[tenant])
    await Product.create({ organizationId: organizations[0], reference: 'QUERY-1', title: 'Literal .* property', price: 20 })
    await Lead.create({ organizationId: organizations[0], name: 'Report lead', source: '=UNTRUSTED' })
    const own = await asUser('/search?q=' + encodeURIComponent('.*')).expect(200)
    expect(own.body.data.map(item => item.detail)).toEqual(['QUERY-1'])
    const other = await asUser('/search?q=' + encodeURIComponent('.*'), 1).expect(200)
    expect(other.body.data).toEqual([])
    const today = new Date().toISOString().slice(0, 10)
    const url = `/reports/activity?from=${today}&through=${today}&format=csv`
    const csv = await asUser(url).expect(200)
    expect(csv.headers['content-type']).toContain('text/csv')
    expect(csv.text).toContain("'=UNTRUSTED")
    const remoteCsv = await asUser(url, 1).expect(200)
    expect(remoteCsv.text).not.toContain('UNTRUSTED')
  })

  test('connects Gmail with browser-bound single-use PKCE, refreshes tokens, and handles attachments', async () => {
    const scope = {
      DEMO_MODE: 'false', EMAIL_PROVIDER: 'gmail', FRONTEND_URL: 'http://localhost:5173',
      GOOGLE_CLIENT_ID: 'mock-client', GOOGLE_CLIENT_SECRET: 'mock-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:5000/api/integrations/gmail/callback',
      ENCRYPTION_KEY: randomBytes(32).toString('hex'), INTEGRATION_ORG_SLUG: ''
    }
    const previous = Object.fromEntries(Object.keys(scope).map(key => [key, env[key]]))
    Object.assign(env, scope)
    const settings = '/api/v1/integrations/gmail'
    const auth = (method, path, tenant = 0) => request(app)[method](path).set('Authorization', 'Bearer ' + tokens[tenant])
    const token = (data, status = 200) => new Response(JSON.stringify(data), { status })
    let authorizationUrl
    const gmailMessage = (id, threadId, from, to, snippet, labelIds = ['INBOX'], offset = 0) => ({
      id, threadId, snippet, labelIds, internalDate: String(Date.now() + offset * 10000),
      payload: { headers: [{ name: 'From', value: from }, { name: 'To', value: to }, { name: 'Subject', value: 'Question' },
        { name: 'Message-ID', value: '<fixture@example.test>' }] }
    })
    let refreshCount = 0
    let showDirectSent = false
    const listed = []
    const historicalPages = []
    const directSubject = 'Property enquiry - 2 BHK apartment in Dubai'
    const directBody = 'I am interested in purchasing a 2 BHK apartment in Dubai. My budget is AED 900,000. Please share available properties and arrange a viewing.'
    const google = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        const form = options.body
        if (form.get('grant_type') === 'authorization_code') {
          const { createHash } = await import('node:crypto')
          expect(createHash('sha256').update(form.get('code_verifier')).digest('base64url')).toBe(authorizationUrl.searchParams.get('code_challenge'))
          expect(form.get('redirect_uri')).toBe(scope.GOOGLE_REDIRECT_URI)
          return token({ access_token: 'initial-access', refresh_token: 'first-refresh', expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send' })
        }
        expect(form.get('refresh_token')).toBe('first-refresh')
        refreshCount++
        return token({ access_token: 'refreshed-access', expires_in: 3600 })
      }
      if (url.endsWith('/profile')) return token({ emailAddress: 'Desk@example.test' })
      if (url.endsWith('/labels')) return token({ labels: [{ id: 'Label_1', name: 'CRM' }] })
      if (url.includes('/threads?')) {
        expect(options.headers.Authorization).toBe('Bearer refreshed-access')
        const params = new URL(url).searchParams
        const label = params.get('labelIds')
        const page = params.get('pageToken')
        listed.push({ label, page })
        if (params.get('maxResults') === '1') {
          historicalPages.push({ label, page })
          if (label === 'SENT' && !page) return token({ threads: [{ id: 'direct-sent-thread' }], nextPageToken: 'historical-sent' })
          return token({ threads: [] })
        }
        if (label === 'INBOX') return token({ threads: page ? [] : [{ id: 'oauth-thread' }, { id: 'irrelevant-thread' }, { id: 'review-thread' }], ...(!page ? { nextPageToken: 'older-inbox' } : {}) })
        if (label === 'SENT') return token({ threads: !page && showDirectSent ? [{ id: 'direct-sent-thread' }] : [], ...(!page ? { nextPageToken: 'older-sent' } : {}) })
        expect(label).toBe('Label_1')
        return token({ threads: [] })
      }
      if (url.includes('/threads/direct-sent-thread?')) {
        const message = gmailMessage('direct-sent-id', 'direct-sent-thread', 'desk@example.test', 'new-buyer@example.test', directBody, ['SENT'])
        message.payload.headers.find(header => header.name === 'Subject').value = directSubject
        return token({ messages: [message] })
      }
      if (url.includes('/threads/oauth-thread?')) {
        const inbound = gmailMessage('fixture-oauth-mail', 'oauth-thread', 'buyer-oauth@example.test', 'desk@example.test', 'Please send details')
        inbound.payload.parts = [{ partId: '1', filename: 'details.txt', body: { attachmentId: 'attachment-id', size: 9 } }]
        return token({ messages: [
          inbound,
          gmailMessage('historical-sent', 'oauth-thread', 'desk@example.test', 'buyer-oauth@example.test', 'Here is the prior quote', ['SENT'], 1)
        ] })
      }
      if (url.includes('/threads/irrelevant-thread?')) return token({ messages: [
        gmailMessage('personal-mail', 'irrelevant-thread', 'personal@example.test', 'desk@example.test', 'Weekly digest. Unsubscribe here'),
        gmailMessage('personal-sent', 'irrelevant-thread', 'desk@example.test', 'personal@example.test', 'Family meeting', ['SENT'])
      ] })
      if (url.includes('/threads/review-thread?')) return token({ messages: [
        gmailMessage('uncertain-mail', 'review-thread', 'uncertain@example.test', 'desk@example.test', 'I would like an apartment')
      ] })
      if (url.includes('/attachments/')) return token({ data: Buffer.from('test-file').toString('base64url') })
      if (url.endsWith('/messages/send')) {
        const { raw, threadId } = JSON.parse(options.body)
        const mime = Buffer.from(raw, 'base64url').toString('utf8')
        expect(mime).toContain('From: desk@example.test')
        if (!threadId) {
          expect(mime).toContain(Buffer.from('New quotation').toString('base64'))
          expect(mime).not.toContain('In-Reply-To:')
          return token({ id: 'oauth-compose', threadId: 'new-thread' })
        }
        expect(threadId).toBe('oauth-thread')
        expect(mime).toContain('Content-Type: multipart/mixed')
        expect(mime).toContain(Buffer.from('test-upload').toString('base64'))
        return token({ id: 'oauth-reply', threadId: 'oauth-thread' })
      }
      if (url.includes('/fixture-oauth-mail?')) return token({ id: 'fixture-oauth-mail', threadId: 'oauth-thread', snippet: 'Please send details', payload: {
        headers: [{ name: 'From', value: 'buyer-oauth@example.test' }, { name: 'Subject', value: 'Question' },
          { name: 'Message-ID', value: '<fixture@example.test>' }],
        parts: [{ partId: '1', filename: 'details.txt', body: { attachmentId: 'attachment-id', size: 9 } }]
      } })
      throw new Error('Unexpected provider request')
    })
    try {
      const start = await auth('post', settings + '/connect').expect(200)
      const cookie = start.headers['set-cookie'][0].split(';')[0]
      expect(start.headers['set-cookie'][0]).toContain('HttpOnly')
      authorizationUrl = new URL(start.body.data.authorizationUrl)
      expect(authorizationUrl.origin).toBe('https://accounts.google.com')
      expect(authorizationUrl.searchParams.get('access_type')).toBe('offline')
      expect(authorizationUrl.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send')
      const callback = '/api/integrations/gmail/callback?code=fixture&state=' + authorizationUrl.searchParams.get('state')
      const rejected = await request(app).get(callback).expect(303)
      expect(rejected.headers.location).toContain('gmail=invalid_state')
      expect(google).not.toHaveBeenCalled()
      const connected = await request(app).get(callback).set('Cookie', cookie).expect(303)
      expect(connected.headers.location).toBe('http://localhost:5173/integrations?gmail=connected')
      const replay = await request(app).get(callback).set('Cookie', cookie).expect(303)
      expect(replay.headers.location).toContain('gmail=invalid_state')
      const org = { organizationId: organizations[0] }
      let stored = await GmailConnection.findOne(org).select('+accessCipher +refreshCipher').lean()
      expect(stored.email).toBe('desk@example.test')
      expect(JSON.stringify(stored)).not.toMatch(/initial-access|first-refresh/)
      const status = await auth('get', settings + '/status').expect(200)
      expect(status.body.data).toMatchObject({ status: 'connected', email: 'desk@example.test', canConnect: true })
      const other = await auth('get', settings + '/status', 1).expect(200)
      expect(other.body.data.email).toBeNull()
      const manager = await User.create({
        organizationId: organizations[0], name: 'OAuth test manager', email: `${prefix}-oauth-manager@example.test`,
        role: 'sales-manager', passwordHash: await bcrypt.hash(password, 4)
      })
      users.push(manager.id)
      const managerLogin = await request(app).post('/api/v1/auth/login').send({ email: manager.email, password }).expect(200)
      await request(app).post(settings + '/connect').set('Authorization', 'Bearer ' + managerLogin.body.data.accessToken).expect(403)
      const reconnect = await auth('post', settings + '/connect').expect(200)
      const reconnectState = new URL(reconnect.body.data.authorizationUrl).searchParams.get('state')
      const reconnectCookie = reconnect.headers['set-cookie'][0].split(';')[0]
      const denied = await request(app).get('/api/integrations/gmail/callback?error=access_denied&state=' + reconnectState)
        .set('Cookie', reconnectCookie).expect(303)
      expect(denied.headers.location).toContain('gmail=denied')
      expect((await auth('get', settings + '/status').expect(200)).body.data.status).toBe('connected')
      await GmailConnection.updateOne(org, { $set: { expiresAt: new Date(0) } })
      const buyer = await Lead.create({ ...org, name: 'Known buyer', email: 'buyer-oauth@example.test', source: 'Manual' })
      const sync = await auth('post', '/api/v1/inbox/gmail/sync').send({}).expect(200)
      expect(sync.body.data).toMatchObject({ imported: 2, skipped: 2, review: 1 })
      expect(listed).toEqual(expect.arrayContaining([{ label: 'INBOX', page: null }, { label: 'SENT', page: null }]))
      expect(sync.body.data.nextPageToken).toBeTruthy()
      showDirectSent = true
      await auth('post', '/api/v1/inbox/gmail/sync').send({ pageToken: sync.body.data.nextPageToken }).expect(200)
      expect(listed).toEqual(expect.arrayContaining([{ label: 'INBOX', page: 'older-inbox' }, { label: 'SENT', page: 'older-sent' }]))
      expect(await Lead.exists({ ...org, email: 'new-buyer@example.test' })).toBeNull()
      const fresh = await auth('post', '/api/v1/inbox/gmail/sync').send({}).expect(200)
      expect(fresh.body.data.imported).toBe(1)
      const directSent = await auth('get', '/api/v1/inbox/conversations?tab=sent&search=' + encodeURIComponent(directSubject)).expect(200)
      expect(directSent.body.data).toHaveLength(1)
      expect(directSent.body.data[0]).toMatchObject({ subject: directSubject, leadId: { email: 'new-buyer@example.test' } })
      expect(await Lead.exists({ ...org, email: 'personal@example.test' })).toBeNull()
      expect(await Lead.exists({ ...org, email: 'uncertain@example.test' })).toBeNull()
      const duplicate = await auth('post', '/api/v1/inbox/gmail/sync').send({}).expect(200)
      expect(duplicate.body.data).toMatchObject({ imported: 0, duplicates: 3 })
      const sent = await auth('get', '/api/v1/inbox/conversations?tab=sent&channel=Email&search=known').expect(200)
      const grouped = sent.body.data.find(record => record.threadId === 'oauth-thread')
      expect(grouped.leadId._id).toBe(buyer.id)
      const conversation = '/api/v1/inbox/conversation?conversation=' + encodeURIComponent(grouped._id)
      const history = await auth('get', conversation).expect(200)
      expect(history.body.data.map(message => message.direction)).toEqual(['Inbound', 'Outbound'])
      expect((await auth('get', conversation, 1).expect(200)).body.data).toEqual([])
      await auth('patch', '/api/v1/inbox/conversation/read').send({ conversation: grouped._id }).expect(204)
      const read = await auth('get', '/api/v1/inbox/conversations?tab=all&channel=Email&search=known').expect(200)
      expect(read.body.data.find(record => record.threadId === 'oauth-thread').unread).toBe(0)
      const reviewed = await auth('get', '/api/v1/inbox/gmail/review').expect(200)
      expect(reviewed.body.data.map(item => item.address)).toEqual(['uncertain@example.test'])
      await auth('patch', '/api/v1/inbox/gmail/review/' + reviewed.body.data[0]._id).send({ action: 'approve' }).expect(200)
      expect(await Lead.exists({ ...org, email: 'uncertain@example.test' })).not.toBeNull()
      expect(refreshCount).toBe(1)
      const message = await Message.findOne({ ...org, providerId: 'fixture-oauth-mail' })
      expect(message.providerMailbox).toBe('desk@example.test')
      const download = '/api/v1/inbox/messages/' + message.id + '/attachments/1'
      const file = await auth('get', download).expect(200)
      expect(file.headers['content-disposition']).toContain('details.txt')
      expect(file.body.toString()).toBe('test-file')
      await auth('post', '/api/v1/inbox/reply').field('eventId', randomUUID()).field('channel', 'Email')
        .field('leadId', String(message.leadId)).field('body', 'A reply')
        .attach('attachment', Buffer.from('test-upload'), 'reply.txt').expect(200)
      const older = await auth('post', '/api/v1/inbox/gmail/history-import').send({}).expect(200)
      expect(older.body.data).toMatchObject({ imported: 0, duplicates: 1 })
      expect(older.body.data.nextPageToken).toBeTruthy()
      await auth('post', '/api/v1/inbox/gmail/history-import').send({ pageToken: older.body.data.nextPageToken }).expect(200)
      expect(historicalPages).toContainEqual({ label: 'SENT', page: 'historical-sent' })
      const composed = await auth('post', '/api/v1/inbox/reply').send({
        eventId: randomUUID(), channel: 'Email', leadId: String(message.leadId), subject: 'New quotation', body: 'Your requested quotation'
      }).expect(200)
      expect(composed.body.data).toMatchObject({ threadId: 'new-thread', direction: 'Outbound', deliveryStatus: 'Accepted' })
      expect(refreshCount).toBe(1)
      await auth('delete', settings + '/connection').expect(204)
      stored = await GmailConnection.findOne(org).select('+accessCipher +refreshCipher').lean()
      expect(stored.disabled).toBe(true)
      expect(stored.accessCipher).toBeUndefined()
      expect(stored.refreshCipher).toBeUndefined()
      await auth('post', '/api/v1/inbox/gmail/sync').send({}).expect(409)
    } finally {
      google.mockRestore()
      for (const [key, value] of Object.entries(previous)) if (value === undefined) delete env[key]; else env[key] = value
    }
  })

  test('requires explicit cleanup confirmation and protects business activity and other tenants', async () => {
    const tenant = { organizationId: organizations[0] }
    const auth = (method, path, index = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[index])
    const lead = await Lead.create({ ...tenant, gmailGenerated: true, source: 'Email', name: 'Unused lead' })
    const suspect = await Message.create({
      ...tenant, leadId: lead._id, channel: 'Email', direction: 'Inbound', simulated: false,
      eventId: randomUUID(), body: 'Unsubscribe from our newsletter'
    })
    const protectedMail = await Message.create({
      ...tenant, leadId: lead._id, channel: 'Email', direction: 'Outbound', simulated: false, gmailRelevant: true,
      eventId: randomUUID(), body: 'I replied'
    })
    const cleanup = '/inbox/gmail/cleanup'
    await auth('post', cleanup).send({ ids: [suspect.id] }).expect(400)
    const other = await auth('post', cleanup, 1).send({ ids: [suspect.id], confirmed: true }).expect(200)
    expect(other.body.data.archived).toBe(0)
    const combined = await auth('post', cleanup).send({ ids: [suspect.id, protectedMail.id], leadIds: [lead.id], confirmed: true }).expect(200)
    expect(combined.body.data).toEqual({ archived: 1, leadsArchived: 0 })
    expect((await Message.findById(suspect.id)).inboxArchivedAt).toBeInstanceOf(Date)
    expect((await Message.findById(protectedMail.id)).inboxArchivedAt).toBeUndefined()
    expect((await Lead.findById(lead.id)).archivedAt).toBeUndefined()
  })

  test('previews and bulk archives only irrelevant Gmail conversations across folders', async () => {
    const tenant = { organizationId: organizations[0] }
    const auth = (method, path, index = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[index])
    const junkLead = await Lead.create({ ...tenant, gmailGenerated: true, source: 'Email', name: 'Imported publisher' })
    const realLead = await Lead.create({ ...tenant, source: 'Manual', name: 'Existing customer' })
    const create = (lead, threadId, direction, subject, body) => Message.create({
      ...tenant, leadId: lead._id, channel: 'Email', threadId, direction, simulated: false, gmailRelevant: true,
      eventId: randomUUID(), providerMailbox: 'desk@example.test', subject, body
    })
    const junk = await create(junkLead, 'old-promo', 'Inbound', 'Weekly newsletter', 'Unsubscribe from this promotional offer')
    await create(junkLead, 'old-promo', 'Outbound', 'Newsletter', 'Unsubscribe')
    const business = await create(realLead, 'keep-customer', 'Inbound', 'Viewing', 'Can we arrange an apartment viewing?')
    const cleanup = '/inbox/gmail/cleanup'
    const junkKey = 'gmail:desk@example.test:old-promo'
    const businessKey = 'gmail:desk@example.test:keep-customer'
    const preview = await auth('get', cleanup).expect(200)
    expect(preview.body.data).toEqual(expect.arrayContaining([expect.objectContaining({ _id: junkKey, messageCount: 2 })]))
    expect(preview.body.data.map(item => item._id)).not.toContain(businessKey)
    await auth('post', cleanup).send({ conversations: [junkKey] }).expect(400)
    const other = await auth('post', cleanup, 1).send({ conversations: [junkKey], confirmed: true }).expect(200)
    expect(other.body.data.archived).toBe(0)
    const archive = await auth('post', cleanup).send({ conversations: [junkKey, businessKey], confirmed: true }).expect(200)
    expect(archive.body.data).toMatchObject({ archived: 2, conversations: 1 })
    expect((await Message.findById(junk.id)).gmailConversationArchived).toBe(true)
    expect((await Message.findById(business.id)).inboxArchivedAt).toBeUndefined()
    for (const tab of ['inbox', 'sent', 'all']) {
      const view = await auth('get', '/inbox/conversations?tab=' + tab + '&search=Newsletter').expect(200)
      expect(view.body.total).toBe(0)
    }
    const detail = await auth('get', '/inbox/conversation?conversation=' + encodeURIComponent(junkKey)).expect(200)
    expect(detail.body.total).toBe(0)
    expect(await Lead.exists({ ...tenant, _id: junkLead.id, archivedAt: null })).not.toBeNull()
  })

  test('recovers Gmail history incrementally with durable pull notifications and a single mailbox lease', async () => {
    const tenant = { organizationId: organizations[0] }
    const mailbox = 'automatic@example.test'
    const topic = 'projects/example/topics/gmail'
    const configuration = {
      DEMO_MODE: 'false', EMAIL_PROVIDER: 'gmail', ENCRYPTION_KEY: randomBytes(32).toString('hex'),
      GOOGLE_PUBSUB_TOPIC: topic, GOOGLE_PUBSUB_SUBSCRIPTION: 'projects/example/subscriptions/gmail',
      GOOGLE_CLIENT_ID: 'fixture-client', GOOGLE_CLIENT_SECRET: 'fixture-secret'
    }
    const before = Object.fromEntries(Object.keys(configuration).map(key => [key, env[key]]))
    Object.assign(env, configuration)
    let watchCalls = 0
    let expired = false
    let failHistory = false
    let failThread = false
    let failToken = false
    let recentCandidate = false
    let historyRequests = 0
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status })
    const google = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      if (url.endsWith('/token')) {
        if (failToken) throw new DOMException('Mock token exchange timeout', 'TimeoutError')
        return json({ access_token: 'refreshed-access', expires_in: 3600, token_type: 'Bearer' })
      }
      if (url.endsWith('/watch')) {
        expect(JSON.parse(options.body)).toEqual({ topicName: topic })
        watchCalls++
        return json({ historyId: '9999', expiration: String(Date.now() + 7 * 86400000) })
      }
      if (url.endsWith('/profile')) return json({ historyId: expired ? '300' : '100' })
      if (url.endsWith('/labels')) return json({ labels: [] })
      if (url.includes('/threads?')) {
        const query = new URL(url).searchParams
        if (query.get('q').includes('{in:inbox in:sent}')) {
          return json({ threads: recentCandidate ? [{ id: 'recent-only-thread' }] : [] })
        }
        expect(expired).toBe(true)
        expect(query.get('q')).toMatch(/^after:\d+ before:\d+/)
        return query.get('pageToken') ? json({ threads: [{ id: 'recovered-thread' }] })
          : json({ threads: [{ id: 'auto-thread' }], nextPageToken: 'recovery-next' })
      }
      if (url.includes('/history?')) {
        const query = new URL(url).searchParams
        historyRequests++
        if (failHistory) throw new DOMException('Mock Gmail timeout', 'TimeoutError')
        if (expired && query.get('startHistoryId') === '200') return json({ error: {} }, 404)
        if (expired) {
          expect(['300', '350']).toContain(query.get('startHistoryId'))
          return json({ historyId: '350', history: [] })
        }
        expect(query.get('startHistoryId')).toBe('100')
        const history = [{ messagesAdded: [{ message: { id: 'auto-sent', threadId: 'auto-thread' } }],
          labelsAdded: [{ message: { id: 'auto-sent', threadId: 'auto-thread' } }] }]
        return json({ historyId: '200', history, ...(!query.get('pageToken') ? { nextPageToken: 'history-page-two' } : {}) })
      }
      if (url.includes('/threads/recent-only-thread?')) return json({ messages: [{
        id: 'recent-only-inbound', threadId: 'recent-only-thread', labelIds: ['INBOX'], internalDate: String(Date.now()),
        snippet: 'I am interested in buying an apartment in Dubai. Please arrange a viewing.',
        payload: { headers: [{ name: 'From', value: 'recent-customer@example.test' }, { name: 'To', value: mailbox },
          { name: 'Subject', value: 'Dubai apartment property enquiry' }] }
      }] })
      if (url.includes('/threads/recovered-thread?')) return json({ messages: [{
        id: 'recovered-inbound', threadId: 'recovered-thread', labelIds: ['INBOX'], internalDate: String(Date.now()),
        snippet: 'I am interested in buying a 2 bedroom apartment in Dubai. Can I schedule a viewing?',
        payload: { headers: [{ name: 'From', value: 'recovered-customer@example.test' }, { name: 'To', value: mailbox },
          { name: 'Subject', value: 'Property enquiry about Dubai apartment' }] }
      }] })
      if (failThread && url.includes('/threads/auto-thread?')) return json({ error: {} }, 409)
      if (url.includes('/threads/auto-thread?')) return json({ messages: [{
        id: 'auto-sent', threadId: 'auto-thread', labelIds: ['SENT'], internalDate: String(Date.now()),
        snippet: 'I am interested in buying an apartment. Please arrange a viewing.',
        payload: { headers: [{ name: 'From', value: mailbox }, { name: 'To', value: 'auto-recipient@example.test' },
          { name: 'Subject', value: 'Apartment property enquiry' }] }
      }, {
        id: 'auto-reply', threadId: 'auto-thread', labelIds: ['INBOX'], internalDate: String(Date.now()),
        snippet: 'Please confirm when you can visit.',
        payload: { headers: [{ name: 'From', value: 'auto-recipient@example.test' }, { name: 'To', value: mailbox },
          { name: 'Subject', value: 'Re: Apartment property enquiry' }] }
      }] })
      throw new Error('Unexpected Google request')
    })
    try {
      await GmailConnection.updateOne(tenant, { $set: {
        email: mailbox, disabled: false, reauthorizationRequired: false,
        accessCipher: seal('mock-auto-access', tokenContext(tenant, 'access')),
        refreshCipher: seal('mock-auto-refresh', tokenContext(tenant, 'refresh')),
        expiresAt: new Date(Date.now() + 3600000)
      } }, { upsert: true })
      const checkpoint = { ...tenant, mailbox }
      expect((await Promise.all([
        syncMailboxAutomatically(tenant, mailbox), syncMailboxAutomatically(tenant, mailbox)
      ])).filter(Boolean)).toHaveLength(1)
      expect(watchCalls).toBe(1)
      expect((await GmailMailboxSync.findOne(checkpoint)).historyId).toBe('100')
      await GmailMailboxSync.updateOne(checkpoint, { $set: { pending: false, recoveryBase: '100', recoveryPage: 'stale', recoveryError: 'old timeout' } })
      const encoded = Buffer.from(JSON.stringify({ emailAddress: mailbox, historyId: '200' })).toString('base64')
      expect(await acceptGmailNotifications([{ ackId: 'fixture-ack', message: { data: encoded } }], topic)).toEqual(['fixture-ack'])
      expect((await GmailMailboxSync.findOne(checkpoint)).pending).toBe(true)
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(true)
      let state = await GmailMailboxSync.findOne(checkpoint)
      expect(state.historyId).toBe('100')
      expect(state.historyPage).toBe('history-page-two')
      expect(state.recoveryError).toBeUndefined()
      expect(state.recoveryPage).toBeUndefined()
      const { gmailAutomaticStatus } = await import('../src/services/gmailAutomatic.js')
      expect((await gmailAutomaticStatus(tenant, mailbox)).status).toBe('Syncing')
      failHistory = true
      const requestsBeforeTimeout = historyRequests
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(false)
      expect(historyRequests - requestsBeforeTimeout).toBe(3)
      state = await GmailMailboxSync.findOne(checkpoint)
      expect(state.historyId).toBe('100')
      expect(state.historyPage).toBe('history-page-two')
      expect(state.lastSuccess.getTime()).toBeLessThan(state.lastAttempt.getTime())
      expect(state.nextAttemptAt - state.lastAttempt).toBeGreaterThanOrEqual(15000)
      expect((await gmailAutomaticStatus(tenant, mailbox)).status).toBe('Retrying')
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(false)
      expect(historyRequests - requestsBeforeTimeout).toBe(3)
      await GmailMailboxSync.updateOne(checkpoint, { $set: { nextAttemptAt: new Date(0), consecutiveFailures: 4 } })
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(false)
      expect((await gmailAutomaticStatus(tenant, mailbox)).status).toBe('Failed')
      failHistory = false
      failThread = true
      await GmailMailboxSync.updateOne(checkpoint, { $set: { nextAttemptAt: new Date(0) } })
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(false)
      expect((await GmailMailboxSync.findOne(checkpoint)).historyPage).toBe('history-page-two')
      expect((await GmailMailboxSync.findOne(checkpoint)).historyId).toBe('100')
      failThread = false
      await GmailMailboxSync.updateOne(checkpoint, { $set: { nextAttemptAt: new Date(0) } })
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(true)
      state = await GmailMailboxSync.findOne(checkpoint)
      expect(state.historyId).toBe('200')
      expect(state.historyPage).toBeUndefined()
      expect(state.error).toBeUndefined()
      expect(state.consecutiveFailures).toBeUndefined()
      expect((await gmailAutomaticStatus(tenant, mailbox)).status).toBe('Active')
      expect(await Message.countDocuments({ ...tenant, threadId: 'auto-thread' })).toBe(2)
      expect(await Lead.countDocuments({ ...tenant, email: 'auto-recipient@example.test' })).toBe(1)
      expect(await Message.countDocuments({ organizationId: organizations[1], threadId: 'auto-thread' })).toBe(0)
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(false)
      expired = true
      await GmailMailboxSync.updateOne(checkpoint, { $set: { lastAttempt: new Date(0), watchExpiresAt: new Date(0) } })
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(true)
      state = await GmailMailboxSync.findOne(checkpoint)
      expect(state.historyId).toBe('200')
      expect(state.recoveryPage).toBe('recovery-next')
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(true)
      expect((await GmailMailboxSync.findOne(checkpoint)).historyId).toBe('300')
      expect(await Message.countDocuments({ ...tenant, threadId: 'recovered-thread' })).toBe(1)
      expect(await Lead.countDocuments({ ...tenant, email: 'recovered-customer@example.test' })).toBe(1)
      expect(await Message.countDocuments({ ...tenant, threadId: 'auto-thread' })).toBe(2)
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(true)
      expect((await GmailMailboxSync.findOne(checkpoint)).historyId).toBe('350')
      expect(watchCalls).toBe(2)
      // No Pub/Sub configuration: the overdue mailbox still polls Gmail History.
      delete env.GOOGLE_PUBSUB_SUBSCRIPTION
      await GmailConnection.updateOne(tenant, { $set: { expiresAt: new Date(0) } })
      await GmailMailboxSync.updateOne(checkpoint, { $set: { lastAttempt: new Date(0), pending: false, recentScanAt: new Date(0) } })
      failToken = true
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(false)
      expect((await GmailMailboxSync.findOne(checkpoint)).historyId).toBe('350')
      failToken = false
      recentCandidate = true
      await GmailMailboxSync.updateOne(checkpoint, { $set: { nextAttemptAt: new Date(0) } })
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(true)
      expect((await GmailMailboxSync.findOne(checkpoint)).historyId).toBe('350')
      expect(await Message.countDocuments({ ...tenant, providerId: 'recent-only-inbound' })).toBe(1)
      await GmailMailboxSync.updateOne(checkpoint, { $set: { lastAttempt: new Date(0), recentScanAt: new Date(0) } })
      expect(await syncMailboxAutomatically(tenant, mailbox)).toBe(true)
      expect(await Message.countDocuments({ ...tenant, providerId: 'recent-only-inbound' })).toBe(1)
      expect(watchCalls).toBe(2)
    } finally {
      google.mockRestore()
      for (const [key, value] of Object.entries(before)) if (value === undefined) delete env[key]; else env[key] = value
    }
  })

  test('Socket.IO signals only authenticated readers in the changed organization', async () => {
    const server = createServer(app)
    const stop = attachInboxSocket(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = 'http://127.0.0.1:' + server.address().port
    const connect = token => io(url, {
      auth: { token }, transports: ['websocket'], reconnection: false,
      extraHeaders: { Origin: new URL(env.FRONTEND_URL || 'http://localhost:5173').origin }
    })
    const first = connect(tokens[0])
    const other = connect(tokens[1])
    const stranger = connect('invalid')
    try {
      await Promise.all([once(first, 'connect'), once(other, 'connect'), once(stranger, 'connect_error')])
      let leaked = false
      other.on('gmail:changed', () => { leaked = true })
      const event = once(first, 'gmail:changed', { signal: AbortSignal.timeout(5000) })
      notifyInbox({ organizationId: organizations[0] })
      await event
      const workerEvent = once(first, 'gmail:changed', { signal: AbortSignal.timeout(6500) })
      await InboxRevision.updateOne({ organizationId: organizations[0] },
        { $set: { revision: randomUUID(), origin: 'another-process-fixture' } }, { upsert: true })
      await workerEvent
      expect(leaked).toBe(false)
      expect(stranger.connected).toBe(false)
    } finally {
      first.disconnect()
      other.disconnect()
      stranger.disconnect()
      stop()
      await new Promise(resolve => server.close(resolve))
    }
  })

  test('keeps separate Gmail requirements and pipeline stages under one lead', async () => {
    const { recordGmailEnquiry } = await import('../src/services/leadEnquiries.js')
    const { defaultGmailPolicy } = await import('../src/services/gmailPolicy.js')
    const tenant = { organizationId: organizations[0] }
    const lead = await Lead.create({ ...tenant, name: 'Multiple requirements', email: 'multiple@example.test' })
    const policy = defaultGmailPolicy('real-estate')
    const email = body => ({ subject: 'Property enquiry', body, direction: 'Inbound', labels: ['INBOX'] })
    const villa = email('I would like to purchase a 3-bedroom villa in Dubai for AED 2,500,000')
    const unit = email('I am interested in buying a 2 BHK apartment in Dubai Marina with a budget of AED 1,500,000')
    await Promise.all([recordGmailEnquiry(tenant, lead, 'desk@example.test', 'villa', [villa], policy),
      recordGmailEnquiry(tenant, lead, 'desk@example.test', 'villa', [villa], policy)])
    await recordGmailEnquiry(tenant, lead, 'desk@example.test', 'villa', [villa, unit], policy)
    await recordGmailEnquiry(tenant, lead, 'desk@example.test', 'apartment', [unit], policy)
    await recordGmailEnquiry(tenant, lead, 'desk@example.test', 'personal', [email('Dinner this weekend?')], policy)
    const call = (method, path, org = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[org])
    const detail = (await call('get', '/leads/' + lead.id).expect(200)).body.data
    expect(detail.enquiries.map(item => item.budget).sort()).toEqual([1500000, 2500000])
    for (const item of detail.enquiries) {
      const path = '/leads/' + lead.id + '/enquiries/' + item._id
      await call('patch', path).send({ status: 'Qualified' }).expect(200)
      await call('patch', path).send({ status: 'Converted' }).expect(200)
      await call('patch', path).send({ status: 'Converted' }).expect(200)
    }
    const first = detail.enquiries[0]._id
    await call('patch', '/pipeline/' + lead.id).send({ from: 'Qualified', to: 'Property Shortlisted', enquiryId: first }).expect(200)
    const pipeline = (await call('get', '/pipeline').expect(200)).body.data.filter(item => item.leadId === lead.id)
    expect(pipeline).toHaveLength(2)
    expect(pipeline.find(item => item._id === first).opportunity.stage).toBe('Property Shortlisted')
    expect(pipeline.find(item => item._id !== first).opportunity.stage).toBe('Qualified')
    await call('get', '/leads/' + lead.id, 1).expect(404)
  })

  test('keeps returning and first-time Gmail enquiries New until a salesperson qualifies them', async () => {
    const tenant = { organizationId: organizations[0] }
    const mailbox = 'returning-intake@example.test'
    const threadId = 'new-marina-enquiry'
    const sourceKey = 'gmail:' + mailbox + ':' + threadId
    const occurredAt = new Date('2026-12-04T22:46:16Z')
    const lead = await Lead.create({ ...tenant, name: 'Returning buyer', email: 'returning-buyer@example.test',
      source: 'Email', gmailGenerated: true, enquiries: [
        { title: 'Family Villa', status: 'Converted', opportunity: { stage: 'Closed Won', value: 3199700,
          sale: { completedAt: new Date('2026-12-04T20:00Z'), bookedTotalMinor: 319970000 } } },
        { title: 'Dubai Marina', status: 'New', sourceKey, budget: 1800000, createdAt: occurredAt }
      ] })
    const subject = 'Property Enquiry – 2-Bedroom Apartment in Dubai Marina'
    const mail = [{ providerId: 'marina-original', channel: 'Email', direction: 'Inbound', sender: lead.email, address: lead.email,
      recipients: [mailbox], labels: ['INBOX'], occurredAt, subject, replyHeader: '<marina-original@example.test>',
      body: 'I am interested in purchasing a 2-bedroom apartment in Dubai Marina with a budget of AED 1,800,000.',
      attachments: [], threadId }]
    const context = { tenant, client: { mailbox, thread: async () => mail }, legacy: false,
      settings: defaultGmailPolicy('real-estate'), counts: { imported: 0, skipped: 0, duplicates: 0, review: 0 } }
    await Message.create({ ...tenant, leadId: lead._id, channel: 'Email', simulated: false, eventId: 'seed-marina-intake',
      providerMailbox: mailbox, ...mail[0] })
    await syncGmailThreads(context, [{ id: threadId }])
    mail.push({ ...mail[0], providerId: 'marina-followup', subject: 'Re: ' + subject, body: 'Can I view it on Friday?',
      replyHeader: '<marina-followup@example.test>', inReplyTo: mail[0].replyHeader, occurredAt: new Date(+occurredAt + 30000) })
    await syncGmailThreads(context, [{ id: threadId }])
    await syncGmailThreads(context, [{ id: threadId }])
    const saved = await Lead.findById(lead._id)
    expect(saved.enquiries).toHaveLength(2)
    expect(saved.enquiries[0].toObject()).toEqual(lead.enquiries[0].toObject())
    const marina = saved.enquiries[1]
    expect(marina).toMatchObject({ _id: lead.enquiries[1]._id, status: 'New', budget: 1800000 })
    expect(marina.opportunity?.stage).toBeUndefined()
    const rows = await Message.find({ ...tenant, providerMailbox: mailbox, threadId })
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.enquiryId).toEqual(marina._id)
      expect(row.opportunityId).toBeUndefined()
    }
    expect(await Lead.countDocuments({ ...tenant, email: lead.email })).toBe(1)
    const api = path => request(app).get('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[0])
    const list = (await api('/inbox/conversations?tab=inbox&search=Dubai%20Marina').expect(200)).body.data
    const conversation = list.find(row => row.threadId === threadId)
    const history = (await api('/inbox/conversation?conversation=' + encodeURIComponent(conversation._id)).expect(200)).body.data
    for (const row of history) {
      expect(row.enquiryId).toBe(marina.id)
      expect(row.quotationReplyId).toBeUndefined()
    }

    const newThread = 'new-penthouse-enquiry'
    const newRequirement = { ...mail[0], providerId: 'new-penthouse-email', threadId: newThread,
      subject: 'Property enquiry for a penthouse in Downtown Dubai', replyHeader: '<new-penthouse@example.test>',
      body: 'I would like to purchase a penthouse in Downtown Dubai with a budget of AED 4,800,000.' }
    const freshContext = { ...context, client: { mailbox, thread: async () => [newRequirement] } }
    await syncGmailThreads(freshContext, [{ id: newThread }])
    await syncGmailThreads(freshContext, [{ id: newThread }])
    const updated = await Lead.findById(lead._id)
    expect(updated.enquiries).toHaveLength(3)
    const penthouse = updated.enquiries.find(item => item.sourceKey === 'gmail:' + mailbox + ':' + newThread)
    expect(penthouse).toMatchObject({ status: 'New', propertyType: 'penthouse', location: 'Downtown Dubai', budget: 4800000 })
    expect(penthouse.opportunity?.stage).toBeUndefined()
    expect(await Message.findOne({ ...tenant, providerMailbox: mailbox, providerId: newRequirement.providerId }))
      .toMatchObject({ enquiryId: penthouse._id })

    const firstBuyer = { ...newRequirement, threadId: 'first-time-buyer', providerId: 'first-time-email',
      address: 'first-time-buyer@example.test', sender: 'first-time-buyer@example.test',
      body: 'I would like to purchase a penthouse apartment in Downtown Dubai with a budget of AED 4,800,000.' }
    await syncGmailThreads({ ...context, client: { mailbox, thread: async () => [firstBuyer] } }, [{ id: firstBuyer.threadId }])
    const newLead = await Lead.findOne({ ...tenant, email: firstBuyer.address })
    expect(newLead.enquiries).toHaveLength(1)
    expect(newLead.enquiries[0]).toMatchObject({ status: 'New', budget: 4800000 })
    expect(newLead.enquiries[0].opportunity?.stage).toBeUndefined()
    expect(await Message.findOne({ ...tenant, providerMailbox: mailbox, providerId: firstBuyer.providerId }))
      .toMatchObject({ leadId: newLead._id, enquiryId: newLead.enquiries[0]._id })

    const enquiryPath = '/api/v1/leads/' + lead.id + '/enquiries/' + marina.id
    const update = (org, status) => request(app).patch(enquiryPath).set('Authorization', 'Bearer ' + tokens[org]).send({ status })
    await update(0, 'Converted').expect(409)
    await update(1, 'Qualified').expect(404)
    await update(0, 'Qualified').expect(200)
    await update(0, 'Qualified').expect(200)
    await syncGmailThreads(context, [{ id: threadId }])
    const qualified = await Lead.findById(lead._id)
    expect(qualified.enquiries).toHaveLength(3)
    expect(qualified.enquiries.id(marina.id)).toMatchObject({ status: 'Converted', opportunity: { stage: 'Qualified', value: 1800000 } })
    expect(qualified.enquiries[0].toObject()).toEqual(lead.enquiries[0].toObject())
    const pipeline = (await api('/pipeline').expect(200)).body.data.filter(deal => deal.leadId === lead.id)
    expect(pipeline.map(deal => deal.opportunity.stage).sort()).toEqual(['Closed Won', 'Qualified'])
  })

  test('previews, archives and restores only eligible historical leads', async () => {
    const tenant = { organizationId: organizations[0] }
    const lead = await Lead.create({ ...tenant, source: 'Email', name: 'Legacy digest', email: 'digest-fixture@example.test' })
    const protectedLead = await Lead.create({ ...tenant, source: 'Email', name: 'Protected enquiry', email: 'protected-fixture@example.test',
      enquiries: [{ title: 'Viewing enquiry', status: 'New' }] })
    for (const record of [lead, protectedLead]) await Message.create({
      ...tenant, leadId: record._id, eventId: randomUUID(), channel: 'Email', direction: 'Inbound',
      simulated: false, body: 'Weekly newsletter', inboxArchivedAt: new Date()
    })
    const call = (method, path) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[0])
    const preview = await call('get', '/leads/cleanup').expect(200)
    expect(preview.body.data.map(row => row._id)).toContain(lead.id)
    expect(preview.body.data.map(row => row._id)).not.toContain(protectedLead.id)
    const before = await call('get', '/dashboard').expect(200)
    await call('post', '/leads/cleanup').send({ ids: [lead.id] }).expect(400)
    const archived = await call('post', '/leads/cleanup').send({ ids: [lead.id, protectedLead.id], confirmed: true }).expect(200)
    expect(archived.body.data.archived).toBe(1)
    await call('get', '/leads/' + lead.id).expect(404)
    const after = await call('get', '/dashboard').expect(200)
    const count = data => data.body.data.leads.reduce((total, group) => total + group.count, 0)
    expect(count(after)).toBe(count(before) - 1)
    await call('post', '/leads/' + lead.id + '/restore').expect(204)
    await call('get', '/leads/' + lead.id).expect(200)
  })

  test('recovers unsent appointment confirmations and records Gmail sends once in Sent and customer activity', async () => {
    const { sendAppointmentEmails } = await import('../src/services/appointmentEmail.js')
    const { seal } = await import('../src/services/gmailCrypto.js')
    const { tokenContext } = await import('../src/services/gmailConnection.js')
    const tenant = { organizationId: organizations[0] }
    const mailbox = 'appointment-desk@example.test'
    const lead = await Lead.create({ ...tenant, name: 'Appointment email customer', email: 'appointment-customer@example.test' })
    const product = await Product.create({ ...tenant, title: 'Email test apartment', reference: 'EMAIL-VIEW', location: 'Dubai' })
    const employee = await User.findOne(tenant)
    const startsAt = new Date(Date.now() + 86400000)
    const appointment = await Appointment.create({
      ...tenant, leadId: lead._id, productId: product._id, employeeId: employee._id, customerName: lead.name,
      productTitle: product.title, location: product.location, startsAt, status: 'Confirmed', kind: 'Viewing'
    })
    const path = '/appointments/' + appointment.id
    const call = (method, route, org = 0) => request(app)[method]('/api/v1' + route).set('Authorization', 'Bearer ' + tokens[org])
    const config = { EMAIL_PROVIDER: 'gmail', DEMO_MODE: 'false', ENCRYPTION_KEY: randomBytes(32).toString('hex') }
    const previous = Object.fromEntries(Object.keys(config).map(key => [key, env[key]]))
    const connection = await GmailConnection.findOne(tenant).select('+accessCipher +refreshCipher').lean()
    Object.assign(env, config)
    const google = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
      expect(url).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send')
      expect(options.headers.Authorization).toBe('Bearer appointment-access')
      const mime = Buffer.from(JSON.parse(options.body).raw, 'base64url').toString()
      expect(mime).toContain('To: ' + lead.email)
      expect(mime).toContain('Message-ID: <appointment-')
      return new Response(JSON.stringify({ id: 'appointment-gmail-id', threadId: 'appointment-gmail-thread' }))
    })
    try {
      await GmailConnection.updateOne(tenant, { $set: { email: mailbox, disabled: true, reauthorizationRequired: false,
        accessCipher: seal('appointment-access', tokenContext(tenant, 'access')),
        refreshCipher: seal('appointment-refresh', tokenContext(tenant, 'refresh')), expiresAt: new Date(Date.now() + 3600000)
      } }, { upsert: true })
      await sendAppointmentEmails(new Date(), tenant.organizationId)
      expect(google).not.toHaveBeenCalled()
      expect((await call('get', path).expect(200)).body.canApproveEmail).toBe(true)
      await call('patch', path + '/email', 1).send({ approved: true }).expect(404)
      await call('patch', path + '/email').send({ approved: true, body: 'Approved personalised email', reminderHours: 2 }).expect(200)
      await call('patch', path + '/email').send({ approved: true }).expect(409)
      await sendAppointmentEmails(new Date(), tenant.organizationId)
      const failed = (await call('get', path).expect(200)).body
      const [job, reminder] = failed.data.emailJobs
      expect(job).toMatchObject({ status: 'Failed', failure: 'Gmail is disconnected' })
      expect(reminder).toMatchObject({ kind: 'Reminder', status: 'Pending' })
      expect(failed.retryableEmails).toEqual([job._id])
      expect(google).not.toHaveBeenCalled()

      await GmailConnection.updateOne(tenant, { $set: { disabled: false } })
      await call('patch', path + '/email').send({ approved: true, jobId: job._id }).expect(200)
      await Promise.all([sendAppointmentEmails(new Date(), tenant.organizationId), sendAppointmentEmails(new Date(), tenant.organizationId)])
      expect(google).toHaveBeenCalledTimes(1)
      await call('patch', path + '/email').send({ approved: true, jobId: job._id }).expect(409)
      const sent = (await call('get', path).expect(200)).body.data.emailJobs[0]
      expect(sent.status).toBe('Sent')
      expect(sent.failure).toBeUndefined()
      const conversations = (await call('get', '/inbox/conversations?tab=sent&search=Appointment%20email%20customer').expect(200)).body.data
      expect(conversations).toHaveLength(1)
      expect(conversations[0].threadId).toBe('appointment-gmail-thread')
      expect(await Message.countDocuments({ ...tenant, providerId: 'appointment-gmail-id', leadId: lead._id })).toBe(1)
      const activity = (await call('get', '/leads/' + lead.id).expect(200)).body.data.messages
      expect(activity).toContainEqual(expect.objectContaining({ direction: 'Outbound', body: 'Approved personalised email', deliveryStatus: 'Accepted', gmailRecoveryAllowed: true }))

      // A lost response could still represent a send. Keep the reminder out of the retry queue.
      google.mockRejectedValueOnce(new DOMException('Mock timeout', 'TimeoutError'))
      const reminderTime = new Date(startsAt.getTime() - 3600000)
      await sendAppointmentEmails(reminderTime, tenant.organizationId)
      const unverified = (await call('get', path).expect(200)).body
      expect(unverified.data.emailJobs[1]).toMatchObject({ kind: 'Reminder', status: 'Unknown' })
      expect(unverified.retryableEmails).toEqual([])
      await call('patch', path + '/email').send({ approved: true, jobId: reminder._id }).expect(409)
      await sendAppointmentEmails(reminderTime, tenant.organizationId)
      expect(google).toHaveBeenCalledTimes(2)

      // Cancellation must supersede a pending confirmation and reminder on this appointment only.
      const another = await Appointment.create({
        ...tenant, leadId: lead._id, productId: product._id, employeeId: employee._id,
        customerName: lead.name, productTitle: product.title, location: product.location, startsAt,
        status: 'Scheduled', kind: 'Viewing', slots: [startsAt]
      })
      const anotherPath = '/appointments/' + another.id
      await call('patch', anotherPath + '/status').send({
        from: 'Scheduled', status: 'Confirmed', email: { approved: true, reminderHours: 2 }
      }).expect(200)
      const cancellation = (await call('patch', anotherPath + '/status').send({
        from: 'Confirmed', status: 'Cancelled'
      }).expect(200)).body.data
      expect(cancellation.active).toBe(false)
      expect(cancellation.emailJobs.map(row => [row.kind, row.status])).toEqual([
        ['Confirmed', 'Superseded'], ['Reminder', 'Superseded'], ['Cancelled', 'Pending']
      ])
      google.mockRejectedValueOnce(new DOMException('Mock timeout', 'TimeoutError'))
      await sendAppointmentEmails(new Date(), tenant.organizationId)
      const cancellationId = cancellation.emailJobs.at(-1)._id
      expect((await Appointment.findById(another.id)).emailJobs.id(cancellationId).status).toBe('Unknown')
      await call('patch', anotherPath + '/email').send({ approved: true, jobId: cancellationId }).expect(409)
      await Appointment.updateOne({ _id: another.id, 'emailJobs._id': cancellationId }, {
        $set: { 'emailJobs.$.startedAt': new Date(Date.now() - 360000), 'emailJobs.$.sendAttemptAt': new Date(Date.now() - 360000) }
      })
      await call('patch', anotherPath + '/email').send({ approved: true, jobId: cancellationId, checkOnly: true }).expect(200)
      google.mockImplementationOnce(async (url, options) => {
        const query = new URL(url).searchParams
        expect(query.get('labelIds')).toBe('SENT')
        expect(query.get('q')).toBe('rfc822msgid:<appointment-' + cancellationId + '@nexus-crm.invalid>')
        expect(options.method).toBeUndefined()
        return new Response(JSON.stringify({ messages: [{ id: 'cancel-found', threadId: 'cancel-thread' }] }))
      })
      await Promise.all([sendAppointmentEmails(new Date(), tenant.organizationId), sendAppointmentEmails(new Date(), tenant.organizationId)])
      expect(google).toHaveBeenCalledTimes(4)
      expect((await Appointment.findById(another.id)).emailJobs.id(cancellationId).status).toBe('Sent')
      const cancelledActivity = await Message.findOne({ ...tenant, providerId: 'cancel-found', leadId: lead.id })
      expect(cancelledActivity.body).toContain('has been cancelled')
      const sentRows = (await call('get', '/inbox/conversations?tab=sent&search=Appointment%20email%20customer').expect(200)).body.data
      expect(sentRows.map(row => row.threadId)).toContain('cancel-thread')
      expect((await Appointment.findById(appointment.id)).status).toBe('Confirmed')

      const legacy = await Appointment.create({
        ...tenant, leadId: lead._id, productId: product._id, employeeId: employee._id,
        customerName: lead.name, productTitle: product.title, location: product.location, startsAt,
        status: 'Cancelled', active: false, kind: 'Viewing'
      })
      const legacyPath = '/appointments/' + legacy.id
      expect((await call('get', legacyPath).expect(200)).body.canApproveCancellation).toBe(true)
      await call('patch', legacyPath + '/email').send({ approved: true }).expect(200)
      await call('patch', legacyPath + '/email').send({ approved: true }).expect(409)
      google.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'legacy-cancellation', threadId: 'legacy-cancellation' })))
      await sendAppointmentEmails(new Date(), tenant.organizationId)
      expect((await Appointment.findById(legacy.id)).emailJobs[0].status).toBe('Sent')
      expect(google).toHaveBeenCalledTimes(5)

      const { reconcileOutgoingGmail } = await import('../src/services/gmailDelivery.js')
      const manual = { leadId: lead.id, channel: 'Email', eventId: randomUUID(),
        subject: 'Quotation follow-up delivery test', body: 'Approved quotation details' }
      google.mockRejectedValueOnce(new DOMException('Mock compose timeout', 'TimeoutError'))
      const outgoing = (await call('post', '/inbox/reply').send(manual).expect(202)).body.data
      expect(outgoing.deliveryStatus).toBe('Unknown')
      await call('post', '/inbox/reply').send(manual).expect(200)
      await call('post', '/inbox/reply').send({ ...manual, eventId: randomUUID() }).expect(200)
        .expect(result => expect(result.body.data._id).toBe(outgoing._id))
      expect(google).toHaveBeenCalledTimes(6)
      await call('patch', '/inbox/messages/' + outgoing._id + '/gmail-delivery', 1).send({ action: 'check' }).expect(404)
      google.mockImplementationOnce(async url => {
        expect(new URL(url).searchParams.get('q')).toBe('rfc822msgid:<' + manual.eventId + '@nexus-crm.invalid>')
        return new Response(JSON.stringify({ messages: [{ id: 'compose-recovered', threadId: 'compose-recovered-thread' }] }))
      })
      await Promise.all([reconcileOutgoingGmail(new Date(Date.now() + 70000)), reconcileOutgoingGmail(new Date(Date.now() + 70000))])
      const recovered = await Message.findById(outgoing._id)
      expect(recovered).toMatchObject({ deliveryStatus: 'Accepted', providerId: 'compose-recovered' })
      expect(google).toHaveBeenCalledTimes(7)
      await call('patch', '/inbox/messages/' + outgoing._id + '/gmail-delivery').send({ action: 'retry' }).expect(409)

      google.mockResolvedValueOnce(new Response('{}', { status: 429 }))
      google.mockResolvedValueOnce(new Response(JSON.stringify({ id: 'compose-after-throttle', threadId: 'compose-after-throttle' })))
      const throttled = await call('post', '/inbox/reply').send({ ...manual, eventId: randomUUID() }).expect(200)
      expect(throttled.body.data.deliveryStatus).toBe('Accepted')
      expect(google).toHaveBeenCalledTimes(9)

      google.mockRejectedValueOnce(new DOMException('Mock timeout', 'TimeoutError'))
      const missing = (await call('post', '/inbox/reply').send({ ...manual, eventId: randomUUID() }).expect(202)).body.data
      google.mockResolvedValueOnce(new Response(JSON.stringify({ resultSizeEstimate: 0 })))
      await reconcileOutgoingGmail(new Date(Date.now() + 70000))
      expect((await Message.findById(missing._id)).deliveryStatus).toBe('Unknown')
      expect(google).toHaveBeenCalledTimes(11)

      const stale = await Appointment.create({ ...tenant, leadId: lead._id, productId: product._id, employeeId: employee._id,
        customerName: lead.name, productTitle: product.title, location: product.location,
        startsAt: new Date(+startsAt + 86400000), slots: [new Date(+startsAt + 86400000)],
        status: 'Confirmed', active: true, kind: 'Viewing', emailOptions: { approved: true },
        emailJobs: [{ kind: 'Rescheduled', recipient: lead.email, status: 'Pending', dueAt: new Date(),
          subject: 'Rescheduled viewing', body: 'Approved reschedule' }] })
      const findAndClaim = Appointment.findOneAndUpdate.bind(Appointment)
      const race = jest.spyOn(Appointment, 'findOneAndUpdate').mockImplementation(async (...args) => {
        const claimed = await findAndClaim(...args)
        if (claimed?._id.equals(stale._id)) await Appointment.updateOne({ _id: stale._id }, {
          $set: { 'emailOptions.approved': false }, $inc: { __v: 1 }
        })
        return claimed
      })
      try {
        await sendAppointmentEmails(new Date(), tenant.organizationId)
        expect((await Appointment.findById(stale._id)).emailJobs[0].status).toBe('Superseded')
        expect(google).toHaveBeenCalledTimes(11)
      } finally { race.mockRestore() }
    } finally {
      google.mockRestore()
      if (connection) {
        const { _id, ...fields } = connection
        await GmailConnection.replaceOne({ _id }, fields)
      } else await GmailConnection.deleteOne(tenant)
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete env[key]
        else env[key] = value
      }
    }
  })

  transactionTest('books and reschedules enquiry viewings with Dubai time, scoped stages and explicit email approval', async () => {
    const { sendAppointmentEmails } = await import('../src/services/appointmentEmail.js')
    const tenant = { organizationId: organizations[0] }
    const lead = await Lead.create({ ...tenant, name: 'Viewing customer', email: 'viewing-auto@example.test', enquiries: [
      { title: 'Marina apartment', location: 'Dubai Marina', propertyType: 'Apartment', bedrooms: 2, intent: 'Purchase', budget: 1500000, opportunity: { stage: 'Qualified', title: 'Marina' } },
      { title: 'Another enquiry', opportunity: { stage: 'Negotiation', title: 'Villa' } }
    ] })
    const [product, alternative] = await Product.create([
      { ...tenant, reference: 'MATCH-VIEW', title: 'Marina 2 BHK apartment', location: 'Dubai Marina', price: 1400000, attributes: { purpose: 'Sale', bedrooms: 2 } },
      { ...tenant, reference: 'ALTERNATIVE-VIEW', title: 'Villa', location: 'Abu Dhabi', price: 3000000, attributes: { purpose: 'Rent', bedrooms: 5 } }
    ])
    const enquiryId = lead.enquiries[0].id
    const call = (method, path, org = 0) => request(app)[method]('/api/v1' + path).set('Authorization', 'Bearer ' + tokens[org])
    const context = '/appointments/context?leadId=' + lead.id + '&enquiryId=' + enquiryId
    const options = (await call('get', context).expect(200)).body.data
    expect(options.products[0]._id).toBe(product.id)
    expect(options.products[0].warnings).toEqual([])
    expect(options.products.find(item => item._id === alternative.id).warnings).toHaveLength(5)
    expect(options.timezone).toBe('Asia/Dubai')
    await call('get', context, 1).expect(404)
    const start = new Date(Math.ceil((Date.now() + 48 * 3600000) / 3600000) * 3600000)
    const wall = offset => new Date(start.getTime() + (offset + 4) * 3600000).toISOString().slice(0, 16)
    const input = { leadId: lead.id, enquiryId, opportunityId: enquiryId, productId: product.id, duration: 30, localStart: wall(0) }
    const first = (await call('post', '/appointments').send(input).expect(201)).body.data
    expect(first).toMatchObject({ leadId: lead.id, enquiryId, opportunityId: enquiryId, location: 'Dubai Marina', startsAt: start.toISOString() })
    expect(first.emailJobs).toEqual([])
    await call('post', '/appointments').send(input).expect(409)
    const overlapping = { ...input, productId: alternative.id }
    await call('post', '/appointments').send(overlapping).expect(409)
    const second = (await call('post', '/appointments').send({ ...input, localStart: wall(2) }).expect(201)).body.data
    expect(second._id).not.toBe(first._id)
    let updated = await Lead.findById(lead.id)
    expect(updated.enquiries.map(row => row.opportunity.stage)).toEqual(['Viewing Scheduled', 'Negotiation'])
    const path = '/appointments/' + first._id
    await call('patch', path + '/status').send({ from: 'Scheduled', status: 'Confirmed', email: { approved: true, reminderHours: 12 } }).expect(200)
    const previous = env.EMAIL_PROVIDER
    env.EMAIL_PROVIDER = 'mock'
    try {
      await Promise.all([sendAppointmentEmails(new Date(), tenant.organizationId), sendAppointmentEmails(new Date(), tenant.organizationId)])
      let appointment = await Appointment.findById(first._id)
      expect(appointment.emailJobs.map(job => job.status)).toEqual(['Simulated', 'Pending'])
      const moved = (await call('patch', path + '/schedule').send({ previousStart: first.startsAt, localStart: wall(3), duration: 30 }).expect(200)).body.data
      expect(moved).toMatchObject({ leadId: lead.id, enquiryId, opportunityId: enquiryId, status: 'Confirmed' })
      expect(moved.history.at(-1).previousStart).toBe(first.startsAt)
      await call('patch', path + '/status').send({ from: 'Confirmed', status: 'Cancelled' }).expect(200)
      await sendAppointmentEmails(new Date(), tenant.organizationId)
      appointment = await Appointment.findById(first._id)
      expect(appointment.emailJobs.find(job => job.kind === 'Rescheduled').status).toBe('Superseded')
      expect(appointment.emailJobs.find(job => job.kind === 'Cancelled').status).toBe('Simulated')
      updated = await Lead.findById(lead.id)
      expect(updated.enquiries.map(row => row.opportunity.stage)).toEqual(['Viewing Scheduled', 'Negotiation'])
      expect((await Appointment.findById(second._id)).status).toBe('Scheduled')
      await call('patch', '/appointments/' + second._id + '/status').send({ from: 'Scheduled', status: 'Cancelled' }).expect(200)
      updated = await Lead.findById(lead.id)
      expect(updated.enquiries.map(row => row.opportunity.stage)).toEqual(['Qualified', 'Negotiation'])
      const next = (await call('post', '/appointments').send({ ...input, localStart: wall(2) }).expect(201)).body.data
      await Appointment.updateOne({ _id: next._id }, { $set: { startsAt: new Date(Date.now() - 1) } })
      await call('patch', '/appointments/' + next._id + '/status').send({ from: 'Scheduled', status: 'Completed' }).expect(200)
      updated = await Lead.findById(lead.id)
      expect(updated.enquiries.map(row => row.opportunity.stage)).toEqual(['Viewing Completed', 'Negotiation'])
    } finally { if (previous === undefined) delete env.EMAIL_PROVIDER; else env.EMAIL_PROVIDER = previous }
  })

  test('rotates the refresh token and revokes the session on sign-out', async () => {
    const client = request.agent(app)
    const login = await client.post('/api/v1/auth/login')
      .send({ email: `${prefix}-automotive@example.test`, password }).expect(200)
    const priorCookie = login.headers['set-cookie'][0].split(';')[0]
    const refresh = await client.post('/api/v1/auth/refresh').expect(200)
    await request(app).post('/api/v1/auth/refresh').set('Cookie', priorCookie).expect(401)
    const access = 'Bearer ' + refresh.body.data.accessToken
    await client.post('/api/v1/auth/logout').set('Authorization', access).expect(204)
    await client.get('/api/v1/products').set('Authorization', access).expect(401)
  })

  test('serves validated stored email attachments only for the authorized parent and tenant', async () => {
    const tenant = { organizationId: organizations[0] }
    const lead = await Lead.create({ ...tenant, name: 'Attachment customer fixture' })
    const attachment = { key: '1', name: 'fixture.txt', size: 15 }
    const message = await Message.create({ ...tenant, leadId: lead.id, channel: 'Email', direction: 'Inbound',
      body: 'Fictional message', eventId: randomUUID(), simulated: true, attachments: [attachment] })
    const ticket = await SupportTicket.create({ ...tenant, leadId: lead.id, subject: 'Fixture ticket', description: 'Fictional' })
    const mail = await SupportMail.create({ ...tenant, ticketId: ticket.id, attachments: [attachment] })
    const bytes = Buffer.from('Fictional file.')
    const scope = { ...tenant, part: '1', name: attachment.name, mime: 'text/plain', bytes }
    const archived = await StoredEmailAttachment.create({ ...scope, source: 'inbox', messageId: message.id })
    await StoredEmailAttachment.create({ ...scope, source: 'support', messageId: mail.id })
    const inboxPath = '/api/v1/inbox/messages/' + message.id + '/attachments/1'
    const supportPath = '/api/v1/support/' + ticket.id + '/incoming/' + mail.id + '/attachments/1'
    const get = (path, token) => {
      const result = request(app).get(path)
      return token ? result.set('Authorization', 'Bearer ' + token) : result
    }
    for (const path of [inboxPath, supportPath]) {
      await get(path).expect(401)
      await get(path, tokens[1]).expect(404)
      const result = await get(path, tokens[0]).expect(200).expect('Cache-Control', 'private, no-store')
      expect(result.body).toEqual(bytes)
    }
    await StoredEmailAttachment.updateOne({ ...tenant, _id: archived.id }, { bytes: Buffer.from('<script>fixture</script>') })
    await get(inboxPath, tokens[0]).expect(415)
    await StoredEmailAttachment.deleteOne({ ...tenant, _id: archived.id })
    await get(inboxPath, tokens[0]).expect(404)
  })

})
