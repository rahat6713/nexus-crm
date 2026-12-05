import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { ProviderError, providerJson, providerNetworkError, requestTimeout, requireConfig } from './http.js'

export const gmailScopes = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send'
]
export const gmailCallbackPath = '/api/integrations/gmail/callback'
const tokenResponse = z.object({
  access_token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(8192).optional(),
  expires_in: z.number().int().positive(),
  scope: z.string().optional()
})

export function oauthRedirect(env) {
  requireConfig(env, ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REDIRECT_URI'])
  let url
  try { url = new URL(env.GOOGLE_REDIRECT_URI) } catch { throw new ProviderError('The Google redirect URI is invalid', 503) }
  const local = url.origin === 'http://localhost:5000'
  if ((!local && url.protocol !== 'https:') || url.pathname !== gmailCallbackPath || url.search || url.hash || url.username || url.password) {
    throw new ProviderError('Set GOOGLE_REDIRECT_URI to the Gmail callback on the backend origin', 503)
  }
  return url.href
}

export async function googleToken(env, grant, fetcher = fetch) {
  requireConfig(env, ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'])
  let data
  const refresh = grant.grant_type === 'refresh_token'
  for (let attempt = 0; ; attempt++) {
    let response
    try {
      response = await fetcher('https://oauth2.googleapis.com/token', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(requestTimeout(env.GMAIL_TOKEN_TIMEOUT_MS, 8000)),
        body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, ...grant })
      })
      data = await response.json()
    } catch (error) {
      const failure = providerNetworkError(error)
      failure.providerOperation = 'token exchange'
      const safe = failure.providerFailure === 'UND_ERR_CONNECT_TIMEOUT' ||
        (refresh && ['timeout', 'ECONNRESET', 'ETIMEDOUT'].includes(failure.providerFailure))
      if (!safe || attempt === 2) throw failure
      await wait(500 * 2 ** attempt)
      continue
    }
    if (response.ok) break
    if (data?.error === 'invalid_grant') throw new ProviderError('Gmail authorization expired or was revoked. Reconnect Gmail.', 409)
    const error = new ProviderError('Google rejected the OAuth request')
    error.providerOperation = 'token exchange'
    error.providerStatus = response.status
    const seconds = Number(response.headers.get('Retry-After'))
    if (seconds > 0) error.retryAfterMs = Math.min(seconds * 1000, 30000)
    if (!refresh || attempt === 2 || ![408, 429, 500, 502, 503, 504].includes(response.status)) throw error
    await wait(Math.max(500 * 2 ** attempt, error.retryAfterMs || 0))
  }
  const parsed = tokenResponse.safeParse(data)
  if (!parsed.success) throw new ProviderError('Google returned an invalid token response')
  return parsed.data
}

export async function googleMailbox(token, fetcher) {
  const data = await providerJson('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { Authorization: 'Bearer ' + token }
  }, fetcher)
  const address = z.string().trim().toLowerCase().email().max(254).safeParse(data.emailAddress)
  if (!address.success) throw new ProviderError('Google did not confirm a Gmail address')
  return address.data
}
