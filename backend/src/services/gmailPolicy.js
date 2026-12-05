import { splitEmailReply } from '../../../shared/emailReply.mjs'
const defaults = {
  'real-estate': ['property', 'apartment', 'villa', 'rent', 'purchase', 'investment', 'viewing', 'booking', 'quotation', 'mortgage'],
  automotive: ['vehicle', 'car', 'SUV', 'test drive', 'dealership', 'financing', 'trade-in', 'quotation']
}
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export const includesTerm = (text, term) => new RegExp('(?:^|[^\\p{L}\\p{N}])' + escape(term) + '(?=$|[^\\p{L}\\p{N}])', 'iu').test(text)
export function defaultGmailPolicy(industry) {
  return {
    label: 'CRM', mode: 'conservative', matchExisting: true, days: 30,
    keywords: defaults[industry] || defaults['real-estate'],
    exclusions: ['newsletter', 'unsubscribe', 'job alert', 'vacancy', 'weekly digest', 'promotional offer', 'order shipped']
  }
}

const exclusionPattern = /\b(?:newsletter|job alerts?|job openings?|job opportunit(?:y|ies)|careers digest|weekly digest|unsubscribe|sponsored|promotional offers?|limited.time offer|order shipped|password reset|verification code|security alert|application status|jobs? matching)\b/i

export function gmailMessageExcluded(message, settings) {
  const { reply: body } = splitEmailReply(message.body)
  const text = (message.subject || '') + ' ' + body
  return (message.labels || []).some(label => ['SPAM', 'TRASH', 'DRAFT', 'CATEGORY_PROMOTIONS'].includes(label)) ||
    message.automated || /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon)@/i.test(message.sender || message.senderAddress || '') ||
    exclusionPattern.test(text) || settings.exclusions.some(term => includesTerm(text, term))
}

export function classifyGmailThread(messages, settings, { known = false, tracked = false } = {}) {
  const candidates = messages.filter(message => !gmailMessageExcluded(message, settings))
  if (!candidates.length) return 'skip'
  if (tracked || candidates.some(message => message.labeled)) return 'import'
  if (settings.mode === 'label') return 'skip'
  if (settings.matchExisting && known) return 'import'

  let needsReview = false
  for (const message of candidates) {
    const text = (message.subject || '') + ' ' + splitEmailReply(message.body).reply
    const matches = [...new Set(settings.keywords.map(term => term.toLowerCase()))].filter(term => includesTerm(text, term)).length
    const intent = /\b(?:interested in|looking for|please (?:send|share|provide|confirm)|would like|can (?:i|you|we)|could (?:i|you|we)|schedule|availability|available|budget|price|how much|enquir(?:y|ing)|inquir(?:y|ing))\b/i.test(text)
    if (matches >= 2 && intent && settings.mode === 'conservative') return 'import'
    if (matches && (matches >= 2 || intent)) needsReview = true
  }
  return needsReview ? 'review' : 'skip'
}
