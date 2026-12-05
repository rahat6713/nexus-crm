import { Router } from 'express'
import { z } from 'zod'
import { splitEmailReply } from '../../../shared/emailReply.mjs'
import { Lead, Message, Organization, Product } from '../models/index.js'
import { env } from '../config/env.js'
import { authenticate, authorize } from '../middleware/auth.js'

import { aiEnabled, liveAiProvider, pickListing } from '../providers/ai.js'
import { draftGeminiListingReply, extractGeminiRequirements, matchesGeminiProperty, matchingAmenities } from '../services/geminiRecommendations.js'
import { ProviderError } from '../providers/http.js'

export const assistant = Router()
assistant.post('/recommendations', authenticate, authorize('organization-admin', 'sales-manager', 'salesperson'), async (req, res) => {
  const provider = env.AI_PROVIDER || 'mock'
  if ((provider !== 'mock' && !liveAiProvider(provider)) || (liveAiProvider(provider) && env.DEMO_MODE === 'true')) {
    throw new ProviderError('Live AI is unavailable for this environment', 503)
  }
  const { leadId, requirements, enquiryId } = z.object({
    leadId: z.string().regex(/^[a-f0-9]{24}$/i),
    requirements: z.string().trim().max(500).default(''),
    enquiryId: z.string().regex(/^[a-f0-9]{24}$/i).optional()
  }).parse(req.body)
  const lead = await Lead.findOne({
    ...req.tenant, _id: leadId, archivedAt: null,
    ...(req.user.role === 'salesperson' ? { assigneeId: req.user._id } : {})
  }).select('name budget requirements enquiries opportunity')
  if (!lead) return res.status(404).json({ error: 'Lead not found' })
  const org = await Organization.findById(req.user.organizationId).select('currency slug industry').orFail()
  if (liveAiProvider(provider) && !aiEnabled(env, org)) {
    throw new ProviderError('Live AI is not configured for this organization', 403)
  }
  const enquiry = enquiryId ? lead.enquiries.id(enquiryId) : provider === 'gemini' && lead.enquiries.length === 1 ? lead.enquiries[0] : null
  if (enquiryId && !enquiry) return res.status(404).json({ error: 'Enquiry not found for this lead' })
  if (provider === 'gemini' && lead.enquiries.length > 1 && !enquiry && !requirements) {
    throw new ProviderError('Choose an enquiry or enter the requirements for this recommendation.', 409)
  }
  const propertyMode = provider === 'gemini' && org.industry === 'real-estate'
  const context = enquiry || (provider === 'gemini' && lead.enquiries.length > 1 ? null : lead)
  const latest = propertyMode && context && await Message.findOne({ ...req.tenant, leadId: lead._id,
    enquiryId: enquiry?._id || null, channel: 'Email', direction: 'Inbound', simulated: false,
    supportTicketId: null, quotationId: null, gmailDuplicateOf: null, inboxArchivedAt: null, gmailAutomated: { $ne: true }
  }).sort({ occurredAt: -1, createdAt: -1 }).select('body').lean()
  const latestRequest = latest && splitEmailReply(latest.body).reply.slice(0, 900)
  const notes = [requirements, context?.requirements || latestRequest].filter(Boolean).join('\n')
  const extracted = propertyMode ? await extractGeminiRequirements(env, notes, context, org.currency) : null
  const budget = propertyMode ? extracted.budget : (enquiry?.budget ?? lead.budget)
  const words = new Set((requirements || enquiry?.requirements || lead.requirements || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])
  const filter = {
    ...req.tenant, status: 'Available', published: true, archivedAt: null,
    ...(budget > 0 ? { price: { $lte: budget } } : {})
  }
  const options = []
  const cursor = Product.find(filter).select(propertyMode ? 'title reference price location status description attributes' : 'title reference price location attributes.purpose attributes.condition').lean().cursor()
  for await (const listing of cursor) {
    if (propertyMode && !matchesGeminiProperty(listing, extracted)) continue
    const wordsInListing = new Set([
      listing.title, listing.location, listing.attributes?.purpose, listing.attributes?.condition
    ].join(' ').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])
    const score = [...wordsInListing].filter(word => words.has(word)).length
    const amenities = propertyMode ? matchingAmenities(listing, extracted) : []
    const { description, status, ...document } = listing
    options.push({ ...document, score: score + amenities.length,
      ...(propertyMode ? { matchedAmenities: amenities, attributes: { purpose: listing.attributes?.purpose, condition: listing.attributes?.condition }, matchNotes: [
        extracted.location && 'Location: ' + listing.location,
        extracted.bedrooms != null && extracted.bedrooms + ' bedrooms',
        extracted.propertyType && extracted.propertyType,
        extracted.intent && (extracted.intent === 'Rent' ? 'Rental listing' : 'For sale'),
        extracted.budget > 0 && 'Within budget', ...amenities
      ].filter(Boolean) } : {})
    })
    options.sort((first, second) => second.score - first.score || first.price - second.price || first.reference.localeCompare(second.reference))
    if (options.length > 5) options.pop()
  }
  if (liveAiProvider(provider) && options.length) {
    const selected = await pickListing(env, options)
    options.splice(options.indexOf(selected), 1)
    options.unshift(selected)
  }
  const top = options[0]
  const reply = propertyMode
    ? top ? await draftGeminiListingReply(env, top, extracted, lead.name, org.currency, undefined, { latestRequest, stage: context?.opportunity?.stage })
      : `Hello ${lead.name}, I did not find an available property matching these requirements. Please let me know if you would like to discuss alternatives.`
    : top
    ? `Hello ${lead.name}, ${top.title} (${top.reference}) in ${top.location} is listed at ${new Intl.NumberFormat('en-AE', { currency: org.currency, style: 'currency', currencyDisplay: 'code' }).format(top.price)}${top.attributes?.purpose === 'Rent' ? ' per year' : ''}. Would you like to arrange a visit?`
    : `Hello ${lead.name}, could you share any flexibility in your budget or preferred listing?`
  res.json({ data: { options: options.map(({ matchedAmenities, ...option }) => option), reply, provider, ...(propertyMode ? { requirements: extracted } : {}) } })
})
