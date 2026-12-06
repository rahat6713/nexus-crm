import { env } from '../config/env.js'
import { propertyEnquiryEvidence } from './leadEnquiries.js'
import { Message, Quotation } from '../models/index.js'
import { quotationReference } from './quotationDocument.js'
import { splitEmailReply } from '../../../shared/emailReply.mjs'

export function matchesLegacyQuote(row, quote) {
  return ['subtotal', 'discount', 'tax', 'total'].every(key => row.body.includes(key + ': ' +
    new Intl.NumberFormat('en-AE', { style: 'currency', currency: quote.currency }).format(quote.amounts[key] / 100)))
}

export async function findQuotationReply(tenant, message, lead, depth = 0) {
  const simulator = env.PUBLIC_DEMO === 'true' && message.simulated === true &&
    message.providerMailbox === 'sales@nexus-demo.example' && message.threadId?.startsWith('demo-quotation-')
  if (depth >= 12 || (message.simulated && !simulator) || message.supportTicketId || message.gmailAutomated || message.direction !== 'Inbound' || message.channel !== 'Email' ||
      !lead.email || (message.senderAddress || message.sender)?.toLowerCase() !== lead.email.toLowerCase()) return null
  if (propertyEnquiryEvidence(message)?.fresh) return null
  const { reply } = splitEmailReply(message.body)
  const mailbox = message.providerMailbox
  if (!mailbox) return null
  const quoteScope = { ...tenant, leadId: lead._id, status: 'Approved' }
  const parentHeader = message.inReplyTo || message.replyParentId
  const headers = [parentHeader, ...(message.references || [])].filter(Boolean)
  const sentScope = { ...tenant, leadId: lead._id, providerMailbox: mailbox,
    channel: 'Email', direction: 'Outbound', simulated: simulator, recipients: lead.email.toLowerCase(),
    providerId: { $type: 'string' }, deliveryStatus: { $in: simulator ? ['Simulated'] : ['Accepted', 'Delivered'] }, gmailDuplicateOf: null, inboxArchivedAt: null,
    ...(message.occurredAt ? { occurredAt: { $lte: message.occurredAt } } : {}) }
  const { deliveryStatus, providerId, ...parentScope } = sentScope
  const threadScope = message.threadId ? { threadId: message.threadId } : {}
  const directParents = parentHeader && await Message.find({ ...parentScope, ...threadScope,
    $or: [{ outboundHeader: parentHeader }, { gmailMessageId: parentHeader }]
  }).limit(2)
  if (directParents?.length > 1) return null
  const directParent = directParents?.[0]
  if (directParent && (directParent.supportTicketId || !directParent.providerId ||
    !deliveryStatus.$in.includes(directParent.deliveryStatus))) return null

  // A manual reply can omit the original quotation headers from the next Gmail References list.
  // Follow the CRM's saved reply parent within this customer, thread and mailbox instead.
  if (directParent?.replyParentId && !directParent.reservationWorkflowId &&
      (!directParent.quotationId || directParent.gmailNegotiationReply)) {
    const parents = await Message.find({ ...tenant, leadId: lead._id, providerMailbox: mailbox,
      threadId: directParent.threadId, channel: 'Email', inboxArchivedAt: null,
      gmailDuplicateOf: null, occurredAt: { $lte: directParent.occurredAt },
      $or: [{ gmailMessageId: directParent.replyParentId }, { direction: 'Inbound', replyHeader: directParent.replyParentId },
        { direction: 'Outbound', outboundHeader: directParent.replyParentId }]
    }).limit(2)
    if (parents.length !== 1) return null
    const parent = parents[0]
    const ancestor = parent.direction === 'Inbound' ? parent : {
      channel: 'Email', direction: 'Inbound', senderAddress: lead.email, body: '', subject: '',
      providerMailbox: mailbox, threadId: directParent.threadId, occurredAt: directParent.occurredAt,
      inReplyTo: directParent.replyParentId
    }
    const quote = await findQuotationReply(tenant, ancestor, lead, depth + 1)
    return quote && [directParent, message].every(row =>
      (!row.quotationId || quote._id.equals(row.quotationId)) &&
      (!row.enquiryId || quote.enquiryId?.equals(row.enquiryId)) &&
      (!row.opportunityId || (quote.opportunityId || quote.enquiryId || lead._id).equals(row.opportunityId))) ? quote : null
  }
  const enquiryParent = parentHeader && !directParent && await Message.findOne({
    ...tenant, leadId: lead._id, providerMailbox: mailbox, threadId: message.threadId, channel: 'Email',
    direction: 'Inbound', inboxArchivedAt: null, gmailDuplicateOf: null,
    $or: [{ gmailMessageId: parentHeader }, { replyHeader: parentHeader }]
  }).select('enquiryId supportTicketId')
  if (enquiryParent?.supportTicketId) return null
  const linkedVersion = directParent?.reservationWorkflowId && directParent.quotationId
  const outScope = { ...sentScope, gmailNegotiationReply: { $ne: true }, supportTicketId: null,
    ...(linkedVersion ? { quotationId: linkedVersion } : {}) }
  const thread = message.threadId ? { threadId: message.threadId } : null
  const headerMatch = headers.length ? { $or: [{ outboundHeader: { $in: headers } }, { gmailMessageId: { $in: headers } }] } : null
  const referenceText = (message.subject + ' ' + reply).toUpperCase()
  const hasReference = /\bQT-\d{8}-[0-9A-F]{10}(?:-R\d+)?\b/.test(referenceText)
  const replySubject = /^\s*re\s*:/i.test(message.subject || '')
  if ((!thread && !headerMatch && !hasReference && !message.quotationId) ||
      (!headerMatch && !hasReference && !message.quotationId && !replySubject)) return null
  const quotes = await Quotation.find({
    ...quoteScope, ...(enquiryParent?.enquiryId ? { enquiryId: enquiryParent.enquiryId } : {}),
    ...(message.quotationId && !headers.length ? { _id: message.quotationId } : {})
  }).sort({ createdAt: -1 }).limit(100)
  const explicit = quotes.filter(quote => referenceText.match(/\bQT-\d{8}-[0-9A-F]{10}(?:-R\d+)?\b/g)
    ?.includes(quotationReference(quote)))
  const selectors = [thread, headerMatch, ...(explicit.length ? [{ quotationId: { $in: explicit.map(quote => quote._id) } }] : []),
    ...(message.quotationId ? [{ quotationId: message.quotationId }] : [])].filter(Boolean)
  if (!selectors.length) return null
  const rows = await Message.find({ ...outScope, $or: selectors }).sort({ occurredAt: -1 }).limit(50).lean()
  if (!rows.length) return null
  const direct = rows.filter(row => parentHeader && [row.outboundHeader, row.gmailMessageId].includes(parentHeader))
  const referencedRows = rows.filter(row => headers.some(header => [row.outboundHeader, row.gmailMessageId].includes(header)))
  const candidates = (direct.length ? direct : referencedRows.length ? referencedRows : rows).flatMap(row => quotes.filter(quote => row.quotationId
    ? quote._id.equals(row.quotationId)
    : row.subject === ('Quotation for ' + quote.productTitle).slice(0, 100) && matchesLegacyQuote(row, quote)))
  const unique = [...new Map(candidates.map(quote => [quote.id, quote])).values()]
  const referenced = unique.filter(quote => explicit.some(candidate => candidate.id === quote.id))
  if (referenced.length === 1 && (!direct.length || unique.some(quote => quote.id === referenced[0].id))) return referenced[0]
  return unique.length === 1 ? unique[0] : null
}

export async function linkQuotationReply(tenant, message, lead) {
  const quote = await findQuotationReply(tenant, message, lead)
  if (!quote) return null
  const enquiry = quote.enquiryId && lead.enquiries.id(quote.enquiryId)
  const opportunityId = quote.opportunityId || (enquiry?.opportunity?.stage ? enquiry._id : undefined)
  await Message.updateOne({ ...tenant, _id: message._id, quotationId: null }, {
    $set: { quotationId: quote._id, enquiryId: quote.enquiryId, opportunityId }
  })
  return quote
}

const replies = {
  counteroffer: 'Thank you for sharing your offer. I’ll review it before confirming any changes.',
  acceptance: 'Thank you for confirming. I’ll verify availability and share the next reservation steps.',
  rejection: 'Thank you for letting me know. If you would like to revisit your requirements, I’m happy to help.',
  paymentSubmission: 'Thank you for sharing the payment details. We’ll review them against our records and follow up once checked.',
  documents: 'Thank you for sharing the documents. We’ll review them and let you know if anything else is needed.',
  cancellation: 'Thank you for letting us know. We’ll review your reservation cancellation request and follow up.',
  payment: 'Thank you for your payment question. I’ll check the approved terms and get back to you.',
  ambiguous: 'Thank you for your reply. Could you confirm whether you accept the quotation or would like any changes?'
}
export const negotiationResponses = Object.values(replies)

export async function latestCustomerReply(tenant, message, lead) {
  if (!message.threadId) return true
  const latest = await Message.find({
    ...tenant, leadId: lead._id, direction: 'Inbound', channel: 'Email', threadId: message.threadId,
    providerMailbox: message.providerMailbox, $or: [{ senderAddress: lead.email.toLowerCase() }, { sender: lead.email.toLowerCase() }],
    inboxArchivedAt: null, gmailAutomated: { $ne: true }, supportTicketId: null, gmailDuplicateOf: null
  }).sort({ occurredAt: -1, createdAt: -1, _id: -1 }).cursor()
  try {
    for await (const candidate of latest) {
      if (message._id.equals(candidate._id)) return true
      if (await findQuotationReply(tenant, candidate, lead)) return false
    }
    return false
  } finally {
    await latest.close()
  }
}

export function analyseQuotationReply(body, quote, reservation) {
  const { reply } = splitEmailReply(body)
  const mentions = [...reply.matchAll(/(?:\b(?:AED|DHS)\.?\s*(\d[\d,]*(?:\.\d{1,2})?)\s*(million|m\b)?|\b(\d[\d,]*(?:\.\d{1,2})?)\s*(million|m\b)?\s*(?:AED|DHS)\b)/gi)]
  const parsedAmounts = mentions.map(match => ({
    index: match.index,
    amount: Math.round(Number((match[1] || match[3]).replaceAll(',', '')) * (match[2] || match[4] ? 100_000_000 : 100))
  })).filter(entry => Number.isSafeInteger(entry.amount) && entry.amount > 0)
  const amounts = [...new Set(parsedAmounts.map(entry => entry.amount))]
  const different = amounts.filter(value => value !== quote.amounts.total)
  const sentences = reply.split(/(?<=[.!?])\s+|\n+/)
  const budgetConcern = sentences.find(line => /budget|expensive|afford|too high/i.test(line))
  const paymentLanguage = /\b(?:booking (?:amount|payment|fee)|payment|deposit|transfer|receipt|remittance)\b/i
  const paymentRequest = sentences.find(line => /payment plan|instal[l]?ments?|down payment|financ|bank details|payment instructions|(?:how|when|where) (?:do|should|can) (?:i|we) pay/i.test(line) ||
    (paymentLanguage.test(line) && /\?|\b(?:how|can|could|what|confirm|when)\b/i.test(line)))
  const reference = reply.match(/\b(?:(?:payment|transaction|transfer|booking)\s+)?(?:reference(?:\s+(?:number|no\.?))?|ref\.?|transaction\s+id)\s*(?:[:#=-]\s*|\bis\s+)?([A-Z0-9][A-Z0-9/_-]{2,49})(?=\s|[.,;)]|$)/i)?.[1]
  const paymentReference = reference && /\d/.test(reference) ? reference : undefined
  const reportsPayment = /\b(?:paid|transferred|remitted|deposited|(?:made|sent|submitted|completed|processed) (?:a |the |my |our )?(?:simulated |test )?(?:booking |reservation )?(?:payment|deposit|transfer)|(?:payment|deposit|transfer)(?: (?:has been|was|is))? (?:made|sent|submitted|completed|paid|processed)|(?:attached|enclosed|included) (?:the |my |our )?(?:payment |transfer )?(?:receipt|proof of payment))\b/i
  const negatesPayment = /\b(?:not (?:yet )?(?:paid|transferred|completed)|(?:will|would|can|could) (?:pay|transfer|make (?:the |a )?payment))\b/i
  const isPaymentSubmission = sentences.some(line => reportsPayment.test(line) && !negatesPayment.test(line)) &&
    (paymentLanguage.test(reply) || Boolean(reservation && paymentReference))
  const isCancellation = /\b(?:cancel(?:led|ed|lation)?|withdraw)\b[^.!?\n]{0,55}\b(?:reservation|booking|hold)\b|\b(?:reservation|booking|hold)\b[^.!?\n]{0,55}\b(?:cancel(?:led|ed|lation)?|withdraw)\b/i.test(reply) &&
    !/\b(?:if i cancel|if we cancel|can i cancel|can we cancel|cancellation policy|do not cancel|don.t cancel)\b/i.test(reply)
  const isDocumentSubmission = /\b(?:attach(?:ed|ing)?|enclos(?:ed|ing)|upload(?:ed|ing)|submitted|sent|find attached)\b/i.test(reply) &&
    /\b(?:documents?|passport|emirates id|identity (?:card|document)|signed (?:form|agreement)|identification)\b/i.test(reply)
  const paymentAmounts = [...new Set(parsedAmounts.filter(entry => {
    const before = reply.slice(0, entry.index).split(/(?<=[.!?])\s+|\n+/).at(-1)
    const after = reply.slice(entry.index).split(/(?<=[.!?])\s+|\n+/)[0]
    const line = before + after
    return paymentLanguage.test(line) || /\b(?:paid|transferred|remitted|deposited)\b/i.test(line)
  }).map(entry => entry.amount))]
  const paymentAmountMinor = quote.currency === 'AED' && isPaymentSubmission
    ? paymentAmounts.length === 1 ? paymentAmounts[0] : !paymentAmounts.length && amounts.length === 1 ? amounts[0] : undefined
    : undefined
  const rejects = /\b(?:(?:cannot|can.t|do not|don.t|won.t) (?:accept|agree|proceed)|not interested|decline|reject|will not proceed)\b/i.test(reply)
  const offerWording = sentences.some(line => /\b(?:offer|counteroffer|reduce|lower|discount|price|budget|accept|propose)\b/i.test(line) &&
    (!paymentLanguage.test(line) || /\b(?:counteroffer|price|discount)\b/i.test(line)))
  const counterofferMinor = quote.currency === 'AED' && different.length === 1 && offerWording &&
    (!paymentRequest || !paymentAmounts.includes(different[0])) ? different[0] : undefined
  const accepts = !/\b(?:only if|provided that|subject to)\b/i.test(reply) && sentences.some(line => !/\?|\b(?:if|subject to|provided|would|could|consider|might|unless)\b/i.test(line) &&
    /\b(?:(?:i|we)\s+(?:accept|agree to|confirm acceptance of|confirm that (?:i|we) accept|will proceed|am ready to proceed|are ready to proceed)|(?:quotation|quote|offer|terms) (?:is |are )?accepted|(?:please )?proceed (?:with|at|to)|happy to proceed|would like to proceed)\b/i.test(line))
  const foreignAmount = /(?:\b(?:USD|EUR|GBP|SAR|INR|CAD)\s*[\d,]+|[\d,]+\s*(?:USD|EUR|GBP|SAR|INR|CAD)\b|[$€£₹]\s*\d)/i.test(reply)
  const uncertain = /\b(?:not sure|not yet|cannot confirm|not ready|still deciding)\b/i.test(reply)
  const acceptanceAmountMatches = (!amounts.length || (quote.currency === 'AED' && amounts.includes(quote.amounts.total))) &&
    !foreignAmount && !uncertain
  const type = isCancellation ? 'cancellation' : isPaymentSubmission ? 'paymentSubmission' : isDocumentSubmission ? 'documents'
    : counterofferMinor != null && (!accepts || !acceptanceAmountMatches) ? 'counteroffer'
    : rejects && !accepts ? 'rejection'
      : accepts && !rejects && acceptanceAmountMatches && !different.length ? 'acceptance'
        : paymentRequest && !accepts && !rejects ? 'payment' : 'ambiguous'
  const intent = { counteroffer: 'Counteroffer', acceptance: 'Acceptance', rejection: 'Rejection', payment: 'Payment enquiry', paymentSubmission: 'Booking payment reported', documents: 'Documents submitted', cancellation: 'Reservation cancellation request', ambiguous: 'Ambiguous reply' }[type]
  const nextAction = {
    counteroffer: 'Review the counteroffer with an authorized approver.',
    acceptance: 'Confirm the acceptance, then verify availability and prepare a reservation for approval.',
    rejection: 'Record the reason and decide whether a follow-up is appropriate.',
    payment: 'Check approved payment terms before replying.',
    paymentSubmission: !reservation ? 'Locate the reservation before recording a payment.'
      : reservation.paymentStatus === 'Verified' ? 'Compare this report with the payment already recorded on the reservation.'
        : reservation.status === 'Cancelled' ? 'Review the report against your records. The reservation was cancelled.'
          : 'Review the reported amount and reference against the reservation and your payment records.',
    documents: 'Review the submitted documents against the reservation checklist.',
    cancellation: 'Review the reservation before making any cancellation decision.',
    ambiguous: 'Ask the customer to clarify before changing the opportunity.'
  }[type]
  return { reply, type, counterofferMinor: type === 'counteroffer' ? counterofferMinor : undefined,
    paymentAmountMinor: type === 'paymentSubmission' ? paymentAmountMinor : undefined,
    paymentReference: type === 'paymentSubmission' ? paymentReference : undefined, budgetConcern, paymentRequest: type === 'documents' ? undefined : paymentRequest, intent,
    interest: type === 'rejection' ? 'Declined' : type === 'acceptance' || /\binterested\b/i.test(reply) ? 'Interested' : 'Unconfirmed',
    nextAction, draft: replies[type] }
}
