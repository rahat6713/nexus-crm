import { normalizeGmailMessage } from '../backend/src/providers/gmail.js'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test, expect } from '@playwright/test'
import bcrypt from 'bcryptjs'
import mongoose from 'mongoose'
import { Appointment, AutomationSettings, DocumentationFile, InboxRevision, Lead, Message, Notification, Organization, Product, Quotation, ReservationWorkflow, Session, SupportTicket, User } from '../backend/src/models/index.js'

const sidebar = page => page.getByRole('navigation', { name: 'Main navigation' })

test.beforeAll(async () => {
  await mongoose.connect(process.env.NEXUS_E2E_URI, { serverSelectionTimeoutMS: 10000 })
})
test.afterAll(async () => { await mongoose.disconnect() })

for (const industry of ['real-estate', 'automotive']) {
  test(`${industry} mock enquiry to completed sale`, async ({ page }) => {
    const prefix = randomBytes(8).toString('hex')
    const password = randomBytes(16).toString('hex')
    const email = `${prefix}@example.test`
    const organization = await Organization.create({ slug: prefix, name: 'Browser workflow test', industry })
    const scope = { organizationId: organization.id }
    let user
    try {
      user = await User.create({ ...scope, email, name: 'Demo manager', role: 'sales-manager', passwordHash: await bcrypt.hash(password, 4) })
      const realEstate = industry === 'real-estate'
      const listing = realEstate ? 'Marina Apartment' : 'Toyota Camry'
      await Product.create({
        ...scope, title: listing, reference: 'DEMO-1', price: 50000, location: 'Dubai',
        published: true, attributes: realEstate ? { purpose: 'Sale' } : { condition: 'New' }
      })

      await page.goto('/')
      await page.getByLabel('Email').fill(email)
      await page.getByLabel('Password').fill(password)
      await page.getByRole('button', { name: 'Sign in' }).click()
      await expect(page.getByRole('heading', { name: 'Sales overview' })).toBeVisible()
      await sidebar(page).getByRole('link', { name: 'Unified inbox' }).click()
      await page.getByRole('button', { name: 'Simulate enquiry' }).click()
      await page.getByLabel('Channel', { exact: true }).selectOption(realEstate ? 'WhatsApp' : 'Call')
      await page.getByLabel('Customer name').fill('Browser Customer')
      await page.getByLabel('International phone number').fill('+12025550187')
      await page.getByLabel(realEstate ? 'Message' : 'Call notes').fill(`Interested in ${listing}`)
      await page.getByRole('button', { name: 'Run simulation' }).click()
      const preview = page.getByRole('button', { name: new RegExp(`Interested in ${listing}`) })
      await expect(preview).toBeVisible()
      await preview.click()
      await expect(page.getByRole('heading', { name: 'Browser Customer', exact: true })).toBeVisible()

      await sidebar(page).getByRole('link', { name: 'Sales assistant' }).click()
      await page.getByLabel('Customer lead', { exact: true }).selectOption({ label: 'Browser Customer · +12025550187' })
      await page.getByRole('button', { name: 'Suggest listings' }).click()
      await expect(page.getByText(`${listing} · DEMO-1 · Dubai`)).toBeVisible()

      await sidebar(page).getByRole('link', { name: 'Leads', exact: true }).click()
      await page.getByLabel('Status for Browser Customer').selectOption('Qualified')
      await page.getByLabel('Actions for Browser Customer').click()
      await page.getByRole('button', { name: 'Convert', exact: true }).click()
      await expect(page.getByRole('row').filter({ hasText: 'Browser Customer' }).getByText('Converted', { exact: true })).toBeVisible()

      await sidebar(page).getByRole('link', { name: 'Appointments' }).click()
      await page.getByRole('button', { name: 'New appointment' }).click()
      await page.getByLabel('Customer lead', { exact: true }).selectOption({ label: 'Browser Customer · +12025550187' })
      await page.getByLabel('Listing', { exact: true }).selectOption({ label: `${listing} · DEMO-1` })
      const nextHour = Math.ceil((Date.now() + 3600000) / 3600000) * 3600000
      await page.getByLabel('Start time (Asia/Dubai)').fill(new Date(nextHour + 4 * 3600000).toISOString().slice(0, 16))
      await expect(page.getByLabel('Location', { exact: true })).toHaveValue('Dubai')
      await page.getByRole('button', { name: 'Save appointment' }).click()
      await expect(page.getByText('Scheduled', { exact: true }).last()).toBeVisible()
      const approvalLabel = page.locator('label').filter({ hasText: 'Approve confirmation email and later rescheduling or cancellation emails' })
      await expect(approvalLabel).toHaveCSS('display', 'flex')
      await page.getByRole('button', { name: 'New appointment' }).click()
      await expect(page.getByRole('button', { name: 'Save appointment' })).toBeVisible()
      await sidebar(page).getByRole('link', { name: 'Quotations' }).click()
      await sidebar(page).getByRole('link', { name: 'Appointments' }).click()
      await expect(page.getByRole('button', { name: 'Save appointment' })).toHaveCount(0)

      await sidebar(page).getByRole('link', { name: 'Quotations' }).click()
      await page.getByRole('button', { name: 'New quotation' }).click()
      await page.getByLabel('Customer lead', { exact: true }).selectOption({ label: 'Browser Customer · +12025550187' })
      await page.getByLabel('Listing', { exact: true }).selectOption({ label: `${listing} · DEMO-1` })
      await expect(page.getByLabel('Description')).not.toHaveValue('')
      await expect(page.getByLabel('Unit price')).not.toHaveValue('')
      await expect(page.getByRole('region', { name: 'Quotation totals' })).toContainText('Final total')
      await page.getByLabel('Valid until (Asia/Dubai)').fill(new Date(nextHour + 86400000 + 14400000).toISOString().slice(0, 16))
      await page.getByRole('button', { name: 'Save draft' }).click()
      await page.getByRole('button', { name: 'Submit', exact: true }).click()
      await expect(page.getByText('Pending approval', { exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'Approve', exact: true }).click()
      await expect(page.getByText('Approved', { exact: true })).toBeVisible()
      await page.getByRole('button', { name: 'View details' }).click()
      const download = page.waitForEvent('download')
      await page.getByRole('button', { name: 'Download quotation PDF' }).click()
      expect((await download).suggestedFilename()).toMatch(/^QT-.*\.pdf$/)

      await sidebar(page).getByRole('link', { name: realEstate ? 'Properties' : 'Vehicles' }).click()
      await page.getByRole('button', { name: 'Reserve', exact: true }).click()
      await page.getByLabel('Lead', { exact: true }).selectOption({ label: 'Browser Customer · +12025550187' })
      await page.getByRole('button', { name: 'Confirm reservation' }).click()
      await expect(page.getByText('Reserved', { exact: true })).toBeVisible()

      await sidebar(page).getByRole('link', { name: 'Sales pipeline' }).click()
      await page.getByRole('button', { name: 'Complete sale', exact: true }).click()
      await expect(page.getByRole('button', { name: 'Confirm sale' })).toBeDisabled()
      await expect(page.getByText('An accepted quotation is required', { exact: false })).toBeVisible()

      // Provide isolated acceptance, payment and approval records for the close-sale UI.
      const customer = await Lead.findOne({ ...scope, name: 'Browser Customer' })
      const quote = await Quotation.findOne({ ...scope, leadId: customer._id, status: 'Approved' })
      const at = new Date()
      const expiresAt = new Date(Date.now() + 86400000)
      await Quotation.updateOne({ ...scope, _id: quote._id }, { $set: { acceptance: {
        messageId: new mongoose.Types.ObjectId(), at, amountMinor: quote.amounts.total
      } } })
      const workflow = await ReservationWorkflow.create({ ...scope, leadId: customer._id, quotationId: quote._id,
        productId: quote.productId, enquiryId: quote.enquiryId, opportunityId: quote.opportunityId || quote.enquiryId || customer._id,
        expiresAt, status: 'Approved', currency: quote.currency, agreedAmountMinor: quote.amounts.total,
        bookingMinor: quote.amounts.total, paymentAmountMinor: quote.amounts.total,
        paymentStatus: 'Verified', paymentReference: 'TEST-PAY-001',
        documentation: { startedAt: at, finalApprovedAt: at, finalApprovedBy: user._id } })
      await Product.updateOne({ ...scope, _id: quote.productId }, { $set: { 'reservation.workflowId': workflow._id } })
      await Lead.updateOne({ ...scope, _id: customer._id, ...(quote.enquiryId ? { 'enquiries._id': quote.enquiryId } : {}) },
        { $set: { [quote.enquiryId ? 'enquiries.$.opportunity.stage' : 'opportunity.stage']: 'Documentation' } })
      await page.reload()
      await page.getByRole('button', { name: 'Complete sale', exact: true }).click()
      await expect(page.getByLabel('Accepted quotation')).toHaveValue(/QT-/)
      await expect(page.getByLabel('Confirmed payment reference')).toHaveValue('TEST-PAY-001')
      await expect(page.getByLabel('Confirmed payment reference')).not.toBeEditable()
      await expect(page.getByLabel('Completed documentation reference')).toHaveValue(/^DOC-/)
      const documentationReference = await page.getByLabel('Completed documentation reference').inputValue()
      await expect(page.getByLabel('Completed documentation reference')).not.toBeEditable()
      await page.getByRole('button', { name: 'Confirm sale' }).click()
      await expect(page.getByRole('heading', { name: 'Closed Won 1' })).toBeVisible()
      await sidebar(page).getByRole('link', { name: 'Quotations', exact: true }).click()
      await page.getByRole('button', { name: 'View details' }).click()
      await page.getByRole('button', { name: 'Prepare sale confirmation email' }).click()
      await expect(page.getByText('DEMONSTRATION TRANSACTION', { exact: false })).toBeVisible()
      await expect(page.getByText('Documentation approved · ' + documentationReference, { exact: false })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Approve and send sale confirmation' })).toHaveCount(0)
      await expect(page.getByRole('button', { name: 'Revise quotation' })).toHaveCount(0)
      await sidebar(page).getByRole('link', { name: realEstate ? 'Properties' : 'Vehicles' }).click()
      await expect(page.getByText('Sold', { exact: true })).toBeVisible()
      await sidebar(page).getByRole('link', { name: 'Leads', exact: true }).click()
      await page.getByRole('link', { name: 'Browser Customer', exact: true }).click()
      await page.getByRole('heading', { name: 'Enquiries and opportunities', exact: true }).waitFor()
      await page.getByLabel('Requirement title', { exact: true }).fill('Independent follow-on requirement')
      await page.getByLabel('Create an opportunity now').check()
      await page.getByRole('button', { name: 'Save enquiry', exact: true }).click()
      await expect(page.getByText('Independent follow-on requirement · Qualified')).toBeVisible()
      await sidebar(page).getByRole('link', { name: 'Sales pipeline' }).click()
      await expect(page.getByText('Independent follow-on requirement', { exact: true })).toBeVisible()

      await sidebar(page).getByRole('link', { name: 'Customer support' }).click()
      await page.getByRole('button', { name: 'New support ticket' }).click()
      await page.getByLabel('Search customers').fill('Browser Customer')
      await page.getByLabel('Existing customer').selectOption({ label: 'Browser Customer' })
      const saleOption = page.getByLabel('Completed sale')
      await expect(saleOption.locator('option')).toHaveCount(2)
      await saleOption.selectOption({ index: 1 })
      await page.getByLabel('Subject', { exact: true }).fill('Delivery question')
      await page.getByLabel('Description').fill('Confirm arrival date')
      await page.getByRole('button', { name: 'Save ticket' }).click()
      await expect(page.getByRole('heading', { name: /SUP-.*Delivery question/ })).toBeVisible()
      await expect(page.getByText('Linked property · ' + listing)).toBeVisible()
      await page.getByLabel('Internal note', { exact: true }).fill('Check the handover records.')
      await page.getByRole('button', { name: 'Add internal note' }).click()
      await expect(page.getByText(/Internal note · Check the handover records/)).toBeVisible()
      await page.getByRole('button', { name: 'Update status' }).click()
      await page.getByLabel('Next status').selectOption('Resolved')
      await page.getByLabel('Resolution note').fill('Checked handover records with the customer.')
      await page.getByLabel('Customer-facing resolution (optional)').fill('The handover was confirmed.')
      if (realEstate) {
        const refreshed = page.waitForResponse(response => /\/support\/[a-f0-9]{24}$/.test(response.url()) &&
          response.request().method() === 'GET')
        await InboxRevision.updateOne(scope, { $set: { revision: randomBytes(8).toString('hex'), origin: 'background-resolution-fixture' } }, { upsert: true })
        await refreshed
        await expect(page.getByLabel('Customer-facing resolution (optional)')).toHaveValue('The handover was confirmed.')
      }
      await page.getByRole('button', { name: 'Save status' }).click()
      await expect(page.getByText('Resolution · Checked handover records with the customer.')).toBeVisible()
      await page.getByLabel('Support email type').selectOption('Resolution confirmation')
      await page.getByRole('button', { name: 'Prepare support email' }).click()
      await expect(page.getByLabel('Review email')).toHaveValue(/Browser Customer[\s\S]*The handover was confirmed/)
      await expect(page.getByLabel('Review email')).not.toHaveValue(/Checked handover records with the customer/)
      await expect(page.getByRole('button', { name: 'Approve and send support email' })).toHaveCount(0)
      if (realEstate) {
        const legacyTicket = await SupportTicket.findOne({ ...scope, subject: 'Delivery question' })
        await SupportTicket.collection.updateOne({ _id: legacyTicket._id }, { $unset: { cycle: '' } })
        await page.clock.install()
        const recentAttempt = new Date(Date.now() - 295000)
        await Message.create({ ...scope, leadId: legacyTicket.leadId, supportTicketId: legacyTicket._id, supportCycle: 0,
          supportEmailKind: 'Acknowledgement', channel: 'Email', direction: 'Outbound', eventId: 'support-recovery-browser',
          subject: 'Support acknowledgement', body: 'Previously approved acknowledgement', simulated: false,
          providerMailbox: 'support@example.test', threadId: 'browser-support-thread', deliveryStatus: 'Unknown',
          gmailVerification: 'Missing', gmailSendAttemptAt: recentAttempt, gmailFailure: 'Gmail Sent was checked and no matching message was found.' })
        await page.reload()
        await expect(page.getByRole('button', { name: 'Check Gmail Sent' })).toBeVisible()
        await expect(page.getByText('Retry becomes available five minutes after the last send attempt.')).toBeVisible()
        await expect(page.getByRole('button', { name: 'Approve retry' })).toHaveCount(0)
        await page.clock.fastForward(10000)
        await expect(page.getByRole('button', { name: 'Approve retry' })).toBeVisible()
      }
      await page.getByRole('link', { name: 'All support tickets' }).click()
      await expect(page.getByRole('heading', { name: 'Support dashboard' })).toBeVisible()
      await page.getByLabel('Filter by property').fill(listing)
      await page.getByRole('combobox', { name: 'Filter by status' }).selectOption('Resolved')
      await page.getByRole('button', { name: 'Apply filters' }).click()
      await expect(page.getByRole('link', { name: 'Delivery question' })).toBeVisible()

      await sidebar(page).getByRole('link', { name: 'Automation', exact: true }).click()
      await page.getByLabel('Hours before the appointment').fill('12')
      await page.getByRole('button', { name: 'Save automation settings' }).click()
      await expect(page.getByText('Automation settings saved.')).toBeVisible()

      await sidebar(page).getByRole('link', { name: 'Global search' }).click()
      await page.getByLabel('Search CRM records').fill(listing)
      await page.getByRole('button', { name: 'Search', exact: true }).click()
      await expect(page.getByRole('link', { name: new RegExp(listing + '.*DEMO-1') })).toBeVisible()

      await sidebar(page).getByRole('link', { name: 'Reports', exact: true }).click()
      await expect(page.getByText('Sales completed', { exact: true })).toBeVisible()
      const revenue = page.getByRole('row').filter({ hasText: 'Sales completed' })
      await expect(revenue.getByText('Demonstration', { exact: true })).toBeVisible()
      await expect(revenue.getByRole('cell').last()).toHaveText(/^AED \d+\.\d{2}$/)
      const uiAmount = (await revenue.getByRole('cell').last().textContent()).split(' ')[1]
      await expect(page.getByRole('row').filter({ hasText: 'Current support tickets' }))
        .toContainText('Current snapshot (all dates)')
      const reportDownload = page.waitForEvent('download')
      await page.getByRole('button', { name: 'Download CSV' }).click()
      const csv = await readFile(await (await reportDownload).path(), 'utf8')
      expect(csv).toContain('"AED","Demonstration","' + uiAmount + '"')
      await page.getByLabel('From', { exact: true }).fill('2020-01-01')
      await page.getByLabel('Through', { exact: true }).fill('2020-01-01')
      await page.getByRole('button', { name: 'Apply dates' }).click()
      await expect(page.getByRole('row').filter({ hasText: 'Sales completed' })).toHaveCount(0)
      await expect(page.getByRole('row').filter({ hasText: 'Current support tickets' })).toBeVisible()

    } finally {
      await Promise.all([Appointment, AutomationSettings, DocumentationFile, Lead, Message, Notification, Product, Quotation, ReservationWorkflow, SupportTicket, User].map(model => model.deleteMany(scope)))
      if (user) await Session.deleteMany({ userId: user.id })
      await Organization.deleteOne({ _id: organization.id })
    }
  })
}

test('reviews a quotation reply and saves a revision draft without sending', async ({ page }) => {
  const prefix = randomBytes(8).toString('hex')
  const password = randomBytes(16).toString('hex')
  const email = prefix + '@example.test'
  const organization = await Organization.create({ slug: prefix, name: 'Negotiation browser test', industry: 'real-estate' })
  const scope = { organizationId: organization.id }
  try {
    const user = await User.create({ ...scope, email, name: 'Sales manager', role: 'sales-manager',
      passwordHash: await bcrypt.hash(password, 4) })
    const lead = await Lead.create({ ...scope, name: 'Family Villa customer', email: 'buyer@example.test', assigneeId: user.id,
      enquiries: [{ title: 'Family Villa enquiry', opportunity: { title: 'Family Villa opportunity', stage: 'Quotation Sent' } }] })
    const enquiryId = lead.enquiries[0].id
    const product = await Product.create({ ...scope, reference: 'FV-1', title: 'Family Villa', price: 3325000 })
    const quotation = await Quotation.create({ ...scope, leadId: lead.id, enquiryId, opportunityId: enquiryId,
      productId: product.id, productTitle: product.title, productReference: product.reference, customerName: lead.name,
      status: 'Approved', approvedBy: user.id, approvedAt: new Date(), currency: 'AED', validUntil: new Date(Date.now() + 86400000),
      lines: [{ description: product.title, unitPriceMinor: 332500000, quantity: 1 }],
      amounts: { subtotal: 332500000, discount: 0, tax: 0, total: 332500000 }, taxBps: 0, discountBps: 0 })
    const mailbox = 'desk@example.test'
    const at = Date.now()
    await Message.create([
      { ...scope, leadId: lead.id, channel: 'Email', direction: 'Outbound', simulated: false, providerMailbox: mailbox,
        quotationId: quotation.id, recipients: [lead.email], subject: 'Family Villa quotation', providerId: 'fv-out',
        outboundHeader: '<fv-out@example.test>', deliveryStatus: 'Accepted', threadId: 'family-thread',
        body: 'Approved quotation for AED 3,325,000.', eventId: 'fv-out', occurredAt: new Date(at - 1000) },
      { ...scope, leadId: lead.id, channel: 'Email', direction: 'Inbound', simulated: false, providerMailbox: mailbox,
        sender: lead.email, senderAddress: lead.email, subject: 'Re: Family Villa quotation',
        inReplyTo: '<fv-out@example.test>', threadId: 'family-thread', eventId: 'fv-in', occurredAt: new Date(at),
        body: 'Could you accept AED 3,200,000?\n\nOn Monday the agent wrote:\n> Approved quotation for AED 3,325,000.' }
    ])
    await page.goto('/')
    await page.getByLabel('Email').fill(email)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await sidebar(page).getByRole('link', { name: 'Unified inbox' }).click()
    await page.getByRole('button', { name: /Re: Family Villa quotation/ }).click()
    await expect(page.getByText('Show quoted message')).toBeVisible()
    await expect(page.locator('details').filter({ hasText: 'Show quoted message' })).not.toHaveAttribute('open', '')
    await page.getByRole('button', { name: 'Review quotation reply' }).click()
    await expect(page.getByRole('spinbutton', { name: 'Customer counteroffer' })).toHaveValue('3200000')
    page.on('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: 'Start negotiation' }).click()
    await expect(page.getByRole('button', { name: 'Record negotiation action' })).toBeVisible()
    await page.getByRole('link', { name: 'Revise quotation' }).click()
    await page.getByRole('button', { name: 'Revise quotation' }).click()
    await expect(page.getByRole('heading', { name: 'Revise commercial terms' })).toBeVisible()
    await page.getByLabel('Unit price', { exact: true }).fill('3200000')
    await page.getByRole('button', { name: 'Save revision draft' }).click()
    await expect(page.getByText('Revised total', { exact: false })).toContainText('3,200,000')
    await expect(page.getByRole('heading', { name: 'Quotation versions' })).toBeVisible()
    expect(await Message.countDocuments({ ...scope, direction: 'Outbound' })).toBe(1)
  } finally {
    await Promise.all([Message, Quotation, Product, Lead, User].map(model => model.deleteMany(scope)))
    await Organization.deleteOne({ _id: organization.id })
  }
})


test('confirms an existing acceptance and requires a separate reservation approval', async ({ page }) => {
  const prefix = randomBytes(8).toString('hex')
  const email = prefix + '@example.test'
  const password = randomBytes(16).toString('hex')
  const org = await Organization.create({ slug: prefix, name: 'Reservation browser test', industry: 'real-estate',
    reservationSettings: { documents: ['Identity document'], instructions: 'Use the verified company portal.' } })
  const scope = { organizationId: org.id }
  let user
  try {
    user = await User.create({ ...scope, email, name: 'Manager', role: 'sales-manager', passwordHash: await bcrypt.hash(password, 4) })
    const lead = await Lead.create({ ...scope, name: 'Reservation Customer', email: 'acceptance@example.test',
      enquiries: [{ title: 'Family Villa enquiry', opportunity: { stage: 'Negotiation', title: 'Family Villa' } }] })
    const product = await Product.create({ ...scope, title: 'Family Villa R1 listing', reference: 'FV-R1', price: 3325000, location: 'Dubai' })
    const enquiryId = lead.enquiries[0].id
    const quote = await Quotation.create({ ...scope, leadId: lead.id, enquiryId, opportunityId: enquiryId,
      productId: product.id, productTitle: product.title, customerName: lead.name, status: 'Approved',
      revisionNumber: 1, discountMode: 'target', targetTotalMinor: 319970000, currency: 'AED',
      lines: [{ description: product.title, unitPriceMinor: 332500000, quantity: 1 }],
      amounts: { subtotal: 332500000, discount: 12530000, tax: 0, total: 319970000 }, validUntil: new Date(Date.now() + 86400000) })
    const mailbox = 'reservations@example.test'
    const common = { ...scope, leadId: lead.id, channel: 'Email', simulated: false, providerMailbox: mailbox, threadId: 'acceptance-thread' }
    await Message.create([
      { ...common, direction: 'Outbound', quotationId: quote.id, recipients: [lead.email], subject: 'R1 approved quotation',
        providerId: 'r1-out', deliveryStatus: 'Accepted', outboundHeader: '<r1@example.test>',
        eventId: 'r1-out', occurredAt: new Date(Date.now() - 500), body: 'Approved quote AED 3,199,700' },
      { ...common, direction: 'Inbound', senderAddress: lead.email, subject: 'Re: R1 approved quotation',
        eventId: 'r1-in', inReplyTo: '<r1@example.test>', replyHeader: '<r1-accept@example.test>',
        occurredAt: new Date(), body: 'I accept the revised quotation at AED 3,199,700.' }
    ])
    await page.goto('/')
    await page.getByLabel('Email').fill(email)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await sidebar(page).getByRole('link', { name: 'Unified inbox' }).click()
    await page.getByRole('button', { name: /Re: R1 approved quotation/ }).click()
    await page.getByRole('button', { name: 'Review quotation reply' }).click()
    await expect(page.getByRole('button', { name: 'Start negotiation' })).toHaveCount(0)
    page.on('dialog', dialog => dialog.accept())
    await page.getByRole('button', { name: 'Confirm acceptance and proceed to reservation' }).click()
    await expect(page.getByRole('heading', { name: 'Reservation', exact: true })).toBeVisible()
    expect((await Product.findById(product.id)).status).toBe('Available')
    await page.getByLabel('Booking amount').fill('50000')
    await page.getByLabel('Reservation expiry (Asia/Dubai)').fill(new Date(Date.now() + 86400000 + 14400000).toISOString().slice(0, 16))
    await page.getByRole('button', { name: 'Save reservation draft' }).click()
    await page.getByRole('button', { name: 'Submit reservation for approval' }).click()
    await page.getByRole('button', { name: 'Approve and hold property' }).click()
    await expect(page.getByText('Approved · Property Reserved')).toBeVisible()
    await expect(page.getByLabel('Payment status')).toHaveValue('Pending')
    await Message.create({ ...common, direction: 'Inbound', senderAddress: lead.email, subject: 'Re: R1 booking payment',
      eventId: 'r1-payment-report', inReplyTo: '<r1@example.test>', replyHeader: '<r1-payment@example.test>',
      occurredAt: new Date(), body: 'I made a simulated booking payment of AED 50,000. Payment reference: DEMO-PAY-1001.' })
    await sidebar(page).getByRole('link', { name: 'Unified inbox' }).click()
    await page.getByRole('button', { name: /Re: R1 booking payment/ }).click()
    await page.getByRole('article').filter({ hasText: 'DEMO-PAY-1001' }).getByRole('button', { name: 'Review quotation reply' }).click()
    await expect(page.getByText('Booking payment reported', { exact: true })).toBeVisible()
    await expect(page.getByRole('spinbutton', { name: 'Customer counteroffer' })).toHaveCount(0)
    await page.getByRole('link', { name: 'Review booking payment' }).click()
    await expect(page.getByLabel('Payment amount')).toHaveValue('50000')
    await expect(page.getByLabel('Payment reference', { exact: true })).toHaveValue('DEMO-PAY-1001')
    expect((await ReservationWorkflow.findOne({ ...scope, quotationId: quote.id })).paymentStatus).toBe('Pending')
    await expect(page.getByLabel('Reservation message')).toHaveCount(0)
    await page.getByLabel('Payment status').selectOption('Verified')
    await page.getByLabel('I checked the payment against company records').check()
    await page.getByRole('button', { name: 'Record payment and documents' }).click()
    await expect(page.getByLabel('Reservation message')).toHaveValue('Payment confirmation')
    await page.getByRole('button', { name: 'Prepare reservation message' }).click()
    await expect(page.getByLabel('Review and edit before sending')).toHaveValue(/SIMULATED PAYMENT[\s\S]*3,149,700/)
    await expect(page.getByRole('button', { name: 'Approve and send reservation message' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Proceed to documentation' }).click()
    await expect(page.getByRole('heading', { name: 'Documentation', exact: true })).toBeVisible()
    await page.getByLabel('Upload document').setInputFiles({ name: 'document.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n9\n%%EOF\n') })
    await page.getByRole('button', { name: 'Upload for review' }).click()
    await expect(page.getByRole('button', { name: 'Download document.pdf' })).toBeVisible()
    await page.getByLabel('Verification status for Identity document').selectOption('Verified')
    await page.getByRole('button', { name: 'Save document review' }).click()
    await expect(page.getByText(/0 mandatory documents outstanding/)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Final documentation approval' })).toBeDisabled()
    expect(await Message.countDocuments({ ...scope, direction: 'Outbound' })).toBe(1)
  } finally {
    await Promise.all([DocumentationFile, ReservationWorkflow, Message, Quotation, Product, Lead, User].map(model => model.deleteMany(scope)))
    if (user) await Session.deleteMany({ userId: user.id })
    await Organization.deleteOne({ _id: org.id })
  }
})

test('retains an unresolved Gmail compose intent across a browser reload', async ({ page }) => {
  const slug = randomBytes(8).toString('hex')
  const password = randomBytes(16).toString('hex')
  const org = await Organization.create({ slug, name: 'Compose intent test', industry: 'real-estate' })
  const scope = { organizationId: org._id }
  const user = await User.create({ ...scope, name: 'Compose manager', role: 'sales-manager', email: slug + '@example.test',
    passwordHash: await bcrypt.hash(password, 4) })
  await Lead.create({ ...scope, name: 'Compose customer', email: 'compose-customer@example.test' })
  const ids = []
  const headers = { 'Access-Control-Allow-Origin': 'http://localhost:5180', 'Access-Control-Allow-Credentials': 'true' }
  try {
    await page.route('**/api/v1/inbox/providers', route => route.fulfill({ headers, json: {
      data: { channels: [{ channel: 'Email', mode: 'gmail', live: true }] }
    } }))
    await page.route('**/api/v1/inbox/reply', route => {
      ids.push(route.request().postDataJSON().eventId)
      return route.fulfill({ status: 202, headers, json: { data: { deliveryStatus: 'Unknown' } } })
    })
    await page.goto('/')
    await page.getByLabel('Email').fill(user.email)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await sidebar(page).getByRole('link', { name: 'Unified inbox' }).click()
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.getByRole('button', { name: 'Compose', exact: true }).click()
      await page.getByLabel('Customer lead', { exact: true }).selectOption({ label: 'Compose customer · compose-customer@example.test' })
      await page.getByLabel('Subject', { exact: true }).fill('Existing approved draft')
      await page.getByLabel('Message', { exact: true }).fill('Please review the approved information.')
      await page.getByRole('button', { name: 'Send email', exact: true }).click()
      await expect(page.getByText('Open the outgoing email in Sent to check delivery or retry.')).toBeVisible()
      if (attempt === 0) await page.reload()
    }
    expect(ids).toHaveLength(2)
    expect(ids[1]).toBe(ids[0])
  } finally {
    await Session.deleteMany({ userId: user._id })
    await Promise.all([Lead.deleteMany(scope), User.deleteMany(scope), Organization.deleteOne({ _id: org._id })])
  }
})

test('refreshes an open Inbox conversation from a worker and renders HTML email as text', async ({ page }) => {
  const slug = randomBytes(8).toString('hex')
  const password = randomBytes(16).toString('hex')
  const org = await Organization.create({ slug, name: 'Mailbox browser test', industry: 'real-estate' })
  const scope = { organizationId: org._id }
  const user = await User.create({ ...scope, name: 'Mailbox manager', role: 'sales-manager', email: slug + '@example.test',
    passwordHash: await bcrypt.hash(password, 4) })
  const lead = await Lead.create({ ...scope, name: 'Live inbox customer', email: 'live-inbox-customer@example.test' })
  const mailbox = 'desk@example.test'
  const threadId = 'browser-mail'
  const original = { ...scope, leadId: lead._id, channel: 'Email', direction: 'Inbound', providerMailbox: mailbox,
    threadId, gmailRelevant: true, simulated: false, subject: 'Original conversation', body: 'Previous update',
    deliveryStatus: 'Received', eventId: 'mail-before', providerId: 'mail-before' }
  try {
    await Message.create([
      original,
      ...Array.from({ length: 12 }, (_, index) => ({
        ...original, threadId: 'other-' + index, subject: 'Separate conversation ' + index,
        eventId: 'other-' + index, providerId: 'other-' + index, occurredAt: new Date(Date.now() - 60000)
      })),
      { ...original, eventId: 'mail-long', providerId: 'mail-long', occurredAt: new Date(Date.now() - 10000),
        body: Array.from({ length: 65 }, (_, index) => 'Earlier property note ' + index).join('\n') }
    ])
    await Lead.updateOne({ ...scope, _id: lead._id }, { $push: { activities: {
      kind: 'Follow-up', text: 'Confirm the available viewing options', createdAt: new Date(), dueAt: new Date(Date.now() + 3600000)
    } } })
    const remoteRequests = []
    await page.route('https://example.test/pixel', route => {
      remoteRequests.push(route.request().url())
      return route.abort()
    })
    await page.goto('/')
    await page.getByLabel('Email').fill(user.email)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await sidebar(page).getByRole('link', { name: 'Unified inbox' }).click()
    await page.getByRole('button', { name: /Original conversation/ }).click()
    const detail = page.locator('.conversation-detail')
    await expect(detail.getByText('Previous update')).toBeVisible()
    const safe = normalizeGmailMessage({ id: 'mail-after', threadId, labelIds: ['INBOX'], internalDate: String(Date.now()), payload: {
      headers: [{ name: 'From', value: lead.email }, { name: 'Subject', value: 'New multilingual reply' }],
      mimeType: 'text/html', body: { data: Buffer.from('<p>مرحبًا &amp; bonjour</p><img src="https://example.test/pixel">' +
        '<script>unsafe fixture text</script><blockquote>Quoted earlier email</blockquote>').toString('base64url') }
    } }, mailbox)
    await Message.create({ ...original, eventId: 'mail-after', providerId: safe.providerId, occurredAt: safe.occurredAt,
      senderAddress: lead.email, subject: safe.subject, body: safe.body })
    await InboxRevision.updateOne(scope, { $set: { revision: slug, origin: 'background-browser-fixture' } }, { upsert: true })
    await expect(detail.getByText('مرحبًا & bonjour')).toBeVisible()
    await expect(detail.getByText('Quoted earlier email')).toBeHidden()
    await detail.getByText('Show quoted message').click()
    await expect(detail.getByText(/Quoted earlier email/)).toBeVisible()
    await expect(detail.getByText('unsafe fixture text')).toHaveCount(0)
    expect(remoteRequests).toEqual([])
    const list = page.getByRole('region', { name: 'Conversation list' })
    for (const width of [1280, 700]) {
      await page.setViewportSize({ width, height: 800 })
      for (const panel of [list, detail]) {
        expect(await panel.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true)
        expect(await panel.evaluate(element => getComputedStyle(element).overflowY)).toBe('auto')
      }
      await detail.evaluate(element => { element.scrollTop = 0 })
      await list.evaluate(element => { element.scrollTop = 80 })
      expect(await detail.evaluate(element => element.scrollTop)).toBe(0)
    }
    await page.setViewportSize({ width: 1280, height: 800 })
    await sidebar(page).getByRole('link', { name: 'Leads', exact: true }).click()
    await page.getByRole('link', { name: lead.name }).click()
    await expect(page.getByText('مرحبًا & bonjour')).toBeVisible()
    await expect(page.getByText('Received', { exact: true }).first()).toBeVisible()
    const followUps = page.getByRole('region', { name: 'Open follow-ups (1)' })
    await expect(followUps.getByText('Confirm the available viewing options')).toBeVisible()
    await expect(followUps.getByRole('button', { name: 'Mark complete' })).toBeVisible()
  } finally {
    await Session.deleteMany({ userId: user._id })
    await Promise.all([InboxRevision.deleteMany(scope), Message.deleteMany(scope), Lead.deleteMany(scope), User.deleteMany(scope),
      Organization.deleteOne({ _id: org._id })])
  }
})
