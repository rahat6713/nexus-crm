import mongoose from 'mongoose'

const { Schema } = mongoose
const objectId = Schema.Types.ObjectId
const tenant = { type: objectId, required: true, index: true }
const schema = fields => new Schema(fields, { timestamps: true })
const organizations = schema({
  slug: { type: String, unique: true },
  name: String,
  demoSlot: Number,
  demoExpiresAt: Date,
  industry: { type: String, enum: ['real-estate', 'automotive'] },
  currency: { type: String, default: 'AED' },
  timezone: { type: String, default: 'Asia/Dubai' },
  reservationSettings: { documents: [String], instructions: String, checklist: [{ name: String, required: Boolean }] },
  supportSettings: { autoAssign: Boolean, responseHours: Number, resolutionHours: Number, reminderHours: Number },
  quotationDefaults: { taxBps: Number, validityDays: Number, paymentTerms: String, terms: String }
})
organizations.index({ demoSlot: 1 }, { unique: true, partialFilterExpression: { demoSlot: { $type: 'number' } } })
organizations.index({ demoExpiresAt: 1 })
export const Organization = mongoose.model('Organization', organizations)
export const roles = ['super-admin', 'organization-admin', 'sales-manager', 'salesperson', 'support-agent', 'customer']
export const User = mongoose.model('User', schema({
  organizationId: tenant,
  email: { type: String, required: true, unique: true },
  username: { type: String, trim: true, lowercase: true, match: /^[a-z0-9][a-z0-9_.-]{2,63}$/, index: { unique: true, partialFilterExpression: { username: { $type: 'string' } } } },
  name: String,
  passwordHash: { type: String, select: false },
  role: { type: String, enum: roles, required: true },
  active: { type: Boolean, default: true },
  available: { type: Boolean, default: true }
}))
const sessions = schema({ userId: objectId, digest: String, expiresAt: Date })
sessions.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
export const Session = mongoose.model('Session', sessions)

const products = schema({
  organizationId: tenant,
  reference: String,
  title: String,
  description: String,
  location: String,
  price: Number,
  attributes: Schema.Types.Mixed,
  status: { type: String, enum: ['Available', 'Reserved', 'Sold', 'Rented', 'Unavailable'], default: 'Available' },
  published: { type: Boolean, default: false },
  fictional: { type: Boolean, default: false },
  reservation: { workflowId: objectId, leadId: objectId, createdAt: Date, expiresAt: Date },
  archivedAt: Date
})
products.index({ organizationId: 1, reference: 1 }, { unique: true })
products.index({ status: 1, 'reservation.expiresAt': 1 })
export const Product = mongoose.model('Product', products)

export const stages = ['New', 'Assigned', 'Contacted', 'In Progress', 'Qualified', 'Unqualified', 'Follow-up Required', 'Converted', 'Lost']
const opportunityFields = {
  title: String, value: Number, stage: String, convertedAt: Date,
  sale: {
    quotationId: objectId, productId: objectId, bookedTotalMinor: Number, currency: String,
    paymentReference: String, documentationReference: String, completedBy: objectId, completedAt: Date
  },
  history: [{ _id: false, from: String, to: String, userId: objectId, changedAt: Date }]
}
const leads = schema({
  organizationId: tenant,
  name: String,
  email: String,
  phone: String,
  source: String,
  budget: Number,
  requirements: String,
  shortlistedProductIds: [objectId],
  gmailGenerated: Boolean,
  assigneeId: objectId,
  status: { type: String, enum: stages, default: 'New' },
  opportunity: opportunityFields,
  enquiries: [{
    title: String, requirements: String, budget: Number, location: String, propertyType: String,
    bedrooms: Number, intent: String, shortlistedProductIds: [objectId], sourceKey: String, status: String, createdAt: Date,
    opportunity: opportunityFields
  }],
  activities: [{ text: String, kind: String, enquiryId: objectId, dueAt: Date, completedAt: Date, actorId: objectId, createdAt: Date,
    negotiationKey: String, quotationId: objectId, opportunityId: objectId, messageId: objectId, currency: String,
    counterofferMinor: Number, proposalMinor: Number, agreedAmountMinor: Number }],
  archiveHistory: [{ action: String, actorId: objectId, at: Date, reason: String }],

  archivedAt: Date
})
for (const field of ['email', 'phone']) {
  leads.index({ organizationId: 1, [field]: 1 }, {
    unique: true, partialFilterExpression: { [field]: { $type: 'string' } }
  })
}
export const Lead = mongoose.model('Lead', leads)

const appointments = schema({
  organizationId: tenant,
  leadId: { type: objectId, required: true },
  enquiryId: objectId,
  opportunityId: objectId,
  timezone: String,
  emailOptions: { approved: Boolean, reminderHours: Number },
  emailJobs: [{
    kind: String, status: String, dueAt: Date, recipient: String, subject: String, body: String,
    startedAt: Date, sendAttemptAt: Date, sentAt: Date, failure: String, gmailMessageId: String, providerId: String, replyParentId: String, attemptedMailbox: String, verifyBeforeSend: Boolean, verification: String, checks: Number, nextCheckAt: Date
  }],
  history: [{
    status: String, startsAt: Date, previousStart: Date, previousStatus: String, actorId: objectId, at: Date
  }],
  productId: { type: objectId, required: true },
  employeeId: { type: objectId, required: true },
  customerName: String,
  productTitle: String,
  kind: { type: String, enum: ['Viewing', 'Test drive'] },
  startsAt: Date,
  duration: Number,
  slots: [Date],
  active: { type: Boolean, default: true },
  status: { type: String, enum: ['Scheduled', 'Confirmed', 'Completed', 'Cancelled', 'No-show'], default: 'Scheduled' },
  location: String,
  notes: String,
  feedback: String,
  completion: { interest: String, concerns: String, nextAction: String, followUpAt: Date, recordedAt: Date },
  completedAt: Date,
  followUpTaskId: objectId
})
appointments.set('optimisticConcurrency', true)
appointments.index({ 'emailJobs.status': 1, 'emailJobs.dueAt': 1 })
for (const resource of ['employeeId', 'productId']) {
  appointments.index({ organizationId: 1, [resource]: 1, slots: 1 }, {
    unique: true, partialFilterExpression: { active: true }
  })
}
appointments.index({ organizationId: 1, startsAt: 1 })
appointments.index({ active: 1, startsAt: 1 })
appointments.index({ status: 1, updatedAt: 1 })
export const Appointment = mongoose.model('Appointment', appointments)

const quotationLine = new Schema({
  description: { type: String, required: true },
  unitPriceMinor: { type: Number, required: true },
  quantity: { type: Number, required: true }
}, { _id: false })
const quotations = schema({
  organizationId: tenant,
  leadId: { type: objectId, required: true },
  enquiryId: objectId,
  opportunityId: objectId,
  introduction: String,
  productId: { type: objectId, required: true },
  customerName: String,
  productTitle: String,
  productReference: String,
  productLocation: String,
  currency: String,
  validUntil: Date,
  lines: [quotationLine],
  discountBps: Number,
  discountMode: String,
  discountMinor: Number,
  targetTotalMinor: Number,
  acceptance: { messageId: objectId, actorId: objectId, at: Date, amountMinor: Number,
    emailExcerpt: String, sender: String, receivedAt: Date },
  taxBps: Number,
  amounts: { subtotal: Number, discount: Number, tax: Number, total: Number },
  status: { type: String, enum: ['Draft', 'Pending approval', 'Approved', 'Rejected'], default: 'Draft' },
  approvedBy: objectId,
  approvedAt: Date,
  revisesId: objectId,
  originalQuotationId: objectId,
  revisionNumber: Number,
  counterofferMinor: Number,
  pdfSnapshot: { type: Buffer, select: false },
  paymentTerms: String,
  terms: String
})
quotations.index({ organizationId: 1, createdAt: -1 })
quotations.index({ organizationId: 1, revisesId: 1 }, {
  unique: true, partialFilterExpression: { revisesId: { $type: 'objectId' }, status: { $in: ['Draft', 'Pending approval', 'Approved'] } }
})
quotations.index({ organizationId: 1, 'acceptance.messageId': 1 }, {
  unique: true, partialFilterExpression: { 'acceptance.messageId': { $type: 'objectId' } }
})
export const Quotation = mongoose.model('Quotation', quotations)

const reservationWorkflows = schema({
  organizationId: tenant, quotationId: { type: objectId, required: true }, leadId: { type: objectId, required: true },
  enquiryId: objectId, opportunityId: objectId, productId: { type: objectId, required: true },
  status: { type: String, enum: ['Draft', 'Pending approval', 'Approved', 'Cancelled'], default: 'Draft' },
  currency: String, agreedAmountMinor: Number, bookingMinor: Number, expiresAt: Date,
  documents: [{ name: String, received: Boolean }], paymentStatus: String, paymentReference: String, paymentReferenceKey: String, notes: String,
  paymentAmountMinor: Number, paymentMessageId: objectId, paymentVerifiedAt: Date, paymentVerifiedBy: objectId,
  documentation: {
    startedAt: Date, startedBy: objectId, completedAt: Date, finalApprovedAt: Date, finalApprovedBy: objectId,
    balancePaidMinor: Number, balanceReference: String, balanceVerifiedAt: Date, balanceVerifiedBy: objectId,
    checklist: [{ name: String, required: Boolean, status: String, reviewedBy: objectId, reviewedAt: Date, notes: String }]
  },
  approvedBy: objectId, approvedAt: Date,
  history: [{ status: String, paymentStatus: String, paymentReference: String, paymentAmountMinor: Number,
    paymentMessageId: objectId, actorId: objectId, at: Date }]
})
reservationWorkflows.index({ organizationId: 1, quotationId: 1 }, { unique: true })
reservationWorkflows.index({ organizationId: 1, opportunityId: 1 }, {
  unique: true, partialFilterExpression: { opportunityId: { $type: 'objectId' }, status: { $in: ['Draft', 'Pending approval', 'Approved'] } }
})
reservationWorkflows.index({ organizationId: 1, paymentReferenceKey: 1 }, {
  unique: true, partialFilterExpression: { paymentReferenceKey: { $type: 'string' } }
})
reservationWorkflows.index({ organizationId: 1, paymentMessageId: 1 }, {
  unique: true, partialFilterExpression: { paymentMessageId: { $type: 'objectId' } }
})
export const ReservationWorkflow = mongoose.model('ReservationWorkflow', reservationWorkflows)

const documentationFiles = schema({
  organizationId: tenant, workflowId: { type: objectId, required: true }, itemId: objectId,
  leadId: objectId, enquiryId: objectId, opportunityId: objectId, messageId: objectId,
  part: String, name: String, size: Number, mime: String, sourceKey: String,
  actorId: objectId, bytes: { type: Buffer, select: false }
})
documentationFiles.index({ organizationId: 1, workflowId: 1, sourceKey: 1 }, { unique: true })
export const DocumentationFile = mongoose.model('DocumentationFile', documentationFiles)

const messages = schema({
  organizationId: tenant,
  leadId: { type: objectId, required: true },
  channel: { type: String, enum: ['Email', 'WhatsApp', 'Call'], required: true },
  direction: { type: String, enum: ['Inbound', 'Outbound'], required: true },
  body: { type: String, required: true },
  eventId: { type: String, required: true },
  simulated: { type: Boolean, default: true },
  providerId: String,
  providerTime: Date,
  senderAddress: String,
  providerMailbox: String,
  gmailRelevant: Boolean,
  gmailExplicit: Boolean,
  gmailLabels: [String],
  gmailAutomated: Boolean,
  gmailConversationArchived: Boolean,
  outboundHeader: String,
  gmailMessageId: String,
  gmailMetadataNextAt: Date,
  replyParentId: String,
  gmailIdentity: String,
  gmailIntentKey: String,
  gmailDuplicateOf: objectId,
  gmailFailure: String,
  gmailVerification: String,
  gmailVerifiedAt: Date,
  gmailMissingAt: Date,
  gmailOriginalFailure: String,
  quotationId: objectId,
  sentBy: objectId,
  quotationStageCheckedAt: Date,
  gmailNegotiationReply: Boolean,
  reservationWorkflowId: objectId,
  supportTicketId: objectId, supportCycle: Number, supportEmailKind: String,
  enquiryId: objectId,
  opportunityId: objectId,
  gmailCompose: Boolean,
  gmailChecks: Number,
  gmailStartedAt: Date,
  gmailSendAttemptAt: Date,
  gmailNextCheckAt: Date,
  sender: String,
  recipients: [String],
  cc: [String],
  occurredAt: Date,
  readBy: [{ type: objectId }],
  inboxArchivedAt: Date,
  attachmentDigest: { type: String, select: false },
  attachments: [{ _id: false, key: String, name: String, size: Number }],
  threadId: String,
  subject: String,
  replyHeader: String,
  inReplyTo: String,
  references: [String],
  deliveryStatus: { type: String, enum: ['Simulated', 'Received', 'Sending', 'Accepted', 'Delivered', 'Failed', 'Unknown'] }
})
messages.index({ channel: 1, deliveryStatus: 1, gmailNextCheckAt: 1 })
messages.index({ organizationId: 1, providerMailbox: 1, gmailIntentKey: 1 }, { unique: true, partialFilterExpression: { gmailIntentKey: { $type: 'string' } } })
messages.index({ organizationId: 1, gmailIdentity: 1 }, { unique: true, partialFilterExpression: { gmailIdentity: { $type: 'string' } } })
messages.index({ organizationId: 1, eventId: 1 }, { unique: true })
messages.index({ organizationId: 1, leadId: 1, createdAt: -1 })
messages.index({ organizationId: 1, channel: 1, providerId: 1 })
messages.index({ organizationId: 1, channel: 1, providerMailbox: 1, threadId: 1 })
export const Message = mongoose.model('Message', messages)

const storedEmailAttachments = schema({
  organizationId: tenant,
  messageId: { type: objectId, required: true },
  source: { type: String, enum: ['inbox', 'support'], required: true },
  part: { type: String, required: true },
  name: String,
  mime: String,
  bytes: { type: Buffer, required: true, select: false }
})
storedEmailAttachments.index({ organizationId: 1, source: 1, messageId: 1, part: 1 }, { unique: true })
export const StoredEmailAttachment = mongoose.model('StoredEmailAttachment', storedEmailAttachments)

const notifications = schema({
  organizationId: tenant,
  employeeId: { type: objectId, required: true },
  appointmentId: objectId,
  supportTicketId: objectId,
  supportKey: String,
  startsAt: { type: Date, required: true },
  kind: { type: String, enum: ['Appointment reminder', 'Appointment follow-up', 'Support assignment', 'Support SLA reminder', 'Support escalation', 'Support customer reply'], required: true },
  readAt: Date
})
notifications.index({ organizationId: 1, appointmentId: 1, startsAt: 1, kind: 1 }, { name: 'appointment_notification_unique', unique: true, partialFilterExpression: { appointmentId: { $type: 'objectId' } } })
notifications.index({ organizationId: 1, employeeId: 1, createdAt: -1 })
notifications.index({ organizationId: 1, supportKey: 1 }, { unique: true, partialFilterExpression: { supportKey: { $type: 'string' } } })
export const Notification = mongoose.model('Notification', notifications)

export const supportStatuses = ['Open', 'Assigned', 'In Progress', 'Waiting for Customer', 'Resolved', 'Closed']
export const supportCategories = ['Handover', 'Maintenance', 'Documentation', 'Billing', 'Complaint', 'General']
export const supportPriorities = ['Low', 'Normal', 'High', 'Urgent']
const supportTickets = schema({
  organizationId: tenant,
  leadId: objectId,
  createdBy: objectId,
  customerName: String, customerEmail: String, reference: String,
  productId: objectId, propertyName: String, enquiryId: objectId, quotationId: objectId,
  saleCompletedAt: Date, assigneeId: objectId,
  category: { type: String, enum: supportCategories, default: 'General' },
  priority: { type: String, enum: supportPriorities, default: 'Normal' },
  source: { type: String, enum: ['Manual', 'Email', 'Phone', 'WhatsApp', 'Walk-in'], default: 'Manual' },
  reviewPending: Boolean, reviewDismissed: Boolean, nativeGmailThread: Boolean, mailbox: String, threadId: String, originKey: String,
  responseDueAt: Date, resolutionDueAt: Date, firstRespondedAt: Date, resolvedAt: Date, closedAt: Date,
  cycleStartedAt: Date, cycle: { type: Number, default: 0 },
  slaHistory: [{ _id: false, startedAt: Date, respondedAt: Date, resolvedAt: Date }],
  audit: [{ action: String, at: Date, actorId: objectId, detail: String }],

  subject: { type: String, required: true },
  description: { type: String, required: true },
  status: { type: String, enum: [...supportStatuses, 'In progress'], default: 'Open' },
  resolution: String,
  customerResolution: String
})
supportTickets.index({ organizationId: 1, createdAt: -1 })
supportTickets.index({ organizationId: 1, reference: 1 }, { unique: true, partialFilterExpression: { reference: { $type: 'string' } } })
supportTickets.index({ organizationId: 1, originKey: 1 }, { unique: true, partialFilterExpression: { originKey: { $type: 'string' } } })
supportTickets.index({ organizationId: 1, mailbox: 1, threadId: 1 })
supportTickets.index({ status: 1, resolutionDueAt: 1 })
export const SupportFile = mongoose.model('SupportFile', schema({
  organizationId: tenant, ticketId: { type: objectId, required: true, index: true }, name: String, mime: String,
  size: Number, bytes: { type: Buffer, select: false }, uploadedBy: objectId
}))
const supportMail = schema({
  organizationId: tenant, previousTicketId: objectId, ticketId: { type: objectId, required: true, index: true }, mailbox: String,
  threadId: String, providerId: String, sender: String, subject: String, body: String, replyHeader: String,
  occurredAt: Date, attachments: [{ _id: false, key: String, name: String, size: Number }]
})
supportMail.index({ organizationId: 1, mailbox: 1, providerId: 1 }, { unique: true })
export const SupportMail = mongoose.model('SupportMail', supportMail)
export const SupportTicket = mongoose.model('SupportTicket', supportTickets)

const automationSettings = schema({
  organizationId: { ...tenant, unique: true },
  reminderEnabled: { type: Boolean, required: true, default: true },
  reminderHours: { type: Number, required: true, min: 1, max: 168, default: 24 },
  followUpEnabled: { type: Boolean, required: true, default: true }
})
export const AutomationSettings = mongoose.model('AutomationSettings', automationSettings)

export const InboxRevision = mongoose.model('InboxRevision', schema({
  organizationId: { ...tenant, unique: true },
  revision: String,
  origin: String
}))

const gmailConnections = schema({
  organizationId: { type: objectId, required: true, unique: true },
  email: String,
  accessCipher: { type: String, select: false },
  refreshCipher: { type: String, select: false },
  expiresAt: Date,
  disabled: { type: Boolean, default: false },
  reauthorizationRequired: { type: Boolean, default: false },
  pendingState: { type: String, select: false },
  connectionVersion: String,
  refreshOwner: String,
  refreshUntil: Date
})
export const GmailConnection = mongoose.model('GmailConnection', gmailConnections)

const gmailStates = schema({
  organizationId: tenant,
  userId: { type: objectId, required: true },
  sessionId: { type: objectId, required: true },
  digest: { type: String, required: true, unique: true },
  browserDigest: { type: String, required: true },
  verifierCipher: { type: String, required: true, select: false },
  expiresAt: { type: Date, required: true }
})
gmailStates.index({ expiresAt: 1 }, { expireAfterSeconds: 0 })
export const GmailOAuthState = mongoose.model('GmailOAuthState', gmailStates)

const gmailSyncSettings = schema({
  organizationId: { type: objectId, required: true, unique: true },
  label: String, mode: String, matchExisting: Boolean, days: Number, keywords: { type: [String], default: undefined }, exclusions: { type: [String], default: undefined },
  lastSync: { status: String, at: Date, imported: Number, skipped: Number, duplicates: Number, review: Number }
})
export const GmailSyncSettings = mongoose.model('GmailSyncSettings', gmailSyncSettings)

const gmailReviews = schema({
  organizationId: tenant, mailbox: { type: String, required: true }, threadId: { type: String, required: true },
  address: String, subject: String, preview: String, occurredAt: Date, reason: String,
  issues: [{ _id: false, providerId: String, address: String, subject: String, occurredAt: Date, reason: String }],
  status: { type: String, enum: ['Pending', 'Ignored', 'Approved'], default: 'Pending' }
})
gmailReviews.index({ organizationId: 1, mailbox: 1, threadId: 1 }, { unique: true })
export const GmailReview = mongoose.model('GmailReview', gmailReviews)

const gmailMailboxSync = schema({
  organizationId: tenant,
  mailbox: { type: String, required: true },
  historyId: String,
  historyPage: String,
  historyStartedAt: Date,
  checkpointAt: Date,
  recoveryBase: String,
  recoveryStartedAt: Date,
  recoveryAfter: Date,
  recoveryPage: String,
  recoveryError: String,
  recentScanAt: Date,
  recentScanStartedAt: Date,
  recentScanPage: String,
  recentScanError: String,
  legacyTokenCipher: { type: String, select: false },
  legacyTokenExpiry: Date,
  legacyTokenConfig: String,
  refreshOwner: String,
  refreshUntil: Date,
  watchExpiresAt: Date,
  watchTopic: String,
  watchError: String,
  watchRetryAt: Date,
  lastSuccess: Date,
  lastAttempt: Date,
  error: String,
  nextAttemptAt: Date,
  consecutiveFailures: Number,
  syncFailed: Boolean,
  pending: { type: Boolean, default: false },
  leaseId: String,
  leaseUntil: Date
})
gmailMailboxSync.index({ organizationId: 1, mailbox: 1 }, { unique: true })
gmailMailboxSync.index({ mailbox: 1, watchTopic: 1 })
export const GmailMailboxSync = mongoose.model('GmailMailboxSync', gmailMailboxSync)
