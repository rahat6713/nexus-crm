import { env } from '../config/env.js'
import { Organization } from '../models/index.js'
import { ProviderError, requireConfig } from '../providers/http.js'

export const channelModes = {
  Email: ['EMAIL_PROVIDER', 'gmail'],
  WhatsApp: ['WHATSAPP_PROVIDER', 'meta'],
  Call: ['TELEPHONY_PROVIDER', 'twilio']
}
export const providerSettings = {
  Email: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN', 'GOOGLE_MAILBOX_ADDRESS'],
  WhatsApp: ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_GRAPH_VERSION', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN'],
  Call: ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER', 'BACKEND_URL']
}
export const modeFor = channel => env[channelModes[channel][0]] || 'mock'

export async function liveTenant(channel, currentOrganization) {
  if (env.DEMO_MODE === 'true' || modeFor(channel) !== channelModes[channel][1]) {
    throw new ProviderError('This integration is unavailable in the current environment', 503)
  }
  requireConfig(env, ['INTEGRATION_ORG_SLUG'])
  const organization = await Organization.findOne({ slug: env.INTEGRATION_ORG_SLUG }).select('_id')
  if (!organization || (currentOrganization && !organization._id.equals(currentOrganization))) {
    throw new ProviderError('This integration is not configured for this organization', 403)
  }
  return { organizationId: organization._id }
}
