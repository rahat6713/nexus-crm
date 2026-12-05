import { Product } from '../models/index.js'

export const expiredReservation = now => ({
  status: 'Reserved',
  'reservation.expiresAt': { $lte: now }
})

export function releaseExpiredReservations(now = new Date(), organizationId) {
  const filter = {
    ...expiredReservation(now),
    ...(organizationId ? { organizationId } : {})
  }
  return Product.updateMany(filter, {
    $set: { status: 'Available' },
    $unset: { reservation: 1 }
  })
}


export function verifiedBookingMinor(row) {
  if (row.paymentStatus !== 'Verified') return 0
  // Older verifications recorded the booking amount and reference without a separate paid amount.
  return row.paymentAmountMinor ?? row.bookingMinor ?? 0
}

export function outstandingBookingMinor(row) {
  return row.paymentStatus === 'Waived' ? 0 : Math.max(0, (row.bookingMinor ?? 0) - verifiedBookingMinor(row))
}

export function canConfirmBookingPayment(row) {
  return verifiedBookingMinor(row) > 0 && Boolean(row.paymentReference?.trim())
}


export function bookingPaymentSatisfied(row) {
  return row.bookingMinor != null && (row.bookingMinor === 0 || row.paymentStatus === 'Waived' ||
    (canConfirmBookingPayment(row) && outstandingBookingMinor(row) === 0))
}

export const remainingSaleMinor = row => Math.max(0, row.agreedAmountMinor - verifiedBookingMinor(row))

export const documentNameKey = name => name.trim().replace(/\s*\(if applicable\)\s*$/i, '').replace(/\s+/g, ' ').toLowerCase()

export function configuredDocumentation(settings) {
  const items = new Map()
  const configured = settings?.checklist?.length ? settings.checklist
    : (settings?.documents || []).map(name => ({ name, required: true }))
  for (const item of configured) {
    if (documentNameKey(item.name)) items.set(documentNameKey(item.name), { name: item.name.trim(), required: item.required !== false })
  }
  return [...items.values()]
}

export function missingDocumentationItems(checklist, settings) {
  const names = new Set(checklist.map(item => documentNameKey(item.name)))
  return configuredDocumentation(settings).filter(item => !names.has(documentNameKey(item.name)))
    .map(item => ({ ...item, status: 'Pending' }))
}

export function outstandingMandatoryDocuments(checklist, settings) {
  const mandatory = new Map(configuredDocumentation(settings).filter(item => item.required).map(item => [documentNameKey(item.name), item.name]))
  for (const item of checklist) if (item.status === 'Verified') mandatory.delete(documentNameKey(item.name))
  for (const item of checklist) {
    if (item.required && item.status !== 'Verified') mandatory.set(documentNameKey(item.name), item.name)
  }
  return [...mandatory.values()]
}

export function documentationReady(row, settings) {
  const docs = row.documentation
  return Boolean(bookingPaymentSatisfied(row) && docs?.startedAt &&
    !outstandingMandatoryDocuments(docs.checklist || [], settings).length &&
    (remainingSaleMinor(row) === 0 || (docs.balanceVerifiedAt && docs.balancePaidMinor === remainingSaleMinor(row))))
}
