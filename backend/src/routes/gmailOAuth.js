import { randomBytes, randomUUID } from 'node:crypto'
import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { env } from '../config/env.js'
import { GmailConnection, GmailMailboxSync, GmailOAuthState, Organization, Session, User } from '../models/index.js'
import { authenticate, authorize } from '../middleware/auth.js'
import { gmailCallbackPath, gmailScopes, googleMailbox, googleToken, oauthRedirect } from '../providers/googleOAuth.js'
import { ProviderError } from '../providers/http.js'
import { canConnectGmail, gmailAvailableForTenant, gmailConnectionStatus, tokenContext } from '../services/gmailConnection.js'
import { gmailAutomaticStatus, queueGmailSync } from '../services/gmailAutomatic.js'
import { digest, seal, unseal } from '../services/gmailCrypto.js'

export const gmailOAuth = Router()
const callback = '/callback'
const flowLifetime = 10 * 60_000
const cookieName = 'nexus-gmail-oauth'
const opaque = /^[A-Za-z0-9_-]{43}$/
const admin = [authenticate, authorize('organization-admin'), async (req, res, next) => {
  if (env.PUBLIC_DEMO === 'true' && !await gmailAvailableForTenant(req.tenant)) {
    return res.status(404).json({ error: 'Gmail is unavailable for this workspace' })
  }
  next()
}]
const cookieOptions = {
  httpOnly: true, sameSite: 'lax', path: gmailCallbackPath,
  get secure() { return env.GOOGLE_REDIRECT_URI?.startsWith('https:') || env.NODE_ENV === 'production' }
}
function settingsUrl(result) {
  const url = new URL('/integrations', env.FRONTEND_URL || 'http://localhost:5173')
  url.searchParams.set('gmail', result)
  return url.href
}

gmailOAuth.use(rateLimit({ windowMs: 60_000, limit: 30 }))
gmailOAuth.use((_req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
  next()
})

gmailOAuth.get('/status', ...admin, async (req, res) => {
  const org = await Organization.findById(req.user.organizationId).select('slug')
  const status = await gmailConnectionStatus(req.tenant, org?.slug)
  const live = ['connected', 'environment'].includes(status.status)
  res.json({ data: { ...status, ...(live ? { automatic: await gmailAutomaticStatus(req.tenant, status.email) } : {}) } })
})

gmailOAuth.post('/connect', ...admin, async (req, res) => {
  if (!canConnectGmail()) throw new ProviderError('Configure Google OAuth and enable live Gmail before connecting', 503)
  const state = randomBytes(32).toString('base64url')
  const proof = randomBytes(32).toString('base64url')
  const verifier = randomBytes(32).toString('base64url')
  const stateHash = digest(state)
  await GmailOAuthState.create({
    ...req.tenant, userId: req.user._id, sessionId: req.sessionId,
    digest: stateHash, browserDigest: digest(proof),
    verifierCipher: seal(verifier, 'gmail-state:' + stateHash), expiresAt: new Date(Date.now() + flowLifetime)
  })
  await GmailConnection.updateOne(req.tenant, { $set: { pendingState: stateHash } }, { upsert: true })
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  url.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID, redirect_uri: oauthRedirect(env), response_type: 'code',
    scope: gmailScopes.join(' '), access_type: 'offline', prompt: 'consent select_account', state,
    code_challenge: digest(verifier), code_challenge_method: 'S256'
  }).toString()
  res.cookie(cookieName, proof, { ...cookieOptions, maxAge: flowLifetime })
  res.json({ data: { authorizationUrl: url.href } })
})

gmailOAuth.get(callback, async (req, res) => {
  const state = req.query.state
  const proof = req.get('cookie')?.match(/(?:^|;\s*)nexus-gmail-oauth=([A-Za-z0-9_-]+)/)?.[1]
  if (typeof state !== 'string' || !opaque.test(state) || !opaque.test(proof || '')) return res.redirect(303, settingsUrl('invalid_state'))
  const stateHash = digest(state)
  const flow = await GmailOAuthState.findOneAndDelete({
    digest: stateHash, browserDigest: digest(proof), expiresAt: { $gt: new Date() }
  }).select('+verifierCipher')
  if (!flow) return res.redirect(303, settingsUrl('invalid_state'))
  res.clearCookie(cookieName, cookieOptions)
  const tenant = { organizationId: flow.organizationId }
  if (env.PUBLIC_DEMO === 'true' && !await gmailAvailableForTenant(tenant)) return res.redirect(303, settingsUrl('invalid_state'))
  const filter = { ...tenant, pendingState: stateHash }
  const [session, administrator, previous] = await Promise.all([
    Session.exists({ _id: flow.sessionId, userId: flow.userId, expiresAt: { $gt: new Date() } }),
    User.exists({ ...tenant, _id: flow.userId, active: true, role: 'organization-admin' }),
    GmailConnection.findOne(filter).select('+refreshCipher')
  ])
  if (!session || !administrator || !previous) return res.redirect(303, settingsUrl('invalid_state'))
  try {
    if (req.query.error === 'access_denied') return res.redirect(303, settingsUrl('denied'))
    if (!canConnectGmail() || typeof req.query.code !== 'string' || !req.query.code || req.query.code.length > 4096) {
      return res.redirect(303, settingsUrl('failed'))
    }
    const tokens = await googleToken(env, {
      grant_type: 'authorization_code', code: req.query.code, redirect_uri: oauthRedirect(env),
      code_verifier: unseal(flow.verifierCipher, 'gmail-state:' + stateHash)
    })
    const scopes = new Set(tokens.scope?.split(/\s+/))
    if (!gmailScopes.every(scope => scopes.has(scope))) return res.redirect(303, settingsUrl('missing_scopes'))
    const email = await googleMailbox(tokens.access_token)
    const refreshCipher = tokens.refresh_token
      ? seal(tokens.refresh_token, tokenContext(tenant, 'refresh'))
      : previous.email === email && !previous.reauthorizationRequired ? previous.refreshCipher : null
    if (!refreshCipher) return res.redirect(303, settingsUrl('missing_refresh'))
    const change = await GmailConnection.updateOne(filter, {
      $set: {
        email, accessCipher: seal(tokens.access_token, tokenContext(tenant, 'access')), refreshCipher,
        expiresAt: new Date(Date.now() + tokens.expires_in * 1000), connectionVersion: randomUUID(), disabled: false, reauthorizationRequired: false
      },
      $unset: { pendingState: 1, refreshOwner: 1, refreshUntil: 1 }
    })
    if (change.matchedCount) {
      await Promise.allSettled([
        queueGmailSync(tenant, email),
        GmailMailboxSync.updateMany({ ...tenant, mailbox: { $ne: email } }, {
          $unset: { watchTopic: 1, watchExpiresAt: 1 }, $set: { pending: false }
        })
      ])
    }
    return res.redirect(303, settingsUrl(change.matchedCount ? 'connected' : 'invalid_state'))
  } catch (error) {
    console.warn('Gmail OAuth callback failed', {
      requestId: req.requestId, status: error.providerStatus || error.status || 500,
      reason: /^[A-Za-z0-9_ ]{1,40}$/.test(error.providerFailure || '') ? error.providerFailure : 'callback failed'
    })
    return res.redirect(303, settingsUrl('failed'))
  } finally {
    await GmailConnection.updateOne(filter, { $unset: { pendingState: 1 } })
  }
})

gmailOAuth.delete('/connection', ...admin, async (req, res) => {
  await GmailConnection.updateOne(req.tenant, {
    $set: { disabled: true, reauthorizationRequired: false },
    $unset: { email: 1, accessCipher: 1, refreshCipher: 1, expiresAt: 1, pendingState: 1, connectionVersion: 1, refreshOwner: 1, refreshUntil: 1 }
  }, { upsert: true })
  await GmailMailboxSync.updateMany(req.tenant, { $unset: { watchTopic: 1, watchExpiresAt: 1, watchError: 1, watchRetryAt: 1, legacyTokenCipher: 1, legacyTokenExpiry: 1, legacyTokenConfig: 1, refreshOwner: 1, refreshUntil: 1 }, $set: { pending: false } })
  res.sendStatus(204)
})
