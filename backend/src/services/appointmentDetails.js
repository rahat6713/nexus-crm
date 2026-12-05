import { Appointment, Lead } from '../models/index.js'

export function localAppointmentTime(value, timezone) {
  const wall = Date.parse(value + ':00Z')
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16) !== value) return null
  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  })
  const local = date => formatter.format(date).replace(' ', 'T')
  let instant = wall
  for (let attempt = 0; attempt < 3; attempt++) {
    const candidate = new Date(instant)
    const displayed = local(candidate)
    if (displayed === value) return candidate
    instant += wall - Date.parse(displayed + ':00Z')
  }
  return null
}

const normalizeListingText = value => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
const containsPhrase = (text, phrase) => (' ' + normalizeListingText(text) + ' ').includes(' ' + normalizeListingText(phrase) + ' ')
const listingPurpose = value => {
  const purpose = normalizeListingText(value)
  if (['sale', 'for sale', 'purchase', 'buy'].includes(purpose)) return 'sale'
  if (['rent', 'for rent', 'rental', 'lease'].includes(purpose)) return 'rent'
  return purpose
}

export function matchAppointmentListing(product, requirement) {
  const warnings = []
  const attributes = product.attributes || {}
  if (requirement.location && !containsPhrase(product.location, requirement.location)) warnings.push('Location differs')
  if (requirement.propertyType && !containsPhrase(attributes.propertyType || attributes.type || product.title, requirement.propertyType) &&
      (attributes.propertyType || attributes.type || !containsPhrase(product.description, requirement.propertyType))) {
    warnings.push('Property type differs or is unspecified')
  }
  if (requirement.bedrooms != null) {
    const bedrooms = attributes.bedrooms ?? product.title?.match(/\b(\d+)\s*[-–—]?\s*(?:BHK|bedrooms?|beds?)\b/i)?.[1]
      ?? product.description?.match(/\b(\d+)\s*[-–—]?\s*(?:BHK|bedrooms?|beds?)\b/i)?.[1]
    if (bedrooms == null || Number(bedrooms) !== Number(requirement.bedrooms)) warnings.push('Bedroom count differs or is unspecified')
  }
  if (requirement.intent && listingPurpose(requirement.intent) !== listingPurpose(attributes.purpose)) {
    warnings.push('Purchase or rental preference differs or is unspecified')
  }
  if (requirement.budget != null && (product.price == null || product.price > requirement.budget)) warnings.push('Price exceeds budget or is unspecified')
  return { ...product, warnings, score: -warnings.length }
}

const beforeViewing = ['Open', 'Qualified', 'Property Shortlisted']

export async function advanceViewing(appointment, completed, actorId, session) {
  if (!appointment.opportunityId || appointment.kind !== 'Viewing') return
  const from = [...beforeViewing, 'Viewing Scheduled']
  const to = completed ? 'Viewing Completed' : 'Viewing Scheduled'
  const { organizationId, leadId, enquiryId, opportunityId } = appointment
  if (!opportunityId.equals(enquiryId || leadId)) return
  const filter = { organizationId, _id: leadId, archivedAt: null,
    ...(enquiryId ? { enquiries: { $elemMatch: { _id: enquiryId, 'opportunity.stage': { $in: from } } } }
      : { 'opportunity.stage': { $in: from } })
  }
  const lead = await Lead.findOne(filter).session(session)
  if (!lead) return
  const previous = (enquiryId ? lead.enquiries.id(enquiryId) : lead).opportunity.stage
  const path = enquiryId ? 'enquiries.$.opportunity' : 'opportunity'
  const update = previous === to ? { $inc: { __v: 1 } } : {
    $set: { [path + '.stage']: to },
    $push: { [path + '.history']: { from: previous, to, userId: actorId, changedAt: new Date() } }
  }
  await Lead.updateOne(filter, update, { session })
}

export async function reconcileCancelledViewing(appointment, actorId, session) {
  if (!appointment.opportunityId || !appointment.enquiryId || appointment.kind !== 'Viewing') return
  const { organizationId, leadId, enquiryId } = appointment
  const scheduled = 'Viewing Scheduled'
  const filter = {
    organizationId, _id: leadId, archivedAt: null,
    enquiries: { $elemMatch: { _id: enquiryId, 'opportunity.stage': scheduled } }
  }
  const lead = await Lead.findOne(filter).session(session)
  if (!lead) return
  const sibling = { organizationId, leadId, enquiryId, kind: 'Viewing' }
  const completed = await Appointment.exists({ ...sibling, status: 'Completed' }).session(session)
  if (!completed && await Appointment.exists({
    ...sibling, active: true, status: { $in: ['Scheduled', 'Confirmed'] }
  }).session(session)) {
    await Lead.updateOne(filter, { $inc: { __v: 1 } }, { session })
    return
  }
  const earlier = lead.enquiries.id(enquiryId).opportunity.history.findLast(entry =>
    entry.to === scheduled && beforeViewing.includes(entry.from))
  const next = completed ? 'Viewing Completed' : earlier?.from || 'Qualified'
  await Lead.updateOne(filter, {
    $set: { 'enquiries.$.opportunity.stage': next },
    $push: { 'enquiries.$.opportunity.history': { from: scheduled, to: next, userId: actorId, changedAt: new Date() } }
  }, { session })
}
