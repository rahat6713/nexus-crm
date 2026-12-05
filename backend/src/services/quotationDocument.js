import PDFDocument from 'pdfkit'
import { Lead, Organization, Product, Quotation } from '../models/index.js'
import { pipelines } from './pipeline.js'

export const quotationReference = quote => 'QT-' +
  quote.createdAt.toISOString().slice(0, 10).replaceAll('-', '') + '-' + String(quote._id).slice(-10).toUpperCase() + (quote.revisionNumber ? '-R' + quote.revisionNumber : '')
const money = (quote, value) => new Intl.NumberFormat('en-AE', {
  style: 'currency', currency: quote.currency, currencyDisplay: 'code'
}).format(value / 100)
const validity = (quote, org) => new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: org.timezone
}).format(quote.validUntil) + ' (' + org.timezone + ')'
const labels = { subtotal: 'Subtotal', discount: 'Discount', tax: 'Tax', total: 'Total' }

export async function quotationPdf(quote, org, lead, product) {
  if (quote.pdfSnapshot) return { originalname: quotationReference(quote) + '.pdf',
    buffer: Buffer.from(quote.pdfSnapshot), mimetype: 'application/pdf' }
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: quotationReference(quote), Author: org.name } })
  const buffer = new Promise((resolve, reject) => {
    const chunks = []
    doc.on('data', chunk => chunks.push(chunk))
    doc.on('error', reject)
    doc.on('end', () => resolve(Buffer.concat(chunks)))
  })
  doc.fillColor('#4338ca').font('Helvetica-Bold').fontSize(21).text(org.name)
  doc.moveDown(0.5).fillColor('#18243b').fontSize(17).text('Quotation ' + quotationReference(quote))
  doc.font('Helvetica').fontSize(10).text(quote.status + '  |  Valid until ' + validity(quote, org)).moveDown()
  doc.font('Helvetica-Bold').text('Prepared for').font('Helvetica').text(quote.customerName || lead.name)
  if (lead.email) doc.text(lead.email)
  if (lead.phone) doc.text(lead.phone)
  doc.moveDown().font('Helvetica-Bold').text('Property or listing').font('Helvetica').text(quote.productTitle)
  doc.text([quote.productReference || product?.reference, quote.productLocation || product?.location].filter(Boolean).join('  |  '))
  if (quote.introduction) doc.moveDown().text(quote.introduction)
  doc.moveDown().font('Helvetica-Bold').text('Pricing').moveDown(0.5).font('Helvetica')
  for (const line of quote.lines) {
    doc.text(line.description)
    doc.text(line.quantity + ' x ' + money(quote, line.unitPriceMinor) + ' = ' + money(quote, line.quantity * line.unitPriceMinor)).moveDown(0.4)
  }
  for (const field of ['subtotal', 'discount', 'tax', 'total']) {
    doc.font(field === 'total' ? 'Helvetica-Bold' : 'Helvetica').text(labels[field] + ': ' + money(quote, quote.amounts[field]), { align: 'right' })
  }
  for (const [label, value] of [['Payment terms', quote.paymentTerms], ['Terms and conditions', quote.terms]]) {
    if (value) doc.moveDown().font('Helvetica-Bold').text(label).font('Helvetica').text(value)
  }
  doc.end()
  return { originalname: quotationReference(quote) + '.pdf', buffer: await buffer, mimetype: 'application/pdf' }
}

export function quotationEmail(quote, org, product, introduction) {
  return {
    subject: ('Quotation ' + quotationReference(quote) + ' - ' + quote.productTitle).slice(0, 100),
    body: [
      'Hello ' + quote.customerName + ',',
      introduction || 'Please review the attached approved quotation.',
      quote.productTitle + (quote.productReference || product?.reference ? ' (' + (quote.productReference || product.reference) + ')' : ''),
      'Reference: ' + quotationReference(quote),
      ...Object.entries(labels).map(([field, label]) => label + ': ' + money(quote, quote.amounts[field])),
      'Valid until ' + validity(quote, org),
      'The attached PDF contains the line items, payment terms and conditions.',
      org.name
    ].join('\n\n')
  }
}

export async function locateQuotation(tenant, id, leadId) {
  const quote = await Quotation.findOne({ ...tenant, _id: id, ...(leadId ? { leadId } : {}) }).select('+pdfSnapshot')
  if (!quote) return null
  const [lead, org, product] = await Promise.all([
    Lead.findOne({ ...tenant, _id: quote.leadId, archivedAt: null }),
    Organization.findById(tenant.organizationId),
    Product.findOne({ ...tenant, _id: quote.productId })
  ])
  return lead && org && { quote, lead, org, product }
}

export function quotationOpportunity(quote, lead) {
  return quote.enquiryId ? lead.enquiries.id(quote.enquiryId)?.opportunity : lead.opportunity
}

export function completedQuotationSale(quote, lead) {
  const opportunity = quotationOpportunity(quote, lead)
  return opportunity?.stage === 'Closed Won' && opportunity.sale?.quotationId?.equals(quote._id)
    ? opportunity.sale : null
}

export async function recordQuotationSent(tenant, message) {
  if (!message.quotationId || message.gmailNegotiationReply || !message.providerId || !['Accepted', 'Delivered'].includes(message.deliveryStatus)) return
  const quote = await Quotation.findOne({ ...tenant, _id: message.quotationId, leadId: message.leadId, status: 'Approved' })
  if (quote?.revisesId) return
  if (!quote || (!quote.enquiryId && !quote.opportunityId?.equals(quote.leadId)) ||
      (quote.enquiryId && quote.opportunityId && !quote.opportunityId.equals(quote.enquiryId))) return
  const org = await Organization.findById(tenant.organizationId).select('industry')
  const stages = pipelines[org?.industry]
  if (!stages) return
  const from = ['Open', ...stages.slice(0, stages.indexOf('Quotation Sent'))]
  const filter = { ...tenant, _id: quote.leadId, archivedAt: null }
  const path = quote.enquiryId ? 'enquiries.$.opportunity' : 'opportunity'
  if (quote.enquiryId) filter.enquiries = { $elemMatch: { _id: quote.enquiryId, 'opportunity.stage': { $in: from } } }
  else filter['opportunity.stage'] = { $in: from }
  const lead = await Lead.findOne(filter)
  const previous = lead && (quote.enquiryId ? lead.enquiries.id(quote.enquiryId) : lead).opportunity.stage
  if (!previous) return
  if (quote.enquiryId) filter.enquiries.$elemMatch['opportunity.stage'] = previous
  else filter['opportunity.stage'] = previous
  await Lead.updateOne(filter, {
    $set: { [path + '.stage']: 'Quotation Sent' },
    $push: { [path + '.history']: { from: previous, to: 'Quotation Sent', userId: message.sentBy, changedAt: new Date() } }
  })
}
