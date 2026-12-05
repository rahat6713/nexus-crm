import { Router } from 'express'
import { z } from 'zod'
import { Lead, Organization, Product } from '../models/index.js'
import { env } from '../config/env.js'
import { authenticate, authorize } from '../middleware/auth.js'

import { pickListing } from '../providers/openai.js'
import { ProviderError } from '../providers/http.js'

export const assistant = Router()
assistant.post('/recommendations', authenticate, authorize('organization-admin', 'sales-manager', 'salesperson'), async (req, res) => {
  const provider = env.AI_PROVIDER || 'mock'
  if (!['mock', 'openai'].includes(provider) || (provider === 'openai' && env.DEMO_MODE === 'true')) {
    throw new ProviderError('Live AI is unavailable for this environment', 503)
  }
  const { leadId, requirements } = z.object({
    leadId: z.string().regex(/^[a-f0-9]{24}$/i),
    requirements: z.string().trim().max(500).default('')
  }).parse(req.body)
  const lead = await Lead.findOne({
    ...req.tenant, _id: leadId, archivedAt: null,
    ...(req.user.role === 'salesperson' ? { assigneeId: req.user._id } : {})
  }).select('name budget requirements')
  if (!lead) return res.status(404).json({ error: 'Lead not found' })
  const org = await Organization.findById(req.user.organizationId).select('currency slug').orFail()
  if (provider === 'openai' && (!env.INTEGRATION_ORG_SLUG || env.INTEGRATION_ORG_SLUG !== org.slug)) {
    throw new ProviderError('Live AI is not configured for this organization', 403)
  }
  const words = new Set((requirements || lead.requirements || '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])
  const filter = {
    ...req.tenant, status: 'Available', published: true, archivedAt: null,
    ...(lead.budget > 0 ? { price: { $lte: lead.budget } } : {})
  }
  const options = []
  const cursor = Product.find(filter).select('title reference price location attributes.purpose attributes.condition').lean().cursor()
  for await (const listing of cursor) {
    const wordsInListing = new Set([
      listing.title, listing.location, listing.attributes?.purpose, listing.attributes?.condition
    ].join(' ').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || [])
    const score = [...wordsInListing].filter(word => words.has(word)).length
    options.push({ ...listing, score })
    options.sort((first, second) => second.score - first.score || first.price - second.price || first.reference.localeCompare(second.reference))
    if (options.length > 5) options.pop()
  }
  if (provider === 'openai' && options.length) {
    const selected = await pickListing(env, options)
    options.splice(options.indexOf(selected), 1)
    options.unshift(selected)
  }
  const top = options[0]
  const reply = top
    ? `Hello ${lead.name}, ${top.title} (${top.reference}) in ${top.location} is listed at ${new Intl.NumberFormat('en-AE', { currency: org.currency, style: 'currency' }).format(top.price)}${top.attributes?.purpose === 'Rent' ? ' per year' : ''}. Would you like to arrange a visit?`
    : `Hello ${lead.name}, could you share any flexibility in your budget or preferred listing?`
  res.json({ data: { options, reply, provider } })
})
