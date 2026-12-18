import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { env } from '../config/env.js'
import { GmailConnection, GmailMailboxSync, Organization } from '../models/index.js'
import { ProviderError } from '../providers/http.js'
import { googleToken, oauthRedirect } from '../providers/googleOAuth.js'
import { digest, seal, unseal } from './gmailCrypto.js'
import { liveTenant, providerSettings } from './integrations.js'

export const gmailLiveEnabled = () => env.EMAIL_PROVIDER === 'gmail' && env.DEMO_MODE !== 'true'
// Keep the shared deployment mock-only except for the explicitly configured persistent Gmail tenant.
export async function privateGmailOrganization() {
  if (env.PUBLIC_DEMO !== 'true' || !env.PRIVATE_GMAIL_ORG_SLUG) return null
  return Organization.findOne({ slug: env.PRIVATE_GMAIL_ORG_SLUG,
    demoSlot: { $exists: false }, demoExpiresAt: { $exists: false } }).select('_id').lean()
}

export async function gmailAvailableForTenant(tenant) {
  if (env.PUBLIC_DEMO !== 'true') return gmailLiveEnabled()
  const organization = await privateGmailOrganization()
  return Boolean(organization && organization._id.equals(tenant.organizationId))
}

export const tokenContext = (tenant, field) => `gmail:${tenant.organizationId}:${field}`
export const encryptedGmail = '+accessCipher +refreshCipher'

export function canConnectGmail() {
  try {
    oauthRedirect(env)
    return (gmailLiveEnabled() || (env.PUBLIC_DEMO === 'true' && Boolean(env.PRIVATE_GMAIL_ORG_SLUG))) && /^[a-f0-9]{64}$/i.test(env.ENCRYPTION_KEY || '')
  } catch { return false }
}

export async function gmailConnectionStatus(tenant, orgSlug) {
  if (env.PUBLIC_DEMO === 'true' && !await gmailAvailableForTenant(tenant)) {
    return { status: 'disconnected', email: null, canConnect: false }
  }
  const connection = await GmailConnection.findOne(tenant)
  const legacy = gmailLiveEnabled() && env.INTEGRATION_ORG_SLUG === orgSlug &&
    providerSettings.Email.every(key => Boolean(env[key]?.trim()))
  let status = 'disconnected'
  let email = null
  if (!connection?.disabled && connection?.email) {
    status = connection.reauthorizationRequired ? 'reconnect_required' : canConnectGmail() ? 'connected' : 'inactive'
    email = connection.email
  } else if (!connection?.disabled && legacy) {
    status = 'environment'
    email = env.GOOGLE_MAILBOX_ADDRESS
  }
  return { status, email, canConnect: canConnectGmail() }
}

const refreshWindow = 60_000
const refreshLease = 260_000
const legacyTokens = new Map()

async function connectedAccess(tenant, mailbox, version, rejectedToken) {
  const scope = { ...tenant, email: mailbox, connectionVersion: version ?? null, disabled: false, reauthorizationRequired: false }
  const owner = randomUUID()
  const deadline = Date.now() + refreshLease
  while (Date.now() < deadline) {
    const row = await GmailConnection.findOne(scope).select(encryptedGmail)
    if (!row) throw new ProviderError('The Gmail connection changed. Reconnect or try again.', 409)
    if (row.expiresAt > new Date(Date.now() + refreshWindow)) {
      const current = unseal(row.accessCipher, tokenContext(tenant, 'access'))
      if (current !== rejectedToken) return current
    }
    const lease = { ...scope, accessCipher: row.accessCipher,
      $or: [{ refreshUntil: null }, { refreshUntil: { $lte: new Date() } }] }
    const claim = await GmailConnection.updateOne(lease, { $set: { refreshOwner: owner, refreshUntil: new Date(Date.now() + refreshLease) } })
    if (!claim.matchedCount) { await wait(150); continue }
    const locked = { ...scope, refreshOwner: owner, accessCipher: row.accessCipher }
    try {
      const refresh = unseal(row.refreshCipher, tokenContext(tenant, 'refresh'))
      const tokens = await googleToken(env, { grant_type: 'refresh_token', refresh_token: refresh })
      const updates = {
        accessCipher: seal(tokens.access_token, tokenContext(tenant, 'access')),
        refreshCipher: seal(tokens.refresh_token || refresh, tokenContext(tenant, 'refresh')),
        expiresAt: new Date(Date.now() + tokens.expires_in * 1000)
      }
      const saved = await GmailConnection.updateOne(locked, { $set: updates, $unset: { refreshOwner: 1, refreshUntil: 1 } })
      if (!saved.matchedCount) throw new ProviderError('The Gmail connection changed. Reconnect or try again.', 409)
      return tokens.access_token
    } catch (error) {
      if (error.status === 409 && error.message.startsWith('Gmail authorization expired')) {
        await GmailConnection.updateOne(locked, { $set: { reauthorizationRequired: true } })
      }
      throw error
    } finally {
      await GmailConnection.updateOne({ ...tenant, refreshOwner: owner }, { $unset: { refreshOwner: 1, refreshUntil: 1 } })
    }
  }
  throw new ProviderError('Gmail token refresh is still in progress. Try again shortly.', 503)
}

async function legacyAccess(tenant, mailbox, rejectedToken) {
  const signature = digest([env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, env.GOOGLE_REFRESH_TOKEN, mailbox].join('\0'))
  const key = String(tenant.organizationId) + ':' + signature
  const context = tokenContext(tenant, 'legacy:' + signature)
  const canStore = /^[a-f0-9]{64}$/i.test(env.ENCRYPTION_KEY || '')
  const scope = { ...tenant, mailbox }
  const owner = randomUUID()
  const deadline = Date.now() + refreshLease
  await GmailMailboxSync.updateOne(scope, { $setOnInsert: scope }, { upsert: true }).catch(error => { if (error.code !== 11000) throw error })
  while (Date.now() < deadline) {
    if (await GmailConnection.exists({ ...tenant, $or: [{ disabled: true }, { email: { $type: 'string' } }] })) {
      throw new ProviderError('The Gmail connection changed. Reconnect or try again.', 409)
    }
    const cached = legacyTokens.get(key)
    if (cached?.expiresAt > Date.now() + refreshWindow && cached.token !== rejectedToken) return cached.token
    const row = await GmailMailboxSync.findOne(scope).select('+legacyTokenCipher').lean()
    if (canStore && row.legacyTokenCipher && row.legacyTokenConfig === signature && row.legacyTokenExpiry > new Date(Date.now() + refreshWindow)) {
      const token = unseal(row.legacyTokenCipher, context)
      if (token !== rejectedToken) return token
    }
    const claimed = await GmailMailboxSync.updateOne({ ...scope, updatedAt: row.updatedAt,
      $or: [{ refreshUntil: null }, { refreshUntil: { $lte: new Date() } }]
    }, { $set: { refreshOwner: owner, refreshUntil: new Date(Date.now() + refreshLease) } })
    if (!claimed.matchedCount) { await wait(150); continue }
    const locked = { ...scope, refreshOwner: owner }
    try {
      const tokens = await googleToken(env, { grant_type: 'refresh_token', refresh_token: env.GOOGLE_REFRESH_TOKEN })
      if (await GmailConnection.exists({ ...tenant, $or: [{ disabled: true }, { email: { $type: 'string' } }] })) {
        throw new ProviderError('The Gmail connection changed. Reconnect or try again.', 409)
      }
      const expiresAt = Date.now() + tokens.expires_in * 1000
      if (canStore) {
        const saved = await GmailMailboxSync.updateOne(locked, { $set: {
          legacyTokenCipher: seal(tokens.access_token, context), legacyTokenExpiry: new Date(expiresAt), legacyTokenConfig: signature
        } })
        if (!saved.matchedCount) throw new ProviderError('The Gmail connection changed. Try again.', 409)
      } else {
        if (legacyTokens.size >= 100) legacyTokens.clear()
        legacyTokens.set(key, { token: tokens.access_token, expiresAt })
      }
      return tokens.access_token
    } finally { await GmailMailboxSync.updateOne(locked, { $unset: { refreshOwner: 1, refreshUntil: 1 } }) }
  }
  throw new ProviderError('Gmail token refresh is still in progress. Try again shortly.', 503)
}

export async function gmailForTenant(tenant) {
  if (!await gmailAvailableForTenant(tenant)) throw new ProviderError('Gmail is unavailable in this environment', 503)
  const record = await GmailConnection.findOne(tenant).select('email disabled reauthorizationRequired connectionVersion')
  if (record?.disabled) throw new ProviderError('Gmail is disconnected', 409)
  if (!record?.email) {
    if (env.PUBLIC_DEMO === 'true') throw new ProviderError('Connect Gmail to continue', 409)
    await liveTenant('Email', tenant.organizationId)
    const mailbox = env.GOOGLE_MAILBOX_ADDRESS.trim().toLowerCase()
    return { legacy: true, GOOGLE_MAILBOX_ADDRESS: mailbox, getAccessToken: rejected => legacyAccess(tenant, mailbox, rejected),
      assertCurrent: async () => {
        if (await GmailConnection.exists({ ...tenant, $or: [{ disabled: true }, { email: { $type: 'string' } }] })) {
          throw new ProviderError('The Gmail connection changed during synchronization.', 409)
        }
      } }
  }
  if (record.reauthorizationRequired) throw new ProviderError('Reconnect Gmail before continuing', 409)
  return {
    GOOGLE_MAILBOX_ADDRESS: record.email,
    getAccessToken: rejected => connectedAccess(tenant, record.email, record.connectionVersion, rejected),
    assertCurrent: async () => {
      if (!await gmailAvailableForTenant(tenant) || !await GmailConnection.exists({ ...tenant, email: record.email, connectionVersion: record.connectionVersion ?? null,
        disabled: false, reauthorizationRequired: false })) {
        throw new ProviderError('The Gmail connection changed during synchronization.', 409)
      }
    }
  }
}
